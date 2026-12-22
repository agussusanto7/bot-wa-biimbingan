import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from './utils/env.js';
import { loadConfig, getActiveGroupConfig, getActiveSenderConfig } from './config.js';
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
import { ReminderStore } from './services/reminderStore.js';
import { GroupMemory } from './services/groupMemory.js';
import { WaAgent } from './ai/waAgent.js';
import { UsageLogger } from './utils/usageLogger.js';
import { logger, beep } from './utils/logger.js';

loadEnv();

const LIST_GROUPS_ONLY = process.argv.includes('--list-groups');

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
  const config = loadConfig();
  const groupConfig = getActiveGroupConfig(config);
  const senderConfig = getActiveSenderConfig(config);
  const assistantCfg = config.assistant || { enabled: false };
  const ummCfg = config.ummSchedule || { enabled: false };
  const isTestMode = config.mode === 'TEST';

  logger.info('=== BOT WA BIMBINGAN & AI AGENT STARTED ===', {
    mode: config.mode,
    dryRun: config.dryRun,
    targetGroup: groupConfig.jid || groupConfig.nameMatch,
    assistantEnabled: Boolean(assistantCfg.enabled),
    assistantDryRun: Boolean(assistantCfg.dryRun),
    team: config.team.map((m) => m.display),
  });

  // Pisahkan file state antara TEST dan PROD agar testing tidak pernah mengganggu sesi PROD!
  const statePath = path.resolve(process.cwd(), 'data', `state-${config.mode.toLowerCase()}.json`);
  const sessionStore = new SessionStore(statePath);
  let activeSock = null;
  let targetGroupJid = groupConfig.jid ? normalizeJid(groupConfig.jid) : null;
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

  let participantMap = new Map();
  let groupDirectory = new Map(); // Map<groupJid, { subject, participantsByJid }>
  let trustedEditorJids = new Set();
  let trustedEditorPhones = new Set();
  let backgroundStarted = false;

  function isTrustedListEditor(info, participantMeta = null) {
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

    // Di mode PROD, kenali juga edit langsung dari anggota tim (Vinito/Agus/Richa) via nama profil/kontak
    if (!isTestMode) {
      const names = [info.pushName, participantMeta?.notify, participantMeta?.name].filter(Boolean);
      for (const n of names) {
        if ((config.team || []).some((m) => memberMatchesText(m, n))) {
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
  // Utamakan @lid aktif (wajib di WA Web/Baileys 6.7.x untuk akun LID), fallback ke @s.whatsapp.net.
  async function notifyOwnerPrivate(text) {
    if (!assistantCfg.forwardBimbinganToOwnerDm || (!resolvedOwnerDmLid && !ownerDmJid)) return;
    const targets = Array.from(new Set([resolvedOwnerDmLid, ownerDmJid].filter(Boolean)));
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

  const waAgent = new WaAgent({
    config,
    geminiRouter,
    scheduleManager,
    reminderStore,
    groupMemory,
    sessionStore,
    usageLogger,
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

  const autoLister = new AutoLister({
    config,
    sessionStore,
    sendText: async (text) => sendTrackedText(targetGroupJid, text),
    sendPresence: async (presence) => {
      if (!activeSock || !targetGroupJid) return;
      await activeSock.sendPresenceUpdate(presence, targetGroupJid);
    },
    markRead: async (msgKey) => {
      if (!activeSock || !msgKey) return;
      await activeSock.readMessages([msgKey]);
    },
    onNotifyOwner: async (msg) => notifyOwnerPrivate(msg),
  });

  const client = await createWhatsAppClient({
    config,
    onReady: async (sock) => {
      activeSock = sock;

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

      // 1) Resolve grup target Bimbingan TA
      const group = matchGroupFromList(allGroups, groupConfig);
      if (!group) {
        logger.error(
          `Grup target bimbingan tidak ditemukan ("${groupConfig.jid || groupConfig.nameMatch}"). Jalankan "npm run list-groups" untuk melihat JID grup.`
        );
      } else {
        targetGroupJid = normalizeJid(group.id);
        participantMap = buildParticipantMap(group);
        logger.info(`Grup target bimbingan terkunci: "${group.subject}"`, {
          jid: targetGroupJid,
          members: group.participants?.length || 0,
        });

        if (isTestMode) {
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
    },

    onMessages: async (sock, { messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;

      for (const msg of messages || []) {
        rememberMessage(msg);
        const info = extractMessageInfo(msg);
        if (!info) continue;

        // Proteksi pesan lama (mis. saat reconnect)
        const ageSec = (Date.now() - info.timestampMs) / 1000;
        const maxAge = config.rules?.maxMessageAgeSeconds ?? 120;
        if (ageSec > maxAge) {
          if (info.remoteJid === targetGroupJid) {
            logger.skip(`Abaikan pesan lama (${Math.round(ageSec)}s)`, { id: info.id });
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

        // === ROUTE 1: GRUP TARGET BIMBINGAN ===
        let consumedByBimbingan = false;
        if (targetGroupJid && info.remoteJid === targetGroupJid) {
          // Tangani revoke (pesan dihapus)
          if (info.isRevoke) {
            const active = sessionStore.getActiveSession();
            if (active && active.triggerMsgId === info.revokedId && active.status !== 'SUBMITTED') {
              autoLister.cancelPending('TRIGGER_REVOKED');
              sessionStore.closeSession('TRIGGER_REVOKED');
              logger.warn('Pesan pembuka list dihapus oleh pengirim. Sesi dibatalkan.');
            }
            continue;
          }

          // Jika WA Utama sendiri mengirim list secara manual, sinkronkan state
          if (info.fromMe) {
            const active = sessionStore.getActiveSession();
            if (active && active.status !== 'CLOSED' && info.text) {
              const parsedSelf = parseListMessage(info.text);
              if (parsedSelf.hasAnySlot) {
                autoLister.handleIncomingListUpdate({
                  msgId: info.id,
                  text: info.text,
                  parsed: parsedSelf,
                  fromSelf: true,
                });
                consumedByBimbingan = true;
              }
            }
          } else {
            const participantMeta = participantMap.get(info.participant) || null;
            const allowedTrigger = isTriggerSender(info, senderConfig, participantMeta);
            const activeSession = sessionStore.getActiveSession();
            const decision = classifyMessage({
              info,
              isAllowedTriggerSender: allowedTrigger,
              isTestMode,
              activeSession,
              team: config.team,
            });

            switch (decision.type) {
              case 'OPEN_LIST': {
                consumedByBimbingan = true;
                logger.list('=== PEMBUKA LIST BIMBINGAN TERDETEKSI ===', {
                  sender: info.pushName || info.participant,
                  sections: decision.parsed.sections.map((s) => ({
                    title: s.title || 'utama',
                    quota: s.effectiveQuota === null ? 'unlimited' : s.effectiveQuota,
                    remaining: s.remainingSlots === Infinity ? 'unlimited' : s.remainingSlots,
                  })),
                });

                void notifyOwnerPrivate(
                  `📢 *Bimbingan TA Dibuka!* (${info.pushName || info.participant})\n` +
                    `${info.text.slice(0, 500)}`
                );

                sessionStore.openSession({
                  msgId: info.id,
                  parsed: decision.parsed,
                  timestampMs: info.timestampMs,
                  senderJid: info.participant,
                  groupJid: info.remoteJid,
                  mode: config.mode,
                });
                autoLister.scheduleAttempt({ isCorrection: false, triggerMsgKey: msg.key });
                break;
              }

              case 'LIST_UPDATE':
              case 'LECTURER_LIST_UPDATE': {
                consumedByBimbingan = true;
                const isOfficial = decision.type === 'LECTURER_LIST_UPDATE';
                const trustedEditor = isTrustedListEditor(info, participantMeta);
                logger.info(
                  isOfficial
                    ? 'Dosen mengirim update/koreksi list resmi.'
                    : `Update list dari ${info.pushName || info.participant}`,
                  {
                    filledSlots: decision.parsed.sections.reduce((n, s) => n + s.filledCount, 0),
                    trustedEditor,
                  }
                );
                autoLister.handleIncomingListUpdate({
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
                const active = sessionStore.getActiveSession();
                if (active && active.status !== 'CLOSED') {
                  active.hardCapQuota = decision.stopAtNumber;
                  sessionStore.save();
                  logger.warn(`Batas kuota diperbarui dosen: Stop di nomor ${decision.stopAtNumber}.`);
                  void notifyOwnerPrivate(
                    `🛑 *Info Bimbingan:* Batas kuota diperbarui menjadi *Stop di nomor ${decision.stopAtNumber}*.`
                  );
                }
                break;
              }

              case 'CLOSE_SESSION': {
                consumedByBimbingan = true;
                autoLister.cancelPending(decision.reason);
                sessionStore.closeSession(decision.reason);
                logger.warn(`Sesi ditutup oleh pengirim (${decision.reason}).`, {
                  preview: info.text.slice(0, 120),
                });
                void notifyOwnerPrivate(
                  `🔒 *Sesi Bimbingan Ditutup* (${decision.reason}):\n${info.text.slice(0, 300)}`
                );
                break;
              }

              case 'IMPORTANT_INFO': {
                logger.warn(
                  `INFO PENTING [${decision.reason}] dari ${info.pushName || info.participant}:`,
                  { text: info.text.slice(0, 220) }
                );
                beep(config.rules?.beepsOnAction, 1);
                // Kirim HANYA ke DM pribadi owner (+62 857-8567-2280), TIDAK PERNAH ke grup infoo!
                void notifyOwnerPrivate(
                  `📌 *Info Penting Bimbingan [${decision.reason}]*\n` +
                    `Dari: ${info.pushName || info.participant}\n\n${info.text.slice(0, 900)}`
                );
                break;
              }

              default: {
                if (isTestMode && info.text) {
                  logger.skip(`Abaikan [${decision.reason}]`, {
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
        const isProdBimbinganGroup = !isTestMode && targetGroupJid && info.remoteJid === targetGroupJid;
        if (!consumedByBimbingan && !isProdBimbinganGroup && assistantCfg.enabled) {
          await waAgent.handleMessage(info);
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
        if (!targetGroupJid) continue;
        if (normalizeJid(upd?.key?.remoteJid || '') !== targetGroupJid) continue;
        if (upd?.update?.message) {
          const fakeMsg = {
            key: upd.key,
            message: upd.update.message,
            messageTimestamp: Math.floor(Date.now() / 1000),
          };
          const info = extractMessageInfo(fakeMsg);
          if (info?.text) {
            logger.info('Pesan di grup target di-edit', {
              id: info.id,
              preview: info.text.slice(0, 120),
            });
            const active = sessionStore.getActiveSession();
            if (active && active.triggerMsgId === info.id && active.status !== 'SUBMITTED') {
              const parsed = parseListMessage(info.text);
              if (parsed.sections.length > 0) {
                sessionStore.updateSnapshot({
                  msgId: info.id,
                  text: info.text,
                  parsed,
                  force: true,
                });
                autoLister.scheduleAttempt({ isCorrection: false });
              }
            }
          }
        }
      }
    },
  });

  const shutdown = () => {
    logger.info('Menghentikan bot dengan aman...');
    autoLister.cancelPending('SHUTDOWN');
    scheduleManager.stopWatchers();
    reminderStore.stop();
    client.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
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
