import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadEnv } from './utils/env.js';
import { loadConfig } from './config.js';
import {
  createWhatsAppClient,
  listAllGroups,
  matchGroupFromList,
  cacheGroupMetadata,
  rememberMessage,
  downloadMediaBuffer,
} from './wa/client.js';
import { extractMessageInfo, normalizeJid, sanitizeQuotedForSend } from './wa/messageUtils.js';
import { classifyMessage } from './engine/classifier.js';
import { parseListMessage, memberMatchesText } from './engine/listParser.js';
import { SessionStore } from './engine/sessionStore.js';
import { AutoLister } from './engine/autoLister.js';
import { GeminiRouter } from './ai/geminiRouter.js';
import { ScheduleManager } from './services/scheduleManager.js';
import { ReminderStore, formatWibDateTime } from './services/reminderStore.js';
import { GroupMemory } from './services/groupMemory.js';
import { TitipStore } from './services/titipStore.js';
import { WaAgent } from './ai/waAgent.js';
import { UsageLogger } from './utils/usageLogger.js';
import { logger, beep } from './utils/logger.js';

loadEnv();

const LIST_GROUPS_ONLY = process.argv.includes('--list-groups');
const PID_LOCK_PATH = path.resolve(process.cwd(), 'data', 'bot.pid');
const EXIT_ALREADY_RUNNING = 42;

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isNodeProcessPid(pid) {
  if (!isProcessAlive(pid)) return false;
  if (process.platform !== 'win32') return true;
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    return /"node\.exe"/i.test(out);
  } catch {
    return false;
  }
}

function acquireSingleInstanceLock() {
  try {
    if (fs.existsSync(PID_LOCK_PATH)) {
      const stat = fs.statSync(PID_LOCK_PATH);
      const systemBootMs = Date.now() - os.uptime() * 1000;
      const existingPid = Number(String(fs.readFileSync(PID_LOCK_PATH, 'utf-8')).trim());
      const writtenAfterBoot = stat.mtimeMs >= systemBootMs - 10_000;

      if (
        existingPid &&
        existingPid !== process.pid &&
        writtenAfterBoot &&
        isNodeProcessPid(existingPid)
      ) {
        logger.warn(
          `Bot sudah berjalan di proses lain (node PID ${existingPid}). Keluar agar tidak bentrok WhatsApp (440 Conflict).`
        );
        process.exit(EXIT_ALREADY_RUNNING);
      }
    }
    const dir = path.dirname(PID_LOCK_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(PID_LOCK_PATH, String(process.pid), 'utf-8');
  } catch (err) {
    logger.warn('Gagal membuat file lock PID (lanjut berjalan)', { err: err.message });
  }
}

function releaseSingleInstanceLock() {
  try {
    if (!fs.existsSync(PID_LOCK_PATH)) return;
    const storedPid = Number(String(fs.readFileSync(PID_LOCK_PATH, 'utf-8')).trim());
    if (storedPid === process.pid) {
      fs.unlinkSync(PID_LOCK_PATH);
    }
  } catch {
    // abaikan
  }
}

function isTriggerSender(info, senderConfig, participantMeta = null) {
  if (senderConfig.allowAnySenderInTest) {
    return true;
  }

  const allowedJids = (senderConfig.jids || []).map(normalizeJid).filter(Boolean);
  const allowedPhones = new Set(
    allowedJids
      .filter((j) => j.endsWith('@s.whatsapp.net'))
      .map((j) => j.split('@')[0])
  );
  if (allowedJids.length > 0) {
    const senderCandidates = [
      info.participant,
      info.participantAlt,
      info.senderPn,
      info.senderLid,
    ]
      .map(normalizeJid)
      .filter(Boolean);
    for (const c of senderCandidates) {
      if (allowedJids.includes(c)) return true;
      if (c.endsWith('@s.whatsapp.net') && allowedPhones.has(c.split('@')[0])) return true;
    }
  }

  if (senderConfig.allowGroupAdmin && participantMeta?.admin) {
    return true;
  }

  const candidateNames = [
    info.pushName,
    participantMeta?.notify,
    participantMeta?.name,
  ]
    .filter(Boolean)
    .map((s) => s.toLowerCase());

  const nameIncludes = (senderConfig.nameIncludes || []).map((s) => s.toLowerCase()).filter(Boolean);
  for (const needle of nameIncludes) {
    if (candidateNames.some((name) => name.includes(needle))) {
      return true;
    }
  }

  return false;
}

function buildParticipantMap(groupMeta) {
  const map = new Map();
  for (const p of groupMeta?.participants || []) {
    map.set(normalizeJid(p.id), p);
    if (p.lid) map.set(normalizeJid(p.lid), p);
    if (p.phoneNumber) map.set(normalizeJid(p.phoneNumber), p);
  }
  return map;
}

async function main() {
  acquireSingleInstanceLock();
  process.on('exit', releaseSingleInstanceLock);

  const config = loadConfig();
  const assistantCfg = config.assistant || { enabled: false };
  const ummCfg = config.ummSchedule || { enabled: false };
  const activeModes =
    config.mode === 'PROD' && config.testSandboxEnabled && config.groups?.TEST
      ? ['PROD', 'TEST']
      : [config.mode];

  logger.info('=== BOT WA BIMBINGAN & AI AGENT STARTED ===', {
    mode: config.mode,
    activePipelines: activeModes,
    dryRun: config.dryRun,
    targetGroups: activeModes.map((m) => `${m}:${config.groups?.[m]?.jid || config.groups?.[m]?.nameMatch || '-'}`),
    assistantEnabled: Boolean(assistantCfg.enabled),
    assistantDryRun: Boolean(assistantCfg.dryRun),
    team: config.team.map((m) => m.display),
  });

  const startedAtMs = Date.now();
  let lastReconnectNotifMs = 0;
  let isShuttingDown = false;
  let activeSock = null;
  let infoGroupJid = assistantCfg.infoGroup?.jid ? normalizeJid(assistantCfg.infoGroup.jid) : null;
  const ownerDmJid = normalizeJid(assistantCfg.ownerDmJid || '');
  const ownerLidCachePath = path.resolve(process.cwd(), 'data', 'owner-lid.json');
  let resolvedOwnerDmLid = normalizeJid(assistantCfg.ownerDmLid || '');
  try {
    if (!resolvedOwnerDmLid && fs.existsSync(ownerLidCachePath)) {
      const cached = JSON.parse(fs.readFileSync(ownerLidCachePath, 'utf-8'));
      if (cached?.lid) resolvedOwnerDmLid = normalizeJid(cached.lid);
    }
  } catch {
    // abaikan error baca cache LID
  }

  function rememberOwnerDmLid(lid) {
    const norm = normalizeJid(lid);
    if (!norm || !norm.endsWith('@lid') || norm === resolvedOwnerDmLid) return;
    resolvedOwnerDmLid = norm;
    trustedEditorJids.add(norm);
    try {
      const dir = path.dirname(ownerLidCachePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(ownerLidCachePath, JSON.stringify({ lid: norm, updatedAt: new Date().toISOString() }, null, 2));
    } catch {
      // abaikan
    }
    logger.info('LID DM owner (280) tersimpan otomatis untuk notifikasi pribadi', { lid: norm });
  }

  let groupDirectory = new Map(); // Map<groupJid, { subject, participantsByJid }>
  let trustedEditorJids = new Set();
  let trustedEditorPhones = new Set();
  let backgroundStarted = false;

  function isTrustedListEditor(info, participantMeta = null, pipelineIsTestMode = false) {
    if (info.fromMe) return true;
    const candidates = [
      info.participant,
      info.participantAlt,
      info.senderPn,
      info.senderLid,
    ]
      .map(normalizeJid)
      .filter(Boolean);

    for (const c of candidates) {
      if (trustedEditorJids.has(c)) return true;
      if (c.endsWith('@s.whatsapp.net') && trustedEditorPhones.has(c.split('@')[0])) {
        return true;
      }
    }

    // Kenali juga teman titipan bimbingan yang sudah di-ACC (agar jika ia menghapus namanya sendiri, dicatat opt-out!)
    if (titipStore.isTrustedRequester(info)) {
      return true;
    }

    // Di jalur PROD, kenali juga edit langsung dari anggota tim (inti + titipan) via nama profil/kontak
    if (!pipelineIsTestMode) {
      const names = [info.pushName, participantMeta?.notify, participantMeta?.name].filter(Boolean);
      const currentTeam = titipStore.getMergedTeam(config.team);
      for (const n of names) {
        if (currentTeam.some((m) => memberMatchesText(m, n))) {
          return true;
        }
      }
    }

    return false;
  }

  // Pelacak ID pesan yang dikirim oleh bot sendiri (anti-loop mutlak)
  const sentByBotIds = new Set();
  function markSentByBot(sentMsg) {
    const id = sentMsg?.key?.id;
    if (!id) return;
    sentByBotIds.add(id);
    if (sentByBotIds.size > 600) {
      const oldest = sentByBotIds.values().next().value;
      if (oldest !== undefined) sentByBotIds.delete(oldest);
    }
  }

  async function sendWithTimeout(jid, payload, opts, timeoutMs = 20000) {
    let timer;
    try {
      return await Promise.race([
        activeSock.sendMessage(jid, payload, opts),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('sendMessage timeout (socket kemungkinan macet)')), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function sendTrackedText(jid, text, quotedRaw = null, mentions = []) {
    if (!activeSock || !jid) {
      throw new Error('Socket WA atau JID tujuan belum siap.');
    }
    const cleanQuoted = quotedRaw ? sanitizeQuotedForSend(quotedRaw) : null;
    const opts = cleanQuoted ? { quoted: cleanQuoted } : undefined;
    const payload = {
      text,
      ...(Array.isArray(mentions) && mentions.length > 0 ? { mentions } : {}),
    };
    let sent;
    try {
      sent = await sendWithTimeout(jid, payload, opts);
    } catch (err) {
      if (!opts) throw err;
      logger.warn('Kirim balasan dengan quote gagal, mencoba ulang tanpa quote...', {
        jid,
        err: err.message,
      });
      sent = await sendWithTimeout(jid, payload, undefined);
    }
    rememberMessage(sent);
    markSentByBot(sent);
    return sent;
  }

  async function sendTrackedDocument(jid, { buffer, fileName, mimetype = 'application/pdf', caption = '' }) {
    if (!activeSock || !jid) {
      throw new Error('Socket WA atau JID tujuan belum siap.');
    }
    const sent = await activeSock.sendMessage(jid, {
      document: buffer,
      mimetype,
      fileName,
      ...(caption ? { caption } : {}),
    });
    rememberMessage(sent);
    markSentByBot(sent);
    return sent;
  }

  // Notifikasi PRIBADI bimbingan — HANYA ke DM owner (280), TIDAK PERNAH ke grup infoo!
  // Di Baileys 7.3+, self-chat maupun DM akun LID ditangani native memakai @lid (fallback @s.whatsapp.net).
  async function notifyOwnerPrivate(text) {
    if (!assistantCfg.forwardBimbinganToOwnerDm || (!resolvedOwnerDmLid && !ownerDmJid)) return;
    const activeLid = normalizeJid(activeSock?.user?.lid || '');
    const isSelfOwnerAccount =
      Boolean(ownerDmJid) && normalizeJid(activeSock?.user?.id || '') === ownerDmJid;
    const primaryLid = (isSelfOwnerAccount && activeLid) || resolvedOwnerDmLid;
    const targets = Array.from(new Set([primaryLid, ownerDmJid].filter(Boolean)));
    if (assistantCfg.dryRun) {
      logger.test(`[OWNER DM DRY-RUN -> ${targets[0]}]\n${text}`);
      return;
    }
    if (!activeSock) return;

    let lastErr = null;
    for (const target of targets) {
      try {
        await sendTrackedText(target, text);
        return;
      } catch (err) {
        lastErr = err;
        logger.warn('Percobaan kirim notif ke target DM owner gagal, coba target cadangan', {
          target,
          err: err.message,
        });
      }
    }
    if (lastErr) {
      logger.warn('Gagal mengirim notifikasi pribadi ke owner DM', { err: lastErr.message });
    }
  }

  const geminiRouter = new GeminiRouter({
    apiKey: process.env.GEMINI_API_KEY,
    chatModels: assistantCfg.ai?.chatModels,
    documentModels: assistantCfg.ai?.documentModels,
    chatTimeoutMs: assistantCfg.ai?.chatTimeoutMs,
    documentTimeoutMs: assistantCfg.ai?.documentTimeoutMs,
  });

  if (assistantCfg.enabled && !geminiRouter.isConfigured()) {
    logger.warn('GEMINI_API_KEY belum diisi di .env — fitur AI Agent & parser PDF tidak aktif.');
  }

  const scheduleManager = new ScheduleManager({
    geminiRouter,
    config: ummCfg,
    onScheduleUpdated: async ({ schedule, diff, summaryText, pdfBuffer }) => {
      if (!infoGroupJid) {
        logger.warn('Grup "infoo" belum ditemukan — rangkuman jadwal tidak dapat dikirim otomatis.');
        return;
      }

      if (assistantCfg.dryRun) {
        logger.test(`[INFOO SCHEDULE DRY-RUN -> ${infoGroupJid}]\n${summaryText}`);
        return;
      }

      try {
        await sendTrackedText(infoGroupJid, summaryText);
        if (pdfBuffer) {
          await sendTrackedDocument(infoGroupJid, {
            buffer: pdfBuffer,
            fileName: schedule.fileName || `Jadwal-${schedule.type}-v${schedule.version}.pdf`,
            mimetype: 'application/pdf',
            caption: `📎 Lampiran resmi: ${schedule.title} (v${schedule.version})`,
          });
        }
        logger.list(`Rangkuman MK Semester 7 + PDF ${schedule.type} v${schedule.version} terkirim ke grup infoo!`, {
          infoGroupJid,
          hasDiff: Boolean(diff?.hasChanges),
        });
      } catch (err) {
        logger.error('Gagal mengirim update jadwal UMM ke grup infoo', { err: err.message });
      }
    },
  });

  const reminderStore = new ReminderStore({
    onDue: async (item) => {
      const msg = `⏰ *PENGINGAT*\n${item.message}`;
      if (assistantCfg.dryRun) {
        logger.test(`[REMINDER DRY-RUN -> ${item.targetJid}]\n${msg}`);
        return;
      }
      if (!activeSock) return;
      await sendTrackedText(item.targetJid, msg);
      logger.info('Pengingat jatuh tempo terkirim', { targetJid: item.targetJid, id: item.id });
    },
  });

  const groupMemory = new GroupMemory();
  const memStats = groupMemory.getStats();
  if (memStats.hasProfile || memStats.archiveCount > 0) {
    logger.info('Memori grup "infoo" dimuat', memStats);
  }

  const usageLogger = new UsageLogger();
  const titipStore = new TitipStore({
    maxApproved: config.rules?.maxTitipApproved ?? 5,
    maxPending: config.rules?.maxTitipPending ?? 10,
  });
  const dynamicGroupsPath = path.resolve(process.cwd(), 'data', 'dynamic-groups.json');
  function loadDynamicGroups() {
    try {
      if (fs.existsSync(dynamicGroupsPath)) {
        const parsed = JSON.parse(fs.readFileSync(dynamicGroupsPath, 'utf-8'));
        if (Array.isArray(parsed?.allowedJids)) {
          return parsed.allowedJids.map(normalizeJid).filter(Boolean);
        }
      }
    } catch {
      // abaikan
    }
    return [];
  }
  function saveDynamicGroup(op, jid) {
    const set = new Set(loadDynamicGroups());
    const norm = normalizeJid(jid);
    if (!norm) return;
    if (op === 'add') set.add(norm);
    else set.delete(norm);
    try {
      const dir = path.dirname(dynamicGroupsPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        dynamicGroupsPath,
        JSON.stringify({ allowedJids: Array.from(set), updatedAt: new Date().toISOString() }, null, 2),
        'utf-8'
      );
    } catch {
      // abaikan
    }
  }

  // Bangun jalur (pipeline) bimbingan yang 100% terisolasi: PROD (state-prod.json) & TEST (state-test.json)
  const bimbinganPipelines = activeModes.map((modeName) => {
    const isPipelineTest = modeName === 'TEST';
    const grpCfg = config.groups?.[modeName] || {};
    const sndCfg = config.allowedTriggerSenders?.[modeName] || {};
    const stateFile = path.resolve(process.cwd(), 'data', `state-${modeName.toLowerCase()}.json`);
    const store = new SessionStore(stateFile);
    const notifyTag = isPipelineTest ? '🧪 *[TEST]*' : '*[PROD]*';

    const pipeline = {
      modeName,
      isTestMode: isPipelineTest,
      groupConfig: grpCfg,
      senderConfig: sndCfg,
      sessionStore: store,
      groupJid: grpCfg.jid ? normalizeJid(grpCfg.jid) : null,
      groupSubject: '',
      participantMap: new Map(),
      notifyTag,
      autoLister: null,
    };

    pipeline.autoLister = new AutoLister({
      config,
      sessionStore: store,
      getTeam: () => titipStore.getMergedTeam(config.team),
      sendText: async (text) => sendTrackedText(pipeline.groupJid, text),
      sendPresence: async (presence) => {
        if (!activeSock || !pipeline.groupJid) return;
        await activeSock.sendPresenceUpdate(presence, pipeline.groupJid);
      },
      markRead: async (msgKey) => {
        if (!activeSock || !msgKey) return;
        await activeSock.readMessages([msgKey]);
      },
      onNotifyOwner: async (msg) => notifyOwnerPrivate(`${pipeline.notifyTag} ${msg}`),
      onSessionVerified: !isPipelineTest
        ? (session) => {
            const consumed = titipStore.consumeApprovedAfterProdSubmit(session?.addedMembers || []);
            if (consumed.length > 0) {
              const names = consumed.map((c) => c.display).join(', ');
              logger.info('[PROD] Titipan bimbingan 1x pakai otomatis di-reset setelah sesi terverifikasi', {
                consumed: consumed.map((c) => c.display),
              });
              void notifyOwnerPrivate(
                `*[PROD]* 🧹 *Titipan 1x Pakai Otomatis Di-reset:* ${names}\n_(Supaya minggu depan tidak ikut ter-list otomatis kecuali nitip & di-ACC lagi.)_`
              );
            }
          }
        : undefined,
    });

    return pipeline;
  });

  const prodPipeline = bimbinganPipelines.find((p) => p.modeName === 'PROD') || null;
  const testPipeline = bimbinganPipelines.find((p) => p.modeName === 'TEST') || null;
  const primarySessionStore = (prodPipeline || bimbinganPipelines[0])?.sessionStore || null;
  const secondaryTestSessionStore = prodPipeline && testPipeline ? testPipeline.sessionStore : null;

  const waAgent = new WaAgent({
    config,
    geminiRouter,
    scheduleManager,
    reminderStore,
    groupMemory,
    sessionStore: primarySessionStore,
    testSessionStore: secondaryTestSessionStore,
    titipStore,
    usageLogger,
    onNotifyOwner: async (msg) => notifyOwnerPrivate(msg),
    getBotStatus: () => ({
      startedAtMs,
      pid: process.pid,
      dryRun: Boolean(config.dryRun),
      pipelines: bimbinganPipelines.map((p) => ({
        mode: p.modeName,
        subject: p.groupSubject || p.groupConfig?.nameMatch || p.groupJid || '-',
        locked: Boolean(p.groupJid),
      })),
    }),
    onDynamicGroupChange: saveDynamicGroup,
    resolveChatName: (jid) => groupDirectory.get(normalizeJid(jid))?.subject || '',
    resolveSenderPhone: (remoteJid, info) => {
      const grp = groupDirectory.get(normalizeJid(remoteJid));
      if (!grp) return '';
      const p =
        grp.participantsByJid.get(normalizeJid(info.participant || '')) ||
        grp.participantsByJid.get(normalizeJid(info.senderLid || ''));
      return p?.phoneNumber || (p?.id?.endsWith('@s.whatsapp.net') ? p.id : '');
    },
    sendMessage: async (jid, text, quotedRaw, mentions) => sendTrackedText(jid, text, quotedRaw, mentions),
    sendDocument: async (jid, docOpts) => sendTrackedDocument(jid, docOpts),
    sendPresence: async (jid, presence) => {
      if (!activeSock || !jid) return;
      await activeSock.sendPresenceUpdate(presence, jid);
    },
    downloadMedia: async (rawMsg) => downloadMediaBuffer(rawMsg, activeSock),
    isSentByBot: (id) => sentByBotIds.has(id),
  });

  const client = await createWhatsAppClient({
    config,
    onReady: async (sock, connMeta = {}) => {
      activeSock = sock;
      if (ownerDmJid && normalizeJid(sock.user?.id || '') === ownerDmJid && sock.user?.lid) {
        rememberOwnerDmLid(sock.user.lid);
      }

      const allGroups = await listAllGroups(sock);
      groupDirectory = new Map();
      for (const g of allGroups) {
        cacheGroupMetadata(g);
        groupDirectory.set(normalizeJid(g.id), {
          subject: g.subject || '',
          participantsByJid: buildParticipantMap(g),
        });
      }

      if (LIST_GROUPS_ONLY) {
        console.log('\n=== DAFTAR GRUP WA ===');
        for (const g of allGroups) {
          console.log(`- ${g.subject} | JID: ${g.id} | Anggota: ${g.participants?.length || 0}`);
        }
        console.log('======================\n');
        client.stop();
        process.exit(0);
      }

      // 1) Resolve semua grup target Bimbingan TA (PROD & TEST secara terpisah!)
      const claimedGroupJids = new Set();
      for (const pipeline of bimbinganPipelines) {
        const group = matchGroupFromList(allGroups, pipeline.groupConfig);
        if (!group) {
          pipeline.groupJid = null;
          logger.error(
            `Grup target bimbingan [${pipeline.modeName}] tidak ditemukan ("${pipeline.groupConfig.jid || pipeline.groupConfig.nameMatch}"). Jalankan "npm run list-groups" untuk melihat JID grup.`
          );
          continue;
        }
        const normJid = normalizeJid(group.id);
        if (claimedGroupJids.has(normJid)) {
          pipeline.groupJid = null;
          logger.error(
            `Grup [${pipeline.modeName}] memiliki JID yang sama dengan jalur lain (${normJid}) — dinonaktifkan agar tidak bentrok!`
          );
          continue;
        }
        claimedGroupJids.add(normJid);
        pipeline.groupJid = normJid;
        pipeline.groupSubject = group.subject || '';
        pipeline.participantMap = buildParticipantMap(group);
        logger.info(`Grup target bimbingan [${pipeline.modeName}] terkunci: "${group.subject}"`, {
          jid: pipeline.groupJid,
          members: group.participants?.length || 0,
        });

        if (pipeline.isTestMode) {
          logger.info('Daftar anggota grup testing (gunakan JID ini bila perlu filter ketat):');
          for (const p of group.participants || []) {
            logger.info(`  anggota: ${p.id}`, {
              admin: p.admin || null,
              name: p.name || p.notify || '',
            });
          }
        }
      }

      // 2) Resolve grup PROD Bimbingan TA + semua grup bertema "bimbingan" agar SELALU diblokir keras dari auto-reply AI Agent
      const prodGroup = matchGroupFromList(allGroups, config.groups?.PROD);
      const blockedGroupJids = new Set();
      if (prodGroup?.id) {
        blockedGroupJids.add(normalizeJid(prodGroup.id));
      } else if (config.groups?.PROD?.jid) {
        blockedGroupJids.add(normalizeJid(config.groups.PROD.jid));
      }
      for (const g of allGroups) {
        if (/bimbingan/i.test(g.subject || '')) {
          blockedGroupJids.add(normalizeJid(g.id));
        }
      }
      const blockedList = Array.from(blockedGroupJids);

      // 3) Resolve grup infoo & grup whitelist AI Agent
      const resolvedAllowedJids = [];
      if (assistantCfg.enabled) {
        const infoGroup = matchGroupFromList(allGroups, assistantCfg.infoGroup);
        if (infoGroup) {
          infoGroupJid = normalizeJid(infoGroup.id);
          resolvedAllowedJids.push(infoGroupJid);
          logger.info(`Grup infoo terkunci untuk jadwal UMM & AI Agent: "${infoGroup.subject}"`, {
            jid: infoGroupJid,
          });
        } else {
          logger.warn(
            `Grup "${assistantCfg.infoGroup?.jid || assistantCfg.infoGroup?.nameMatch || 'infoo'}" belum ditemukan di daftar grup WA.`
          );
        }

        for (const agCfg of assistantCfg.allowedGroups || []) {
          const matched = matchGroupFromList(allGroups, agCfg);
          if (matched?.id) {
            resolvedAllowedJids.push(normalizeJid(matched.id));
            logger.info(`Grup whitelist AI Agent aktif: "${matched.subject}"`, {
              jid: normalizeJid(matched.id),
            });
          }
        }
        for (const dynJid of loadDynamicGroups()) {
          resolvedAllowedJids.push(dynJid);
        }

        const botJids = [sock.user?.id, sock.user?.lid].filter(Boolean);
        const baseOwnerJids = [
          ownerDmJid,
          resolvedOwnerDmLid,
          ...(assistantCfg.ownerJids || []),
          ...botJids,
        ].filter(Boolean);
        const ownerPhones = new Set(
          baseOwnerJids
            .map(normalizeJid)
            .filter((j) => j.endsWith('@s.whatsapp.net'))
            .map((j) => j.split('@')[0])
        );

        // Otomatis pelajari LID owner dari daftar peserta semua grup (termasuk grup infoo!)
        const discoveredOwnerLids = [];
        for (const g of allGroups) {
          for (const p of g.participants || []) {
            const pId = normalizeJid(p.id || '');
            const pPhone = normalizeJid(p.phoneNumber || '');
            const pLid = normalizeJid(p.lid || '');
            const phoneDigits = [pId, pPhone]
              .filter((x) => x.endsWith('@s.whatsapp.net'))
              .map((x) => x.split('@')[0]);
            if (phoneDigits.some((d) => ownerPhones.has(d))) {
              if (pId) discoveredOwnerLids.push(pId);
              if (pLid) discoveredOwnerLids.push(pLid);
              if (pPhone) discoveredOwnerLids.push(pPhone);
            }
          }
        }

        const ownerJids = [...baseOwnerJids, ...discoveredOwnerLids];
        const explicitTeamJids = [
          ...(config.rules?.teamSenderJids || []),
          ...(config.team || []).flatMap((m) => m.jids || []),
        ]
          .map(normalizeJid)
          .filter(Boolean);

        // Simpan whitelist pengirim terpercaya untuk Opsi 2 (owner 280 & 5559 + JID tim bila diisi)
        trustedEditorJids = new Set([...ownerJids.map(normalizeJid), ...explicitTeamJids]);
        trustedEditorPhones = new Set(
          Array.from(trustedEditorJids)
            .filter((j) => j.endsWith('@s.whatsapp.net'))
            .map((j) => j.split('@')[0])
        );

        const testGroup = matchGroupFromList(allGroups, config.groups?.TEST);
        waAgent.configureIdentity({
          botJids,
          ownerDmJid,
          ownerJids,
          infoGroupJid,
          testGroupJid: testGroup?.id ? normalizeJid(testGroup.id) : '',
          allowedGroupJids: resolvedAllowedJids,
          blockedGroupJids: blockedList,
        });

        logger.info('AI Agent WhatsApp dikonfigurasi', {
          botJids: botJids.map(normalizeJid),
          ownerDmJid: ownerDmJid || '(belum diisi)',
          ownerJids: Array.from(new Set(ownerJids.map(normalizeJid))),
          allowedGroupsCount: new Set(resolvedAllowedJids).size,
          blockedGroupsCount: blockedList.length,
          aiConfigured: geminiRouter.isConfigured(),
        });
      }

      if (!backgroundStarted) {
        backgroundStarted = true;
        if (ummCfg.enabled) {
          scheduleManager.startWatchers();
        }
        reminderStore.start({
          browserCheckConfig: ummCfg.browserCheckReminder,
          onBrowserCheckReminder: async () => {
            if (!ownerDmJid) return;
            const url =
              ummCfg.browserCheckReminder?.url || 'https://informatika.umm.ac.id/jadwal-kuliah/';
            await notifyOwnerPrivate(
              `🔎 *Pengingat Cek Jadwal UAS/UTS UMM*\n` +
                `Silakan cek sebentar di browser: ${url}\n` +
                `Jika ada PDF baru atau revisi, kirim file PDF-nya ke chat ini dengan caption \`!update-uas\` (atau simpan ke folder \`data/schedules/inbox/\`) agar bot otomatis merangkum MK Semester 7 dan kirim ke grup *infoo*.`
            );
          },
        });
      }

      logger.info(
        config.dryRun
          ? 'Auto-List Bimbingan SIAP (DRY-RUN: cetak draft di terminal).'
          : 'Auto-List Bimbingan SIAP (FULL AUTO LIVE!).'
      );

      // Kirim notifikasi status Online / Reconnect ke "Pesan ke diri sendiri" (280)
      if (!LIST_GROUPS_ONLY && assistantCfg.notifyLifecycleToOwnerDm !== false) {
        const nowStr = formatWibDateTime(Date.now());
        if (!connMeta.isReconnect) {
          const pipeSummary = bimbinganPipelines
            .map((p) => `${p.isTestMode ? '🧪 [TEST]' : '[PROD]'} ${p.groupSubject || p.groupConfig?.nameMatch || '-'}${p.groupJid ? '' : ' (belum ditemukan)'}`)
            .join(' + ');
          const teamNames = titipStore
            .getMergedTeam(config.team)
            .map((m) => (m.isTitip ? `${m.display} (titip)` : m.display))
            .join(', ');
          void notifyOwnerPrivate(
            `🟢 *Bot WA Online & Siap Siaga!*\n` +
              `• Waktu: ${nowStr}\n` +
              `• Jalur: ${pipeSummary}\n` +
              `• Tim auto-list: ${teamNames}\n` +
              `• Mode: ${config.dryRun ? 'DRY-RUN' : 'FULL AUTO LIVE'} (PID ${process.pid})\n` +
              `_(Ketik \`!status\` kapan saja di chat ini untuk cek bot masih hidup.)_`
          );
        } else if (Date.now() - lastReconnectNotifMs >= 5 * 60_000) {
          lastReconnectNotifMs = Date.now();
          const disc = connMeta.lastDisconnect;
          const downSec = disc?.atMs ? Math.max(1, Math.round((Date.now() - disc.atMs) / 1000)) : null;
          void notifyOwnerPrivate(
            `🔄 *Bot WA Tersambung Kembali!*\n` +
              `• Waktu: ${nowStr}\n` +
              (disc?.reason ? `• Penyebab putus: ${disc.reason}${downSec ? ` (${downSec} dtk)` : ''}\n` : '') +
              `• Status: Kembali siaga penuh (PID ${process.pid}).`
          );
        }
      }
    },

    onMessages: async (sock, { messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;

      for (const msg of messages || []) {
        rememberMessage(msg);
        const info = extractMessageInfo(msg);
        if (!info) continue;

        // Proteksi pesan lama (mis. saat reconnect)
        const matchedPipeline = bimbinganPipelines.find(
          (p) => p.groupJid && p.groupJid === info.remoteJid
        );
        const ageSec = (Date.now() - info.timestampMs) / 1000;
        const maxAge = config.rules?.maxMessageAgeSeconds ?? 120;
        if (ageSec > maxAge) {
          if (matchedPipeline) {
            logger.skip(`Abaikan pesan lama [${matchedPipeline.modeName}] (${Math.round(ageSec)}s)`, { id: info.id });
          }
          continue;
        }

        // Otomatis pelajari LID owner 280 jika ada pesan masuk darinya (baik DM maupun di grup)
        if (ownerDmJid && info.senderPn && normalizeJid(info.senderPn) === ownerDmJid) {
          const candidateLid =
            (info.senderLid && info.senderLid.endsWith('@lid') && info.senderLid) ||
            (info.participant && info.participant.endsWith('@lid') && info.participant) ||
            (!info.remoteJid.endsWith('@g.us') && info.remoteJid.endsWith('@lid') && info.remoteJid);
          if (candidateLid) {
            rememberOwnerDmLid(candidateLid);
          }
        }

        // === ROUTE 1: GRUP TARGET BIMBINGAN (PROD & TEST TERISOLASI PENUH) ===
        let consumedByBimbingan = false;
        if (matchedPipeline) {
          const {
            modeName,
            isTestMode: pipeIsTest,
            sessionStore: pipeStore,
            autoLister: pipeAutoLister,
            senderConfig: pipeSenderCfg,
            participantMap: pipeParticipants,
            notifyTag,
          } = matchedPipeline;

          // Tangani revoke (pesan dihapus)
          if (info.isRevoke) {
            const active = pipeStore.getActiveSession();
            if (active && active.triggerMsgId === info.revokedId && active.status !== 'SUBMITTED') {
              pipeAutoLister.cancelPending('TRIGGER_REVOKED');
              pipeStore.closeSession('TRIGGER_REVOKED');
              logger.warn(`[${modeName}] Pesan pembuka list dihapus oleh pengirim. Sesi dibatalkan.`);
            }
            continue;
          }

          // Jika WA Utama sendiri mengirim list secara manual, sinkronkan state
          if (info.fromMe) {
            const active = pipeStore.getActiveSession();
            if (active && active.status !== 'CLOSED' && info.text) {
              const parsedSelf = parseListMessage(info.text);
              if (parsedSelf.hasAnySlot) {
                pipeAutoLister.handleIncomingListUpdate({
                  msgId: info.id,
                  text: info.text,
                  parsed: parsedSelf,
                  fromSelf: true,
                });
                consumedByBimbingan = true;
              }
            }
          } else {
            const participantMeta = pipeParticipants.get(info.participant) || null;
            const allowedTrigger = isTriggerSender(info, pipeSenderCfg, participantMeta);
            const activeSession = pipeStore.getActiveSession();
            const decision = classifyMessage({
              info,
              isAllowedTriggerSender: allowedTrigger,
              isTestMode: pipeIsTest,
              activeSession,
              team: titipStore.getMergedTeam(config.team),
            });

            switch (decision.type) {
              case 'OPEN_LIST': {
                consumedByBimbingan = true;
                logger.list(`=== [${modeName}] PEMBUKA LIST BIMBINGAN TERDETEKSI ===`, {
                  sender: info.pushName || info.participant,
                  sections: decision.parsed.sections.map((s) => ({
                    title: s.title || 'utama',
                    quota: s.effectiveQuota === null ? 'unlimited' : s.effectiveQuota,
                    remaining: s.remainingSlots === Infinity ? 'unlimited' : s.remainingSlots,
                  })),
                });

                void notifyOwnerPrivate(
                  `${notifyTag} 📢 *Bimbingan TA Dibuka!* (${info.pushName || info.participant})\n` +
                    `${info.text.slice(0, 500)}`
                );

                pipeStore.openSession({
                  msgId: info.id,
                  parsed: decision.parsed,
                  timestampMs: info.timestampMs,
                  senderJid: info.participant,
                  groupJid: info.remoteJid,
                  mode: modeName,
                });
                pipeAutoLister.scheduleAttempt({ isCorrection: false, triggerMsgKey: msg.key });
                break;
              }

              case 'LIST_UPDATE':
              case 'LECTURER_LIST_UPDATE': {
                consumedByBimbingan = true;
                const isOfficial = decision.type === 'LECTURER_LIST_UPDATE';
                const trustedEditor = isTrustedListEditor(info, participantMeta, pipeIsTest);
                logger.info(
                  isOfficial
                    ? `[${modeName}] Dosen mengirim update/koreksi list resmi.`
                    : `[${modeName}] Update list dari ${info.pushName || info.participant}`,
                  {
                    filledSlots: decision.parsed.sections.reduce((n, s) => n + s.filledCount, 0),
                    trustedEditor,
                  }
                );
                pipeAutoLister.handleIncomingListUpdate({
                  msgId: info.id,
                  text: info.text,
                  parsed: decision.parsed,
                  fromSelf: false,
                  isOfficialLecturer: isOfficial,
                  isTrustedEditor: trustedEditor,
                  senderName: info.pushName || info.senderPn || info.participant,
                  triggerMsgKey: msg.key,
                });
                break;
              }

              case 'STOP_AT_NUMBER': {
                consumedByBimbingan = true;
                const active = pipeStore.getActiveSession();
                if (active && active.status !== 'CLOSED') {
                  active.hardCapQuota = decision.stopAtNumber;
                  pipeStore.save();
                  logger.warn(`[${modeName}] Batas kuota diperbarui dosen: Stop di nomor ${decision.stopAtNumber}.`);
                  void notifyOwnerPrivate(
                    `${notifyTag} 🛑 *Info Bimbingan:* Batas kuota diperbarui menjadi *Stop di nomor ${decision.stopAtNumber}*.`
                  );
                }
                break;
              }

              case 'CLOSE_SESSION': {
                consumedByBimbingan = true;
                pipeAutoLister.cancelPending(decision.reason);
                pipeStore.closeSession(decision.reason);
                logger.warn(`[${modeName}] Sesi ditutup oleh pengirim (${decision.reason}).`, {
                  preview: info.text.slice(0, 120),
                });
                void notifyOwnerPrivate(
                  `${notifyTag} 🔒 *Sesi Bimbingan Ditutup* (${decision.reason}):\n${info.text.slice(0, 300)}`
                );
                break;
              }

              case 'IMPORTANT_INFO': {
                logger.warn(
                  `[${modeName}] INFO PENTING [${decision.reason}] dari ${info.pushName || info.participant}:`,
                  { text: info.text.slice(0, 220) }
                );
                beep(config.rules?.beepsOnAction, 1);
                // Kirim HANYA ke DM pribadi owner (+62 857-8567-2280), TIDAK PERNAH ke grup infoo!
                void notifyOwnerPrivate(
                  `${notifyTag} 📌 *Info Penting Bimbingan [${decision.reason}]*\n` +
                    `Dari: ${info.pushName || info.participant}\n\n${info.text.slice(0, 900)}`
                );
                break;
              }

              default: {
                if (pipeIsTest && info.text) {
                  logger.skip(`[${modeName}] Abaikan [${decision.reason}]`, {
                    sender: info.pushName || info.participant,
                    preview: info.text.slice(0, 80),
                  });
                }
                break;
              }
            }
          }
        }

        // === ROUTE 2: AI AGENT, JADWAL UMM, & REMINDER ===
        // Grup Bimbingan TA (PROD) tidak pernah diteruskan ke WaAgent (3 lapis proteksi).
        const isProdBimbinganGroup = Boolean(prodPipeline?.groupJid && info.remoteJid === prodPipeline.groupJid);
        if (!consumedByBimbingan && !isProdBimbinganGroup && assistantCfg.enabled) {
          const handledByAgent = await waAgent.handleMessage(info);
          // Diagnostik khusus di grup testing (bot wa) jika pesan media/non-teks tidak terpicu AI Agent
          if (
            !handledByAgent &&
            testPipeline?.groupJid &&
            info.remoteJid === testPipeline.groupJid &&
            !info.fromMe &&
            !info.isReaction &&
            !info.text
          ) {
            logger.skip('Media/non-teks di grup testing tidak memicu AI Agent', {
              sender: info.pushName || info.participant,
              rawKeys: info.rawMessageKeys,
              unwrappedKeys: info.unwrappedKeys,
              hasSticker: info.hasSticker,
              hasVideo: info.hasVideo,
              hasAudio: info.hasAudio,
              hasImage: info.hasImage,
              quotedId: info.quotedId || null,
              quotedParticipant: info.quotedParticipant || null,
            });
          }
        }
      }
    },

    onMessagesUpdate: async (sock, updates) => {
      for (const upd of updates || []) {
        if (upd?.update?.status === 0 && upd?.key?.id && sentByBotIds.has(upd.key.id)) {
          logger.warn('Status pengiriman pesan bot gagal/ERROR dari server WA', {
            remoteJid: upd.key.remoteJid,
            id: upd.key.id,
          });
        }
        const updJid = normalizeJid(upd?.key?.remoteJid || '');
        const updPipeline = bimbinganPipelines.find((p) => p.groupJid && p.groupJid === updJid);
        if (!updPipeline) continue;
        if (upd?.update?.message) {
          const fakeMsg = {
            key: upd.key,
            message: upd.update.message,
            messageTimestamp: Math.floor(Date.now() / 1000),
          };
          const info = extractMessageInfo(fakeMsg);
          if (info?.text) {
            logger.info(`[${updPipeline.modeName}] Pesan di grup target di-edit`, {
              id: info.id,
              preview: info.text.slice(0, 120),
            });
            const active = updPipeline.sessionStore.getActiveSession();
            if (active && active.triggerMsgId === info.id && active.status !== 'SUBMITTED') {
              const parsed = parseListMessage(info.text);
              if (parsed.sections.length > 0) {
                updPipeline.sessionStore.updateSnapshot({
                  msgId: info.id,
                  text: info.text,
                  parsed,
                  force: true,
                });
                updPipeline.autoLister.scheduleAttempt({ isCorrection: false });
              }
            }
          }
        }
      }
    },
  });

  const shutdown = async (signal = 'STOP') => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info(`Menghentikan bot dengan aman (${signal})...`);

    if (!LIST_GROUPS_ONLY && activeSock && assistantCfg.notifyLifecycleToOwnerDm !== false) {
      const nowStr = formatWibDateTime(Date.now());
      try {
        await Promise.race([
          notifyOwnerPrivate(
            `🔴 *Bot WA Dimatikan*\n` +
              `• Waktu: ${nowStr}\n` +
              `• Penyebab: Stop / Shutdown normal (${signal})`
          ),
          new Promise((resolve) => setTimeout(resolve, 3500)),
        ]);
      } catch {
        // abaikan jika socket sudah tertutup
      }
    }

    for (const p of bimbinganPipelines) {
      p.autoLister?.cancelPending('SHUTDOWN');
    }
    scheduleManager.stopWatchers();
    reminderStore.stop();
    client.stop();
    releaseSingleInstanceLock();
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGBREAK', () => { void shutdown('SIGBREAK'); });
}

process.on('unhandledRejection', (reason) => {
  const stack = String(reason?.stack || reason?.message || reason || '');
  const isBaileysRetryBug =
    stack.includes('sendRetryRequest') ||
    stack.includes('sendPeerDataOperationMessage') ||
    stack.includes('MessageCounterError') ||
    stack.includes('Bad MAC') ||
    (stack.includes('assertSessions') && stack.includes('bad-request'));

  if (isBaileysRetryBug) {
    logger.warn('Retry dekripsi pesan lama dari Baileys gagal (diabaikan agar bot tidak crash).', {
      reason: reason?.message || String(reason),
    });
    return;
  }

  logger.error('Unhandled promise rejection', { err: stack });
});

main().catch((err) => {
  logger.error('Fatal error saat menjalankan bot', { err: err.stack || err.message });
  process.exit(1);
});
