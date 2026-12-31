import fs from 'node:fs';
import { normalizeJid, jidToPhone } from '../wa/messageUtils.js';
import { formatSemester7Summary, detectScheduleType } from '../services/scheduleManager.js';
import { parseIndonesianReminder, formatWibDateTime } from '../services/reminderStore.js';
import { logger } from '../utils/logger.js';

const GROUP_COMMANDS = [
  'bot', 'ai', 'uas', 'uts', 'smt7', 'jadwal', 'cari', 'hari', 'pdf',
  'arsip', 'tu', 'link', 'ultah', 'rangkum',
  'ingatkan', 'remind', 'reminder', 'reminders',
  'model', 'models', 'help', 'menu',
];
const OWNER_COMMANDS = [
  ...GROUP_COMMANDS,
  'bimbingan', 'status', 'update-uas', 'update-uts', 'watch-url', 'log',
  'aktifkan-grup', 'matikan-grup',
  'titip', 'acc', 'tolak', 'batal', 'tim',
];

function extractCommand(text = '', allowedCommands = GROUP_COMMANDS) {
  const trimmed = String(text || '').trim();
  const match = trimmed.match(/^[!/]([a-z0-9-]+)(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const cmd = match[1].toLowerCase();
  if (!allowedCommands.includes(cmd)) return null;
  return { cmd, arg: (match[2] || '').trim() };
}

function startsWithAnyCommand(text, allowedCommands) {
  return Boolean(extractCommand(text, allowedCommands));
}

function isSimpleGreetingOrMenuTrigger(text = '') {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[!?.~,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return true;
  return /^(p+|hai+|halo+|hello+|helo+|hi+|oy+|woy+|tes+|test+|ping|bot|menu|fitur|bisa\s+apa(\s+aja)?|fiturnya\s+apa(\s+aja)?|caranya\s+gimana)$/.test(
    clean
  );
}

function stripOwnMention(text = '', botPhones = []) {
  let out = String(text || '');
  for (const phone of botPhones) {
    if (!phone) continue;
    const escaped = phone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`@${escaped}\\b`, 'gi'), ' ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

export class WaAgent {
  constructor({
    config,
    geminiRouter,
    scheduleManager,
    reminderStore,
    groupMemory = null,
    sessionStore = null,
    testSessionStore = null,
    titipStore = null,
    usageLogger = null,
    onNotifyOwner = null,
    getBotStatus = null,
    resolveChatName = null,
    resolveSenderPhone = null,
    onDynamicGroupChange = null,
    sendMessage,
    sendDocument,
    sendPresence,
    downloadMedia,
    isSentByBot,
  }) {
    this.config = config;
    this.geminiRouter = geminiRouter;
    this.scheduleManager = scheduleManager;
    this.reminderStore = reminderStore;
    this.groupMemory = groupMemory;
    this.sessionStore = sessionStore;
    this.testSessionStore = testSessionStore;
    this.titipStore = titipStore;
    this.usageLogger = usageLogger;
    this.onNotifyOwner = onNotifyOwner || (async () => {});
    this.getBotStatus = getBotStatus || (() => ({ startedAtMs: Date.now(), pid: process.pid, pipelines: [] }));
    this.resolveChatName = resolveChatName || (() => '');
    this.resolveSenderPhone = resolveSenderPhone || (() => '');
    this.onDynamicGroupChange = onDynamicGroupChange || (() => {});
    this.sendMessage = sendMessage;
    this.sendDocument = sendDocument;
    this.sendPresence = sendPresence || (async () => {});
    this.downloadMedia = downloadMedia;
    this.isSentByBot = isSentByBot || (() => false);

    // State runtime
    this.botJids = new Set(); // JID + LID akun WA bot (mis. 5559)
    this.botPhones = new Set();
    this.ownerDmJid = normalizeJid(config.assistant?.ownerDmJid || '');
    this.ownerJids = new Set(); // Semua JID/LID owner (mis. 280 & 5559)
    this.ownerPhones = new Set();
    this.infoGroupJid = normalizeJid(config.assistant?.infoGroup?.jid || '');
    this.testGroupJid = '';
    this.allowedGroupJids = new Set();
    this.blockedGroupJids = new Set();

    // Memori chat jangka pendek PER JID (tidak pernah tercampur antar grup/DM!)
    this.chatHistory = new Map(); // Map<jid, Array<{ role, sender, text, ts }>>
    this.cooldowns = new Map(); // Map<key, lastReplyMs>
  }

  registerOwnerIdentity(jid) {
    const norm = normalizeJid(jid);
    if (!norm) return;
    this.ownerJids.add(norm);
    const phone = jidToPhone(norm);
    if (phone && norm.endsWith('@s.whatsapp.net')) {
      this.ownerPhones.add(phone);
    }
  }

  configureIdentity({
    botJids = [],
    ownerDmJid = '',
    ownerJids = [],
    infoGroupJid = '',
    testGroupJid = '',
    allowedGroupJids = [],
    blockedGroupJids = [],
  }) {
    this.botJids.clear();
    this.botPhones.clear();
    this.ownerJids.clear();
    this.ownerPhones.clear();

    for (const j of botJids) {
      const norm = normalizeJid(j);
      if (!norm) continue;
      this.botJids.add(norm);
      const p = jidToPhone(norm);
      if (p) this.botPhones.add(p);
      // Akun bot sendiri (mis. 5559) juga selalu termasuk owner
      this.registerOwnerIdentity(norm);
    }

    if (ownerDmJid) {
      this.ownerDmJid = normalizeJid(ownerDmJid);
      this.registerOwnerIdentity(this.ownerDmJid);
    }
    for (const oj of ownerJids) {
      this.registerOwnerIdentity(oj);
    }
    if (infoGroupJid) this.infoGroupJid = normalizeJid(infoGroupJid);
    if (testGroupJid) this.testGroupJid = normalizeJid(testGroupJid);

    this.allowedGroupJids = new Set(allowedGroupJids.map(normalizeJid).filter(Boolean));
    this.blockedGroupJids = new Set(blockedGroupJids.map(normalizeJid).filter(Boolean));

    // Pastikan grup yang diblokir (mis. grup dosen Bimbingan TA) tidak pernah masuk whitelist
    for (const blocked of this.blockedGroupJids) {
      this.allowedGroupJids.delete(blocked);
    }
  }

  matchesOwnerJid(jid) {
    const norm = normalizeJid(jid);
    if (!norm) return false;
    if (this.ownerJids.has(norm)) return true;
    if (norm.endsWith('@s.whatsapp.net')) {
      const p = jidToPhone(norm);
      if (p && this.ownerPhones.has(p)) return true;
    }
    return false;
  }

  matchesBotSelfJid(jid) {
    const norm = normalizeJid(jid);
    if (!norm) return false;
    if (this.botJids.has(norm)) return true;
    if (norm.endsWith('@s.whatsapp.net')) {
      const p = jidToPhone(norm);
      if (p && this.botPhones.has(p)) return true;
    }
    return false;
  }

  recordHistory(remoteJid, { role, sender, text }) {
    if (!remoteJid || !text) return;
    const maxItems = this.config.assistant?.historyLimit ?? 10;
    const arr = this.chatHistory.get(remoteJid) || [];
    arr.push({
      role,
      sender: sender || (role === 'model' ? 'Bot' : 'User'),
      text: String(text).slice(0, 1200),
      ts: Date.now(),
    });
    if (arr.length > maxItems) {
      arr.splice(0, arr.length - maxItems);
    }
    this.chatHistory.set(remoteJid, arr);
  }

  isMentioningBot(info) {
    const mentioned = info.mentionedJids || [];
    for (const jid of mentioned) {
      const norm = normalizeJid(jid);
      if (this.botJids.has(norm)) return true;
      const phone = jidToPhone(norm);
      if (phone && this.botPhones.has(phone)) return true;
    }
    return false;
  }

  isReplyingToBot(info) {
    if (!info.quotedId) return false;
    if (this.isSentByBot(info.quotedId)) return true;
    // Karena nomor bot (5559) khusus untuk bot, kenali juga reply ke pesan bot sebelum restart
    if (info.quotedParticipant && this.matchesBotSelfJid(info.quotedParticipant)) {
      return true;
    }
    return false;
  }

  isMentioningSomeoneElseOnly(info) {
    const mentioned = info.mentionedJids || [];
    return mentioned.length > 0 && !this.isMentioningBot(info);
  }

  isOwnerMessage(info) {
    if (info.fromMe) return true;
    const candidates = [
      info.participant,
      info.participantAlt,
      info.remoteJid,
      info.remoteJidAlt,
    ];
    for (const c of candidates) {
      if (this.matchesOwnerJid(c)) {
        // Pelajari otomatis pasangan LID <-> JID jika pesan datang lewat LID
        if (info.participant && info.participantAlt) {
          this.ownerJids.add(normalizeJid(info.participant));
        }
        if (info.remoteJid && !info.remoteJid.endsWith('@g.us') && info.remoteJidAlt) {
          this.ownerJids.add(normalizeJid(info.remoteJid));
        }
        return true;
      }
    }
    return false;
  }

  isOwnerScope(scope) {
    return scope === 'owner_dm' || scope === 'owner_self_dm';
  }

  checkCooldown(remoteJid, senderJid) {
    const cooldownSec = this.config.assistant?.replyCooldownSeconds ?? 3;
    const key = `${remoteJid}:${senderJid}`;
    const last = this.cooldowns.get(key) || 0;
    if (Date.now() - last < cooldownSec * 1000) {
      return false;
    }
    this.cooldowns.set(key, Date.now());
    return true;
  }

  recordUsage(info, scope, { action, modelId = '', latencyMs = null, replyText = '' }) {
    if (!this.usageLogger || !info) return;
    const senderJid = info.participant || info.remoteJid || '';
    const phoneCandidates = [
      this.resolveSenderPhone(info.remoteJid, info),
      info.senderPn,
      info.participantAlt,
      info.remoteJidAlt,
      senderJid.endsWith('@s.whatsapp.net') ? senderJid : '',
      !info.remoteJid?.endsWith('@g.us') && info.remoteJid?.endsWith('@s.whatsapp.net')
        ? info.remoteJid
        : '',
    ]
      .map((x) => normalizeJid(x || ''))
      .filter((x) => x.endsWith('@s.whatsapp.net'));

    const phone = phoneCandidates.length > 0 ? jidToPhone(phoneCandidates[0]) : '';
    const chatName =
      this.resolveChatName(info.remoteJid) ||
      (scope === 'owner_dm'
        ? 'DM Owner'
        : scope === 'owner_self_dm'
          ? 'Self-Chat Bot'
          : info.remoteJid);

    this.usageLogger.log({
      timestampMs: info.timestampMs || Date.now(),
      chatName,
      remoteJid: info.remoteJid,
      scope,
      userName: info.pushName || (info.fromMe ? 'Bot/Self' : ''),
      phone,
      senderJid,
      action,
      modelId,
      latencyMs,
      inputText:
        info.text ||
        (info.hasDocument
          ? `[PDF] ${info.documentFileName}`
          : info.hasStickerAudio
            ? '[STIKER BERMUSIK]'
            : info.hasVideo
              ? '[VIDEO]'
              : info.hasAudio
                ? '[AUDIO/VN]'
                : info.hasSticker
                  ? '[STIKER]'
                  : info.hasImage
                    ? '[GAMBAR]'
                    : ''),
      replyText,
    });
  }

  async replyWithTyping(remoteJid, text, quotedRaw = null, mentions = []) {
    const dryRun = Boolean(this.config.assistant?.dryRun);
    if (dryRun) {
      logger.test(`[ASSISTANT DRY-RUN -> ${remoteJid}]\n${text}`);
      this.recordHistory(remoteJid, { role: 'model', sender: 'Bot', text });
      return null;
    }

    try {
      await this.sendPresence(remoteJid, 'composing');
    } catch {
      // abaikan error presence
    }
    try {
      await new Promise((r) => setTimeout(r, 450));
      const sent = await this.sendMessage(remoteJid, text, quotedRaw, mentions);
      this.recordHistory(remoteJid, { role: 'model', sender: 'Bot', text });
      return sent;
    } finally {
      try {
        await this.sendPresence(remoteJid, 'paused');
      } catch {
        // abaikan
      }
    }
  }

  buildReplyFooter(modelId = '') {
    const parts = [];
    const mentions = [];

    const sig = this.config.assistant?.signatureFooter;
    if (sig?.enabled) {
      const mentionJid = sig.mentionJid ? normalizeJid(sig.mentionJid) : '';
      if (mentionJid) {
        const phone = jidToPhone(mentionJid);
        const prefix = sig.prefix || '🤖 Bot by';
        parts.push(`_${prefix} @${phone}_`);
        mentions.push(mentionJid);
      } else if (sig.text) {
        parts.push(sig.text);
      }
    }

    if (this.config.assistant?.showModelFooter && modelId) {
      parts.push(`_⚡ ${modelId}_`);
    }

    return {
      footerText: parts.length > 0 ? `\n\n${parts.join('\n')}` : '',
      mentions,
    };
  }

  /**
   * Menentukan scope akses pesan:
   * - 'owner_dm'      : chat pribadi dari nomor utama owner (mis. 280 -> bot 5559):
   *                     akses PENUH (bimbingan + jadwal + reminder + chat natural bebas tanpa prefix!)
   * - 'owner_self_dm' : chat "Pesan ke diri sendiri" di nomor bot (5559):
   *                     akses PENUH yang sama, tapi wajib prefix '!' / PDF jadwal / reply bot agar catatan pribadi tidak terganggu
   * - 'public_group'  : grup whitelist (infoo / Agus siuu) -> ISOLASI PRIVASI (HANYA jadwal UMM + chat/reminder grup ini)
   * - null            : diabaikan (termasuk grup Bimbingan TA dosen & DM dari orang asing!)
   */
  resolveScope(info) {
    const jid = normalizeJid(info.remoteJid);
    const jidAlt = normalizeJid(info.remoteJidAlt || '');
    if (!jid) return null;

    // 1) Blokir keras grup bimbingan dosen
    if (this.blockedGroupJids.has(jid)) return null;

    // 2) Grup whitelist (infoo / Agus siuu)
    if (jid.endsWith('@g.us')) {
      return this.allowedGroupJids.has(jid) ? 'public_group' : null;
    }

    // 3) Chat pribadi (DM): hanya izinkan nomor-nomor owner (280 & 5559)
    const dmCandidates = [jid, jidAlt, normalizeJid(info.senderPn || ''), normalizeJid(info.senderLid || '')].filter(Boolean);
    const isSelfChat = dmCandidates.some((c) => this.matchesBotSelfJid(c));
    if (isSelfChat) {
      return 'owner_self_dm';
    }

    const isExternalOwnerDm = dmCandidates.some((c) => this.matchesOwnerJid(c));
    if (isExternalOwnerDm) {
      // Simpan otomatis LID DM owner agar konsisten pada pesan berikutnya
      if (jid) this.ownerJids.add(jid);
      if (info.senderLid) this.ownerJids.add(normalizeJid(info.senderLid));
      return 'owner_dm';
    }

    return null;
  }

  shouldRespond(info, scope) {
    // Anti-loop mutlak: jangan pernah merespons pesan yang dikirim oleh bot sendiri
    if (this.isSentByBot(info.id)) return false;

    const text = (info.text || '').trim();
    const isPdfDoc =
      Boolean(info.hasDocument) &&
      (String(info.documentMimeType || '').toLowerCase().includes('pdf') ||
        String(info.documentFileName || '').toLowerCase().endsWith('.pdf'));

    if (scope === 'owner_dm') {
      // Catat histori DM pribadi owner (khusus jid ini saja)
      if (text && !info.isReaction) {
        this.recordHistory(info.remoteJid, {
          role: 'user',
          sender: info.pushName || 'Agus',
          text,
        });
      }

      // Jika nomor bot (5559) mengetik manual di room DM dengan 280 (fromMe: true),
      // hanya respons jika pakai prefix '!'/'/' atau kirim PDF jadwal agar tidak mengganggu balasan manual.
      if (info.fromMe) {
        if (startsWithAnyCommand(text, OWNER_COMMANDS)) return true;
        if (isPdfDoc && this.looksLikeScheduleUpload(info)) return true;
        return false;
      }

      // Pesan masuk dari nomor utama Anda (280) ke bot (5559):
      // Boleh perintah '!'/'/', PDF jadwal, gambar, stiker, video, audio/VN, reply, ATAU chat bebas natural langsung!
      const hasOwnerMediaOrText =
        text.length > 0 || info.hasImage || info.hasSticker || info.hasVideo || info.hasAudio;
      if (startsWithAnyCommand(text, OWNER_COMMANDS)) return true;
      if (isPdfDoc && this.looksLikeScheduleUpload(info)) return true;
      if (this.config.assistant?.allowNaturalChatInOwnerDm !== false && hasOwnerMediaOrText) {
        return true;
      }
      if (this.isReplyingToBot(info) && hasOwnerMediaOrText) return true;
      return false;
    }

    if (scope === 'owner_self_dm') {
      // Di chat "Pesan ke diri sendiri" milik nomor bot (5559) yang sering dipakai catatan pribadi,
      // bot HANYA merespons jika pakai prefix '!'/'/', PDF jadwal, atau reply pesan bot.
      const hasSelfReplyContent =
        text.length > 0 || info.hasImage || info.hasSticker || info.hasVideo || info.hasAudio;
      if (startsWithAnyCommand(text, OWNER_COMMANDS)) return true;
      if (isPdfDoc && this.looksLikeScheduleUpload(info)) return true;
      if (this.isReplyingToBot(info) && hasSelfReplyContent) return true;
      return false;
    }

    if (scope === 'public_group') {
      // Catat semua chat grup ke short-term memory grup ini saja (supaya paham konteks percakapan saat nanti di-tag)
      if (text && !info.isReaction) {
        const senderName = info.pushName || (info.fromMe ? 'Bot' : jidToPhone(info.participant));
        this.recordHistory(info.remoteJid, {
          role: 'user',
          sender: senderName,
          text,
        });
        // Simpan pesan baru di grup infoo ke arsip memori jangka panjang
        if (this.groupMemory && this.infoGroupJid && normalizeJid(info.remoteJid) === this.infoGroupJid) {
          this.groupMemory.appendLiveMessage({
            sender: senderName,
            text,
            timestampMs: info.timestampMs || Date.now(),
          });
        }
      }

      // PDF jadwal dari owner (280 maupun 5559) di grup whitelist dengan caption !update-uas / !update-uts
      if (
        isPdfDoc &&
        this.isOwnerMessage(info) &&
        startsWithAnyCommand(text, ['update-uas', 'update-uts'])
      ) {
        return true;
      }

      const allowMentionsInGroups = this.config.assistant?.respondToMentionsInGroups !== false;
      const allowRepliesInGroups = this.config.assistant?.respondToRepliesInGroups !== false;

      if (info.fromMe) {
        // Nomor bot mengetik sendiri di grup -> wajib pakai prefix (atau reply jika diizinkan)
        return (
          startsWithAnyCommand(text, GROUP_COMMANDS) ||
          (allowRepliesInGroups &&
            this.isReplyingToBot(info) &&
            !this.isMentioningSomeoneElseOnly(info) &&
            text.length > 0)
        );
      }

      // Teman lain (atau nomor utama 280) di grup whitelist:
      // 1) @tag bot -> jawab (hanya jika respondToMentionsInGroups aktif)
      // 2) Reply pesan bot -> jawab (hanya jika respondToRepliesInGroups aktif & tidak men-@tag orang lain)
      // 3) Perintah eksplisit (!help, /help, !cari, !bot, dll.) -> jawab
      // Chat biasa lainnya -> DIAM!
      const hasContent =
        text.length > 0 || info.hasImage || info.hasSticker || info.hasVideo || info.hasAudio;
      if (allowMentionsInGroups && this.isMentioningBot(info)) return true;
      if (
        allowRepliesInGroups &&
        this.isReplyingToBot(info) &&
        !this.isMentioningSomeoneElseOnly(info) &&
        hasContent
      ) {
        return true;
      }
      if (startsWithAnyCommand(text, GROUP_COMMANDS)) return true;
      return false;
    }

    return false;
  }

  looksLikeScheduleUpload(info) {
    const caption = (info.text || '').toLowerCase();
    const fname = (info.documentFileName || '').toLowerCase();
    if (startsWithAnyCommand(caption, ['update-uas', 'update-uts'])) return true;
    return /jadwal/.test(fname) && /(uts|uas)/.test(fname);
  }

  async handleMessage(info) {
    if (!this.config.assistant?.enabled) return false;
    if (!info || info.isReaction || info.isRevoke) return false;

    // 0) Izinkan owner (280/5559) menjalankan !aktifkan-grup / !matikan-grup di grup mana pun (KECUALI grup bimbingan!)
    const rawCmdCheck = extractCommand((info.text || '').trim(), ['aktifkan-grup', 'matikan-grup']);
    if (
      rawCmdCheck &&
      info.remoteJid.endsWith('@g.us') &&
      !this.blockedGroupJids.has(normalizeJid(info.remoteJid)) &&
      this.isOwnerMessage(info) &&
      !this.isSentByBot(info.id)
    ) {
      const targetJid = normalizeJid(info.remoteJid);
      if (rawCmdCheck.cmd === 'aktifkan-grup') {
        this.allowedGroupJids.add(targetJid);
        this.onDynamicGroupChange('add', targetJid);
        const msg = '✅ Grup ini sudah diaktifkan! Bot Asisten *Agus Siuuuu* 🐐⚽ siap diajak ngobrol di sini — ketik `!help` untuk melihat semua fitur.';
        await this.replyWithTyping(targetJid, msg, info.raw);
        this.recordUsage(info, 'owner_group_admin', { action: 'CMD:!aktifkan-grup', replyText: msg });
      } else {
        this.allowedGroupJids.delete(targetJid);
        this.onDynamicGroupChange('remove', targetJid);
        const msg = '🔇 Bot dinonaktifkan di grup ini.';
        await this.replyWithTyping(targetJid, msg, info.raw);
        this.recordUsage(info, 'owner_group_admin', { action: 'CMD:!matikan-grup', replyText: msg });
      }
      return true;
    }

    const scope = this.resolveScope(info);
    if (!scope) {
      // Cara 3: Izinkan teman mengirim "!titip <Nama>" atau "!batal" via DM ke 280 -> WAJIB tunggu ACC owner!
      // Semua DM non-owner selain itu TETAP 100% diabaikan.
      if (
        this.titipStore &&
        !info.remoteJid.endsWith('@g.us') &&
        !info.fromMe &&
        !this.isSentByBot(info.id) &&
        info.text
      ) {
        const titipCmd = extractCommand(info.text.trim(), ['titip', 'batal']);
        if (titipCmd) {
          return this.handleExternalTitipCommand(info, titipCmd);
        }
      }

      if (!info.remoteJid.endsWith('@g.us') && !this.isSentByBot(info.id) && (info.text || info.hasDocument)) {
        logger.skip('DM non-owner diabaikan', {
          remoteJid: info.remoteJid,
          senderPn: info.senderPn || null,
          pushName: info.pushName || '',
          preview: (info.text || info.documentFileName || '').slice(0, 60),
        });
      }
      return false;
    }
    if (!this.shouldRespond(info, scope)) return false;

    logger.info(`AI Agent memproses pesan [${scope}]`, {
      remoteJid: info.remoteJid,
      sender: info.pushName || info.senderPn || info.participant,
      preview: (info.text || info.documentFileName || '').slice(0, 80),
    });

    // Rate-limit agar akun WA aman dari spam
    if (!this.checkCooldown(info.remoteJid, info.participant || info.remoteJid)) {
      logger.skip('AI Agent cooldown aktif, melewati pesan cepat.', {
        remoteJid: info.remoteJid,
        sender: info.pushName || info.participant,
      });
      return true;
    }

    const text = (info.text || '').trim();
    const isPdfDoc =
      Boolean(info.hasDocument) &&
      (String(info.documentMimeType || '').toLowerCase().includes('pdf') ||
        String(info.documentFileName || '').toLowerCase().endsWith('.pdf'));

    try {
      // 1) Handle upload dokumen PDF jadwal UTS/UAS
      if (isPdfDoc && this.isOwnerMessage(info) && this.looksLikeScheduleUpload(info)) {
        await this.handlePdfScheduleUpload(info);
        return true;
      }

      // 2) Handle perintah deterministik (termasuk jika diawali @mention bot, tanpa boros token AI)
      const cleanCommandText = stripOwnMention(text, Array.from(this.botPhones));
      const handledCommand = await this.handleDeterministicCommands(info, scope, cleanCommandText);
      if (handledCommand) return true;

      // 3) AI Agent Reply (Multi-Model Gemini/Gemma dengan konteks terisolasi)
      await this.handleAiQuestion(info, scope, cleanCommandText);
      return true;
    } catch (err) {
      logger.error('Error di WaAgent.handleMessage', { err: err.message });
      await this.replyWithTyping(
        info.remoteJid,
        `Maaf, terjadi kendala sementara saat memproses permintaan: ${err.message}`,
        info.raw
      );
      return true;
    }
  }

  async handlePdfScheduleUpload(info) {
    const fileName = info.documentFileName || 'jadwal-umm.pdf';
    const typeHint = detectScheduleType(`${info.text} ${fileName}`, 'UAS');

    await this.replyWithTyping(
      info.remoteJid,
      `⏳ Menerima dokumen *${fileName}*. Sedang menganalisis seluruh MK, ruangan, & warna kuning MK Semester 7 menggunakan Gemini Multimodal...`,
      info.raw
    );

    const buffer = await this.downloadMedia(info.raw);
    const result = await this.scheduleManager.ingestPdfBuffer({
      buffer,
      fileName,
      typeHint,
      sourceLabel: 'wa-upload',
      forceReparse: /\bforce\b/i.test(info.text || ''),
    });

    if (result.duplicate) {
      await this.replyWithTyping(
        info.remoteJid,
        `ℹ️ File *${fileName}* isinya identik (SHA-256 sama) dengan jadwal *${result.schedule.type} v${result.schedule.version}* yang sudah tersimpan — tidak ada perubahan baru.\n_(Tambahkan kata \`force\` jika tetap ingin mem-parse ulang.)_`,
        info.raw
      );
      return;
    }

    const smt7Count = result.schedule.entries.filter((e) => e.isSemester7).length;
    const statusMsg =
      `✅ *${result.schedule.title} (v${result.schedule.version})* berhasil diproses!\n` +
      `• Model: \`${result.schedule.modelUsed}\`\n` +
      `• Total MK tersimpan: *${result.schedule.entries.length} MK* (Semester 7 kuning: *${smt7Count} MK*)\n` +
      (this.infoGroupJid
        ? `• Rangkuman MK Semester 7 + file PDF sudah dikirim ke grup *infoo*.`
        : `• Catatan: JID grup *infoo* belum terhubung — cek \`config.json\`.`);

    await this.replyWithTyping(info.remoteJid, statusMsg, info.raw);
    this.recordUsage(info, this.resolveScope(info) || 'owner', {
      action: `PDF_UPLOAD:${result.schedule.type}_v${result.schedule.version}`,
      modelId: result.schedule.modelUsed,
      latencyMs: result.schedule.parseLatencyMs,
      replyText: statusMsg,
    });
  }

  buildHelpMenu(scope) {
    const lines = [
      '🐐 *Selamat datang di Bot Asisten Agus Siuuuu* ⚽',
      '',
      'Bot pribadi buatan Agus untuk bantu cek jadwal & ruangan UTS/UAS, cari arsip obrolan grup, rangkum chat, pengingat otomatis, hingga tanya-jawab AI.',
      '_(Semua perintah bisa memakai awalan `!` atau `/`)_',
      '',
      '📋 *Perintah yang tersedia:*',
      '',
      '*Jadwal UTS & UAS UMM*',
      '`!uas` — Rangkuman MK Semester 7 (kuning) UAS terbaru',
      '`!uts` — Rangkuman MK Semester 7 (kuning) UTS terbaru',
      '`!cari` Pembelajaran Mesin A — Cek ruangan, hari & jam MK apa pun',
      '`!hari` Kamis — Lihat semua jadwal ujian di hari tertentu',
      '`!pdf` uas / uts — Kirim ulang file PDF jadwal resmi terbaru',
      '`!smt7` — Daftar cepat semua MK Semester 7 (warna kuning)',
      '',
      '*Info Kuliah & Arsip Grup*',
      '`!arsip` modul 3 — Cari obrolan / dokumen di arsip grup infoo',
      '`!tu` — Jam buka TU & Ruang Dosen Informatika UMM',
      '`!link` — Kumpulan link penting (InfoKHS, Sheet Matkul, Web Jadwal)',
      '`!ultah` — Daftar ulang tahun anak-anak grup infoo',
      '',
      '*Pengingat (Reminder)*',
      '`!ingatkan` besok jam 08.00 bawa KTM — Buat pengingat otomatis',
      '`!reminder` — Lihat daftar pengingat aktif di chat ini',
      '`!reminder hapus` 1 — Batalkan pengingat berdasarkan nomor',
      '',
      '*AI Agent & Sistem*',
      ...(this.config.assistant?.respondToMentionsInGroups !== false
        ? ['`@tag bot` <pertanyaan> — Tanya bebas ke AI (bisa juga reply pesan bot)']
        : []),
      '`!bot` <pertanyaan> — Tanya AI lewat prefix',
      '`!rangkum` 15 — Minta AI merangkum obrolan terakhir di grup ini',
      '`!model` — Cek status & cooldown semua model AI fallback',
      '`!help` — Tampilkan daftar fitur lengkap ini',
    ];

    if (this.isOwnerScope(scope)) {
      lines.push('');
      lines.push('*Khusus Owner (Pribadi)*');
      lines.push('`!status` — Cek bot masih hidup, lama aktif (uptime), & jalur aktif');
      lines.push('`!bimbingan` — Cek status sesi bimbingan Bu Nurhay terakhir');
      lines.push('`!tim` — Lihat tim inti + daftar titipan & permintaan menunggu ACC');
      lines.push('`!titip` Ilham — Langsung tambahkan nama titipan (1x pakai, auto-reset habis bimbingan)');
      lines.push('`!acc` / `!tolak` [nama/nomor/all] — Setujui atau tolak permintaan `!titip` dari teman');
      lines.push('`!batal` Ilham / all — Hapus nama dari daftar titipan');
      lines.push('`!log` 5 — Lihat jejak pemakai bot terakhir (juga tersimpan di `logs/log.txt`)');
      lines.push('`!aktifkan-grup` / `!matikan-grup` — Aktifkan atau nonaktifkan bot di grup tempat perintah dikirim');
      lines.push('`!update-uas` / `!update-uts` — Kirim bersama PDF jadwal untuk parse & siarkan ke grup infoo');
      lines.push('`!watch-url` <link> — Pantau link PDF publik non-Cloudflare (mis. Google Drive)');
      if (scope === 'owner_dm') {
        lines.push('_(Di DM ini Anda juga bisa langsung tanya bebas tanpa prefix `!bot`.)_');
      }
    }

    return lines.join('\n');
  }

  async handleExternalTitipCommand(info, { cmd, arg }) {
    const senderLabel = info.pushName || jidToPhone(info.senderPn || info.remoteJid) || 'Teman';
    const senderPhone = jidToPhone(info.senderPn || info.remoteJidAlt || '');

    if (cmd === 'batal') {
      if (!this.titipStore.hasEntryForRequester(info)) {
        // Orang random yang tidak punya titipan mengetik !batal -> tetap diam 100%!
        return false;
      }
      const res = this.titipStore.cancelByRequester(info, arg);
      if (!res.ok) return false;

      const replyText = `✅ Titipan bimbingan atas nama *${res.entry.display}* sudah dibatalkan.`;
      await this.replyWithTyping(info.remoteJid, replyText, info.raw);
      this.recordUsage(info, 'titip_dm', { action: 'TITIP_CANCEL_SELF', replyText });
      void this.onNotifyOwner(
        `ℹ️ *Titipan Dibatalkan Pengirim:*\n• Nama: *${res.entry.display}*\n• Oleh: ${senderLabel}${senderPhone ? ` (+${senderPhone})` : ''}`
      ).catch(() => {});
      return true;
    }

    // cmd === 'titip'
    const res = this.titipStore.requestTitip({
      rawName: arg,
      requesterJid: info.remoteJid,
      requesterPn: info.senderPn || info.remoteJidAlt || '',
      requesterName: senderLabel,
      coreTeam: this.config.team || [],
    });

    if (!res.ok) {
      // Jika kena rate-limit anti-spam -> DIAM total supaya spammer tidak dipancing!
      if (res.rateLimited) {
        logger.skip('Permintaan !titip terkena rate-limit anti-spam', { sender: senderLabel });
        return true;
      }
      await this.replyWithTyping(info.remoteJid, `⚠️ ${res.error}`, info.raw);
      return true;
    }

    const replyText =
      `⏳ Permintaan titip bimbingan atas nama *${res.entry.display}* sudah diteruskan ke Agus. Tunggu konfirmasi ACC ya!\n` +
      `_(Ketik \`!batal\` di chat ini kapan saja jika tidak jadi ikut.)_`;
    await this.replyWithTyping(info.remoteJid, replyText, info.raw);
    this.recordUsage(info, 'titip_dm', { action: `TITIP_REQ:${res.entry.display}`, replyText });

    void this.onNotifyOwner(
      `🙋 *Permintaan Titip Bimbingan Masuk!*\n` +
        `• Nama di list: *${res.entry.display}*\n` +
        `• Dari: ${senderLabel}${senderPhone ? ` (+${senderPhone})` : ''}\n` +
        `• Sifat: 1x pakai (otomatis reset setelah bimbingan terkirim)\n\n` +
        `Balas di chat ini:\n` +
        `• \`!acc\` (atau \`!acc ${res.entry.display}\`) — Setujui\n` +
        `• \`!tolak\` (atau \`!tolak ${res.entry.display}\`) — Tolak`
    ).catch(() => {});

    return true;
  }

  formatActiveTeamOrder() {
    const merged = this.titipStore
      ? this.titipStore.getMergedTeam(this.config.team || [])
      : this.config.team || [];
    return merged
      .map((m, i) => `${i + 1}. ${m.display}${m.isTitip ? ' _(titipan 1x)_' : ''}`)
      .join('\n');
  }

  async handleDeterministicCommands(info, scope, text) {
    const parsedCmd = extractCommand(text, OWNER_COMMANDS);
    const low = text.toLowerCase().trim();

    // Jika orang nge-@tag bot kosong atau sekadar nyapa/tanya fitur di grup (TANPA media & TANPA me-reply pesan lain) -> langsung arahkan ke !help!
    const hasMediaOrQuotedContext = Boolean(
      info.hasImage ||
        info.hasQuotedImage ||
        info.hasSticker ||
        info.hasQuotedSticker ||
        info.hasVideo ||
        info.hasQuotedVideo ||
        info.hasAudio ||
        info.hasQuotedAudio ||
        info.quotedText
    );
    if (
      !parsedCmd &&
      !hasMediaOrQuotedContext &&
      scope === 'public_group' &&
      this.isMentioningBot(info) &&
      isSimpleGreetingOrMenuTrigger(text)
    ) {
      const sender = info.pushName || 'rek';
      const greetMsg = `Halo *${sender}*! 🐐 Bot Asisten *Agus Siuuuu* ⚽ siap bantu cek jadwal UTS/UAS, ruangan MK, arsip grup, pengingat, sampai tanya-jawab AI.\n\nKetik *!help* (atau */help*) untuk melihat semua daftar fitur yang tersedia, atau langsung *@tag* beserta pertanyaanmu!`;
      await this.replyWithTyping(info.remoteJid, greetMsg, info.raw);
      this.recordUsage(info, scope, { action: 'TAG_GREETING_HELP', replyText: greetMsg });
      return true;
    }

    if (!parsedCmd) return false;
    const { cmd, arg } = parsedCmd;

    const sendCmdReply = async (replyText) => {
      await this.replyWithTyping(info.remoteJid, replyText, info.raw);
      this.recordUsage(info, scope, { action: `CMD:!${cmd}`, replyText });
    };

    // !log [N] -> KHUSUS OWNER: lihat jejak pemakai bot terakhir dari logs/log.txt
    if (cmd === 'log') {
      if (!this.isOwnerScope(scope)) {
        await this.replyWithTyping(
          info.remoteJid,
          '🔒 Log pemakaian bot bersifat pribadi (khusus owner).',
          info.raw
        );
        return true;
      }
      const limit = Math.min(15, Math.max(1, Number(arg) || 5));
      const entries = this.usageLogger ? this.usageLogger.readRecent(limit) : [];
      if (entries.length === 0) {
        await this.replyWithTyping(info.remoteJid, 'Belum ada catatan pemakaian di `logs/log.txt`.', info.raw);
        return true;
      }
      await this.replyWithTyping(
        info.remoteJid,
        `📜 *${entries.length} Jejak Pemakai Bot Terakhir* (\`logs/log.txt\`):\n\n${entries.join('\n\n')}`,
        info.raw
      );
      return true;
    }

    // !help / !menu / !bot help
    if (cmd === 'help' || cmd === 'menu' || (cmd === 'bot' && /^(help|menu)$/i.test(arg))) {
      await sendCmdReply(this.buildHelpMenu(scope));
      return true;
    }

    // !uas / !uts / !smt7 / !jadwal (tanpa argumen pertanyaan tambahan)
    if (['uas', 'uts', 'smt7', 'jadwal'].includes(cmd) && !arg) {
      const reqType = cmd === 'uts' ? 'UTS' : cmd === 'uas' ? 'UAS' : null;
      const sc = this.scheduleManager.getSchedule(reqType);
      if (!sc) {
        const msg = this.isOwnerScope(scope)
          ? `Belum ada file PDF jadwal ${reqType || 'UTS/UAS'} tersimpan.\nKirim file PDF-nya ke chat ini dengan caption \`!update-${(reqType || 'uas').toLowerCase()}\` atau simpan ke folder \`data/schedules/inbox/\`.`
          : `Belum ada data jadwal ${reqType || 'UTS/UAS'} terbaru yang masuk ke bot.\nKetik \`!help\` untuk melihat fitur lainnya.`;
        await sendCmdReply(msg);
        return true;
      }
      await sendCmdReply(formatSemester7Summary(sc, null));
      return true;
    }

    // !cari <nama MK> [kelas] -> pencarian cepat 0 token AI
    if (cmd === 'cari') {
      if (!arg) {
        await sendCmdReply(
          'Format: `!cari <nama MK> [kelas]`\nContoh:\n• `!cari Pembelajaran Mesin A`\n• `!cari etprof E`\n• `!cari pkpl B1`'
        );
        return true;
      }
      const res = this.scheduleManager.searchCourses(arg);
      if (!res.schedule) {
        await sendCmdReply(
          'Belum ada file PDF jadwal UTS/UAS di database bot. Owner bisa kirim PDF-nya dengan `!update-uas` / `!update-uts`.'
        );
        return true;
      }
      if (res.matches.length === 0) {
        await sendCmdReply(
          `Tidak ditemukan MK yang cocok dengan *"${arg}"* pada ${res.schedule.title} (v${res.schedule.version}).\nCoba cek nama MK lengkapnya atau ketik \`!pdf\` untuk melihat file aslinya.`
        );
        return true;
      }
      const lines = [
        `🔎 *Hasil Pencarian Jadwal (${res.schedule.type} v${res.schedule.version}${res.requestedClass ? ` · Kelas ${res.requestedClass}` : ''})*`,
      ];
      for (const m of res.matches.slice(0, 5)) {
        const e = m.entry;
        const badge = e.isSemester7 ? '🟡 Smt 7' : `⚪ ${e.color || 'Umum'}`;
        lines.push('');
        lines.push(`📚 *${e.course}* (${badge})`);
        lines.push(`📅 ${e.day || '-'}, ${e.date || '-'} · ⏰ ${e.time || '-'}${e.session ? ` (Sesi ${e.session})` : ''}`);
        const roomsToShow = m.matchingRooms.length > 0 ? m.matchingRooms : e.rooms;
        if (roomsToShow.length > 0) {
          lines.push(`🏫 ${roomsToShow.map((r) => `*${r.room}* [${r.classes}]`).join(' | ')}`);
        } else {
          lines.push('🏫 _(Ruangan belum tercantum — cek PDF)_');
        }
        if (res.requestedClass && m.matchingRooms.length === 0 && e.rooms.length > 0) {
          lines.push(`⚠️ Kelas *${res.requestedClass}* tidak tercatat khusus di baris ini; semua ruang MK ditampilkan di atas.`);
        }
      }
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // !hari <senin/selasa/rabu/kamis/jumat>
    if (cmd === 'hari') {
      const sc = this.scheduleManager.getSchedule();
      if (!sc) {
        await sendCmdReply('Belum ada data jadwal UTS/UAS yang tersimpan di bot.');
        return true;
      }
      if (!arg) {
        await sendCmdReply('Format: `!hari <senin|selasa|rabu|kamis|jumat>`\nContoh: `!hari kamis`');
        return true;
      }
      const needle = arg.toLowerCase().replace("'", '');
      const dayEntries = (sc.entries || []).filter((e) =>
        String(e.day || '').toLowerCase().replace("'", '').includes(needle)
      );
      if (dayEntries.length === 0) {
        await sendCmdReply(
          `Tidak ditemukan jadwal ujian untuk hari *"${arg}"* pada ${sc.title} (v${sc.version}).`
        );
        return true;
      }
      const smt7Only = dayEntries.filter((e) => e.isSemester7);
      const others = dayEntries.filter((e) => !e.isSemester7);
      const lines = [
        `📅 *Jadwal ${sc.type} Hari ${dayEntries[0].day} (${dayEntries[0].date || '-'}) — v${sc.version}*`,
      ];
      if (smt7Only.length > 0) {
        lines.push('');
        lines.push(`🟡 *MK Semester 7 (${smt7Only.length} MK):*`);
        for (const e of smt7Only) {
          lines.push(`• *${e.course}* — ⏰ ${e.time} (Sesi ${e.session})`);
          if (e.rooms.length > 0) {
            lines.push(`  🏫 ${e.rooms.map((r) => `${r.classes} → ${r.room}`).join(' | ')}`);
          }
        }
      }
      if (others.length > 0) {
        lines.push('');
        lines.push(`📚 *MK Lainnya (${others.length} MK):*`);
        for (const e of others.slice(0, 15)) {
          lines.push(`• ${e.course} — ⏰ ${e.time} (Sesi ${e.session})`);
        }
        if (others.length > 15) {
          lines.push(`_...dan ${others.length - 15} MK lainnya. Gunakan \`!cari <nama MK> <kelas>\` untuk detail ruangan._`);
        }
      }
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // !pdf [uas|uts] -> kirim ulang file PDF jadwal tersimpan
    if (cmd === 'pdf') {
      const reqType = /uts/i.test(arg) ? 'UTS' : /uas/i.test(arg) ? 'UAS' : null;
      const sc = this.scheduleManager.getSchedule(reqType);
      if (!sc || !sc.filePath || !fs.existsSync(sc.filePath)) {
        await sendCmdReply(`File PDF jadwal ${reqType || 'UTS/UAS'} belum tersedia di penyimpanan bot.`);
        return true;
      }
      if (this.config.assistant?.dryRun) {
        await sendCmdReply(`[DRY-RUN PDF] ${sc.fileName} (${sc.title} v${sc.version})`);
        return true;
      }
      const buf = fs.readFileSync(sc.filePath);
      await this.sendDocument(info.remoteJid, {
        buffer: buf,
        fileName: sc.fileName || `Jadwal-${sc.type}-v${sc.version}.pdf`,
        mimetype: 'application/pdf',
        caption: `📎 *${sc.title} (v${sc.version})*\nUpdate: ${formatWibDateTime(Date.parse(sc.updatedAt) || Date.now())}`,
      });
      this.recordUsage(info, scope, {
        action: 'CMD:!pdf',
        replyText: `[Sent PDF] ${sc.fileName} (v${sc.version})`,
      });
      return true;
    }

    // !tu -> Info jam buka TU Informatika UMM
    if (cmd === 'tu') {
      await sendCmdReply(
        [
          '🏢 *Info TU & Ruang Dosen Informatika UMM*',
          '• Ruangan biasanya dibuka petugas kebersihan sekitar *06.45 WIB*',
          '• Staf TU mulai hadir jam *07.00 WIB*',
          '• Senin – Jumat: buka sampai sore',
          '• Sabtu: setengah hari',
        ].join('\n')
      );
      return true;
    }

    // !link -> Kumpulan link penting kuliah
    if (cmd === 'link') {
      const profileLinks = (this.groupMemory?.profile?.campusFacts || []).filter((f) =>
        /https?:\/\//i.test(f)
      );
      const lines = ['🔗 *Link Penting Informatika UMM:*'];
      if (profileLinks.length > 0) {
        for (const item of profileLinks) {
          lines.push(`• ${item}`);
        }
      } else {
        lines.push('• Portal Absen & InfoKHS: https://infokhs.umm.ac.id/');
        lines.push('• Jadwal Kuliah / UTS / UAS: https://informatika.umm.ac.id/jadwal-kuliah/');
      }
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // !ultah -> Daftar ulang tahun anggota grup infoo
    if (cmd === 'ultah') {
      const bdays = this.groupMemory?.profile?.birthdays || [];
      if (bdays.length === 0) {
        await sendCmdReply('Belum ada data ulang tahun yang tercatat di memori grup.');
        return true;
      }
      const lines = ['🎂 *Daftar Ulang Tahun Anak-Anak Grup `infoo`:*'];
      for (const b of bdays) {
        lines.push(`• *${b.name}* — ${b.date}`);
      }
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // !arsip <kata kunci> -> cari langsung di arsip chat grup infoo (0 token AI)
    if (cmd === 'arsip') {
      if (!arg) {
        await sendCmdReply(
          'Format: `!arsip <kata kunci>`\nContoh:\n• `!arsip modul 3`\n• `!arsip pak ilyas`\n• `!arsip TU`'
        );
        return true;
      }
      if (!this.groupMemory) {
        await sendCmdReply('Memori arsip grup belum aktif.');
        return true;
      }
      const hits = this.groupMemory.searchArchive(arg, { limit: 6 });
      if (hits.length === 0) {
        await sendCmdReply(`Tidak ditemukan obrolan yang cocok dengan *"${arg}"* di arsip grup.`);
        return true;
      }
      const lines = [`🗂️ *Arsip Obrolan Grup untuk "${arg}" (${hits.length} hasil):*`];
      for (const h of hits) {
        lines.push(`• [${h.date} ${h.time}] *${h.sender}*: ${h.text.replace(/\n+/g, ' / ').slice(0, 180)}`);
      }
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // !rangkum [N] -> minta AI merangkum N obrolan terakhir di chat ini
    if (cmd === 'rangkum') {
      const count = Math.min(25, Math.max(5, Number(arg) || 15));
      const history = (this.chatHistory.get(info.remoteJid) || [])
        .filter((h) => !startsWithAnyCommand(h.text, ['rangkum']))
        .slice(-count);
      if (history.length < 2) {
        await sendCmdReply('Belum cukup obrolan terbaru di chat ini untuk dirangkum.');
        return true;
      }
      const transcript = history
        .map((h) => `${h.sender}: ${h.text}`)
        .join('\n');
      const aiRes = await this.geminiRouter.generate({
        task: 'chat',
        systemInstruction:
          'Kamu asisten grup mahasiswa Informatika UMM. Rangkum percakapan berikut menjadi poin-poin singkat, jelas, dan santai untuk WhatsApp (maksimal 6 poin, sorot info tugas/kelas/jam/keputusan penting jika ada).',
        prompt: `Rangkum ${history.length} pesan terakhir berikut:\n\n${transcript}`,
        temperature: 0.3,
        maxOutputTokens: 1024,
      });
      const { footerText, mentions } = this.buildReplyFooter(aiRes.modelId);
      const outMsg = `📝 *Rangkuman ${history.length} Chat Terakhir:*\n\n${aiRes.text}${footerText}`;
      await this.replyWithTyping(info.remoteJid, outMsg, info.raw, mentions);
      this.recordUsage(info, scope, {
        action: 'CMD:!rangkum',
        modelId: aiRes.modelId,
        latencyMs: aiRes.latencyMs,
        replyText: aiRes.text,
      });
      return true;
    }

    // !model -> tampilkan status semua model fallback
    if (cmd === 'model' || cmd === 'models') {
      const statuses = this.geminiRouter.getStatusSummary();
      const lines = ['🧠 *Status Multi-Model AI Fallback:*'];
      for (const st of statuses) {
        const icon = st.available ? '🟢' : '🟡';
        const cdStr = st.available
          ? 'READY'
          : `COOLDOWN ${st.cooldownRemainingSec}s (${st.cooldownReason})`;
        const statStr = st.ok || st.fail ? ` | ok:${st.ok} fail:${st.fail}` : '';
        lines.push(`${icon} \`${st.modelId}\` — ${cdStr}${statStr}`);
      }
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // !bimbingan -> STRICT OWNER ONLY (DM 280 / Self-Chat)!
    if (cmd === 'bimbingan') {
      if (!this.isOwnerScope(scope)) {
        await sendCmdReply('🔒 Info bimbingan bersifat pribadi dan tidak dapat diakses dari grup ini.');
        return true;
      }
      const formatSessionBlock = (title, active) => {
        if (!active) return `${title}\n• _(Belum ada sesi aktif)_`;
        return [
          title,
          `• Status: *${active.status}*`,
          `• Seksi target: ${active.targetSection || '-'}`,
          `• Anggota ditambahkan: ${(active.addedMembers || []).join(', ') || '-'}`,
          (active.optOutMembers || []).length > 0
            ? `• Opt-out / batal: ${active.optOutMembers.join(', ')}`
            : null,
          `• Dibuka: ${formatWibDateTime(active.openedAt)}`,
          active.submittedAt ? `• Terkirim: ${formatWibDateTime(active.submittedAt)}` : null,
        ]
          .filter(Boolean)
          .join('\n');
      };

      const activeProd = this.sessionStore?.getActiveSession();
      const activeTest = this.testSessionStore?.getActiveSession();
      if (!activeProd && !activeTest) {
        await sendCmdReply('Belum ada catatan sesi bimbingan aktif di state bot saat ini.');
        return true;
      }
      const blocks = [];
      if (this.testSessionStore) {
        blocks.push(formatSessionBlock('📋 *Status Bimbingan [PROD — Bu Nurhay]*', activeProd));
        blocks.push(formatSessionBlock('🧪 *Status Sandbox [TEST — bot wa]*', activeTest));
      } else {
        blocks.push(formatSessionBlock('📋 *Status Sesi Bimbingan Terakhir (Pribadi)*', activeProd));
      }
      await sendCmdReply(blocks.join('\n\n'));
      return true;
    }

    // !status -> STRICT OWNER ONLY: cek cepat dari HP apakah laptop & bot masih hidup!
    if (cmd === 'status') {
      if (!this.isOwnerScope(scope)) {
        await sendCmdReply('🔒 Status server bot hanya untuk owner.');
        return true;
      }
      const st = this.getBotStatus() || {};
      const upSec = Math.max(0, Math.floor((Date.now() - (st.startedAtMs || Date.now())) / 1000));
      const h = Math.floor(upSec / 3600);
      const m = Math.floor((upSec % 3600) / 60);
      const s = upSec % 60;
      const uptimeStr = h > 0 ? `${h} jam ${m} menit` : m > 0 ? `${m} menit ${s} detik` : `${s} detik`;
      const pipeLines = (st.pipelines || []).map(
        (p) => `• ${p.mode === 'TEST' ? '🧪 [TEST]' : '[PROD]'} ${p.subject} (${p.locked ? 'terkunci' : 'belum terkunci'})`
      );
      const msg = [
        '🟢 *Bot WA Aktif & Siap Siaga!*',
        `• Waktu server: ${formatWibDateTime(Date.now())}`,
        `• Uptime: *${uptimeStr}* (PID ${st.pid || process.pid})`,
        `• Mode: *${st.dryRun ? 'DRY-RUN' : 'FULL AUTO LIVE'}*`,
        ...(pipeLines.length > 0 ? ['', '*Jalur Bimbingan:*', ...pipeLines] : []),
        '',
        '*Tim Auto-List Aktif:*',
        this.formatActiveTeamOrder(),
      ].join('\n');
      await sendCmdReply(msg);
      return true;
    }

    // !tim -> STRICT OWNER ONLY: tampilkan Tim Inti + Titipan Disetujui + Menunggu ACC
    if (cmd === 'tim') {
      if (!this.isOwnerScope(scope)) {
        await sendCmdReply('🔒 Daftar tim bimbingan bersifat pribadi (khusus owner).');
        return true;
      }
      const coreNames = (this.config.team || []).map((m) => m.display);
      const approved = this.titipStore ? this.titipStore.getApproved() : [];
      const pending = this.titipStore ? this.titipStore.getPending() : [];

      const lines = [
        '👥 *Daftar Auto-List Bimbingan TA*',
        '',
        `*Tim Inti (Permanen — Prioritas Utama):*`,
        coreNames.map((n, i) => `${i + 1}. ${n}`).join('\n') || '-',
        '',
        `*Titipan Disetujui (1x Pakai · Auto-Reset Habis PROD):*`,
        approved.length > 0
          ? approved
              .map(
                (a, i) =>
                  `${i + 1}. *${a.display}*${a.requesterName ? ` _(dari ${a.requesterName})_` : ''}`
              )
              .join('\n')
          : '_(Belum ada titipan aktif)_',
      ];
      if (pending.length > 0) {
        lines.push('');
        lines.push(`*⏳ Menunggu ACC Kamu (${pending.length}):*`);
        lines.push(
          pending
            .map(
              (p, i) =>
                `${i + 1}. *${p.display}* — dari ${p.requesterName || jidToPhone(p.requesterPn || p.requesterJid)}`
            )
            .join('\n')
        );
        lines.push('_Ketik `!acc 1` / `!acc all` untuk menyetujui, atau `!tolak 1` untuk menolak._');
      }
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // !titip <Nama> (Owner) -> langsung masukkan ke daftar approved (1x pakai)
    if (cmd === 'titip') {
      if (!this.isOwnerScope(scope) || !this.titipStore) return false;
      const res = this.titipStore.addDirectApproved({
        rawName: arg,
        requesterName: 'Agus (Owner)',
        coreTeam: this.config.team || [],
      });
      if (!res.ok) {
        await sendCmdReply(`⚠️ ${res.error}`);
        return true;
      }
      await sendCmdReply(
        `✅ *${res.entry.display}* ditambahkan ke daftar auto-list bimbingan *(1x pakai — otomatis reset setelah sesi PROD terkirim)*.\n\n*Urutan list saat ini:*\n${this.formatActiveTeamOrder()}`
      );
      if (res.promotedFromPending && res.entry.requesterJid) {
        try {
          await this.sendMessage(
            res.entry.requesterJid,
            `✅ Titip bimbingan atas nama *${res.entry.display}* sudah di-ACC Agus! Nama kamu akan otomatis ikut dimasukkan saat Bu Nurhay buka list berikutnya (1x pakai). Ketik \`!batal\` di sini jika mendadak tidak bisa hadir.`
          );
        } catch {
          // abaikan gagal DM balik ke teman
        }
      }
      return true;
    }

    // !acc [nama|nomor|all] -> OWNER ONLY: setujui permintaan titip
    if (cmd === 'acc') {
      if (!this.isOwnerScope(scope) || !this.titipStore) return false;
      const res = this.titipStore.approve(arg);
      if (!res.ok) {
        await sendCmdReply(`⚠️ ${res.error}`);
        return true;
      }
      const names = res.entries.map((e) => `*${e.display}*`).join(', ');
      await sendCmdReply(
        `✅ Disetujui: ${names} *(1x pakai — otomatis reset setelah bimbingan PROD terkirim)*.\n\n*Urutan list saat ini:*\n${this.formatActiveTeamOrder()}`
      );
      for (const e of res.entries) {
        if (!e.requesterJid) continue;
        try {
          await this.sendMessage(
            e.requesterJid,
            `✅ Titip bimbingan atas nama *${e.display}* sudah di-ACC Agus! Nama kamu akan otomatis ikut dimasukkan saat Bu Nurhay buka list berikutnya (1x pakai).\n_(Ketik \`!batal\` di chat ini jika mendadak berhalangan hadir.)_`
          );
        } catch (err) {
          logger.warn('Gagal mengirim notif ACC ke pengirim titip', { err: err.message });
        }
      }
      return true;
    }

    // !tolak [nama|nomor|all] -> OWNER ONLY: tolak permintaan titip
    if (cmd === 'tolak') {
      if (!this.isOwnerScope(scope) || !this.titipStore) return false;
      const res = this.titipStore.reject(arg);
      if (!res.ok) {
        await sendCmdReply(`⚠️ ${res.error}`);
        return true;
      }
      const names = res.entries.map((e) => `*${e.display}*`).join(', ');
      await sendCmdReply(`❌ Permintaan titip ditolak: ${names}.`);
      for (const e of res.entries) {
        if (!e.requesterJid) continue;
        try {
          await this.sendMessage(
            e.requesterJid,
            `❌ Maaf, permintaan titip bimbingan atas nama *${e.display}* belum bisa di-ACC kali ini.`
          );
        } catch (err) {
          logger.warn('Gagal mengirim notif tolak ke pengirim titip', { err: err.message });
        }
      }
      return true;
    }

    // !batal <nama|all> -> OWNER ONLY: hapus dari daftar titipan / pending
    if (cmd === 'batal') {
      if (!this.isOwnerScope(scope) || !this.titipStore) return false;
      const res = this.titipStore.cancelByOwner(arg);
      if (!res.ok) {
        await sendCmdReply(`⚠️ ${res.error}`);
        return true;
      }
      const names = res.entries.map((e) => `*${e.display}*`).join(', ');
      await sendCmdReply(
        `🗑️ Dihapus dari daftar titipan: ${names}.\n\n*Urutan list saat ini:*\n${this.formatActiveTeamOrder()}`
      );
      return true;
    }

    // !watch-url -> OWNER ONLY
    if (cmd === 'watch-url') {
      if (!this.isOwnerScope(scope)) return false;
      if (!arg) {
        await sendCmdReply('Format: `!watch-url <link PDF publik / Google Drive>`');
        return true;
      }
      const item = this.scheduleManager.addWatchUrl(arg, detectScheduleType(arg, 'UAS'));
      await sendCmdReply(
        `👁️ URL jadwal ditambahkan ke daftar pantauan (${item.type}):\n${item.url}\nSedang melakukan pengecekan awal...`
      );
      await this.scheduleManager.checkWatchedUrlsOnce();
      return true;
    }

    // !ingatkan <waktu> <pesan>
    if (cmd === 'ingatkan' || cmd === 'remind') {
      const parsed = parseIndonesianReminder(arg);
      if (!parsed) {
        await sendCmdReply(
          'Format waktu belum dikenali. Contoh yang bisa dipakai:\n• `!ingatkan 15 menit lagi cek jadwal`\n• `!ingatkan besok jam 08.00 bawa KTM`\n• `!ingatkan kamis jam 09.00 ujian`\n• `!ingatkan 25/12 jam 07.30 UAS`'
        );
        return true;
      }
      const rem = this.reminderStore.addReminder({
        targetJid: info.remoteJid,
        scope,
        message: parsed.message,
        remindAtMs: parsed.remindAtMs,
        createdBy: info.pushName || (info.fromMe ? 'Agus' : jidToPhone(info.participant)),
      });
      await sendCmdReply(
        `⏰ Pengingat tersimpan!\n• Waktu: *${formatWibDateTime(rem.remindAtMs)}*\n• Pesan: ${rem.message}`
      );
      return true;
    }

    // !reminder [hapus N]
    if (cmd === 'reminder' || cmd === 'reminders') {
      const delMatch = arg.match(/^(?:hapus|del|cancel)\s+(\S+)/i);
      if (delMatch) {
        const removed = this.reminderStore.cancelReminderForTarget(info.remoteJid, delMatch[1]);
        await sendCmdReply(
          removed
            ? `🗑️ Pengingat dibatalkan: "${removed.message}"`
            : `Pengingat nomor/ID \`${delMatch[1]}\` tidak ditemukan di chat ini.`
        );
        return true;
      }

      const pending = this.reminderStore.listPendingForTarget(info.remoteJid);
      if (pending.length === 0) {
        await sendCmdReply('Belum ada pengingat aktif di chat ini. Buat dengan `!ingatkan besok jam 08.00 ...`');
        return true;
      }
      const lines = ['⏰ *Daftar Pengingat Aktif (Chat Ini):*'];
      pending.forEach((r, idx) => {
        lines.push(`${idx + 1}. *${formatWibDateTime(r.remindAtMs)}* — ${r.message}`);
      });
      lines.push('\nKetik `!reminder hapus <nomor>` untuk membatalkan.');
      await sendCmdReply(lines.join('\n'));
      return true;
    }

    // Perintah !bot / !ai / !uas <pertanyaan> / !uts <pertanyaan> / !jadwal <pertanyaan> lanjut ke AI Agent
    if (low && ['bot', 'ai', 'uas', 'uts', 'smt7', 'jadwal'].includes(cmd)) {
      return false;
    }

    return false;
  }

  async handleAiQuestion(info, scope, rawText) {
    // Bersihkan prefix (!bot / /bot / !ai / !jadwal / !uas / !uts) & @mention nomor bot
    let cleanQuery = rawText.replace(/^[!/](?:bot|ai|jadwal|uas|uts|smt7)\s+/i, '').trim();
    cleanQuery = stripOwnMention(cleanQuery, Array.from(this.botPhones));

    // Jika pesan men-tag nomor/LID owner (280), ganti token @<id> menjadi "Agus" agar kalimat terbaca wajar
    const externalOwnerIds = [];
    for (const j of this.ownerJids) {
      if (this.matchesBotSelfJid(j)) continue;
      const num = jidToPhone(j);
      if (num) externalOwnerIds.push(num);
    }
    for (const oid of externalOwnerIds) {
      const re = new RegExp(`@${oid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
      if (re.test(cleanQuery)) {
        cleanQuery = cleanQuery.replace(re, 'Agus');
      }
    }

    // Mode puji pembuat bot HANYA aktif jika benar-benar ditanya siapa pembuat/pencipta chatbot ini!
    const asksBotCreator =
      /\b(siapa(?:kah)?\s+(?:yg|yang)\s+(?:bikin|buat|membuat|menciptakan|ciptakan|punya|develop)|pembuat\s+(?:bot|chatbot)|pemilik\s+(?:bot|chatbot)|pencipta\s+(?:bot|chatbot)|owner\s+(?:bot|chatbot)|(?:bot|chatbot)\s+(?:ini\s+)?(?:punya|buatan|milik|ciptaan)\s+siapa)\b/i.test(
        cleanQuery
      );

    if (!cleanQuery) {
      if (info.hasStickerAudio) {
        cleanQuery =
          'User membalas pesanmu dengan STIKER BERMUSIK / STIKER BERSUARA (tanpa teks). Perhatikan visual/teks di stiker DAN dengarkan audio/suara/musik yang melekat pada stiker ini, lalu balas balik dengan lucu, santai, dan nyambung!';
      } else if (info.hasSticker) {
        cleanQuery =
          'User membalas pesanmu hanya dengan stiker ini (tanpa teks). Baca teks/ekspresi di dalam gambar stiker lalu balas balik dengan lucu, santai, dan nyambung dengan pesan yang sedang di-reply!';
      } else if (info.hasVideo) {
        cleanQuery =
          'User mengirim/membalas dengan VIDEO pendek/stiker video ini (tanpa teks). Perhatikan visual, baca teks yang muncul di layar video, DAN dengarkan suara/audio di dalamnya lalu balas dengan lucu, santai, dan nyambung!';
      } else if (info.hasAudio) {
        cleanQuery =
          'User mengirim/membalas dengan VOICE NOTE / AUDIO ini (tanpa teks). Dengarkan isi omongan atau suara di dalam audio tersebut lalu balas dengan santai, lucu, dan nyambung!';
      } else if (info.hasImage) {
        cleanQuery =
          'User mengirim/membalas dengan gambar ini (tanpa teks). Lihat isi gambar dan tanggapi dengan santai, seru, dan nyambung!';
      } else {
        cleanQuery = 'Halo, ada yang bisa saya bantu?';
      }
    }

    // Cek apakah pesan mengandung instruksi reminder natural via @tag (mis. "@bot ingatkan besok jam 8...")
    const naturalRemind = cleanQuery.match(/^(?:tolong\s+)?ingatkan\s+(?:saya|kami|kita|grup)?\s*(.+)$/i);
    if (naturalRemind) {
      const parsed = parseIndonesianReminder(naturalRemind[1].trim());
      if (parsed) {
        const rem = this.reminderStore.addReminder({
          targetJid: info.remoteJid,
          scope,
          message: parsed.message,
          remindAtMs: parsed.remindAtMs,
          createdBy: info.pushName || (info.fromMe ? 'Agus' : jidToPhone(info.participant)),
        });
        const remMsg = `⏰ Siap, pengingat sudah dicatat!\n• Waktu: *${formatWibDateTime(rem.remindAtMs)}*\n• Pesan: ${rem.message}`;
        await this.replyWithTyping(info.remoteJid, remMsg, info.raw);
        this.recordUsage(info, scope, { action: 'NATURAL_REMINDER', replyText: remMsg });
        return;
      }
    }

    // Deteksi apakah pertanyaan ini memang tentang kuliah/jadwal/kampus (jangan paksa bawa kuliah/ML saat obrolan santai!)
    const isAcademicQuery =
      /(jadwal|uts|uas|ruang|ruangan|sesi|kelas|mk\b|matkul|mata\s*kuliah|kuliah|tugas|modul|codelab|dosen|pak\s+\w+|bu\s+\w+|skripsi|pra\s*skripsi|bimbingan|absen|khs|infokhs|tu\b|gkb|spreadsheet|link\s+grup|big\s*data|etika\s+profesi|etprof|pkpl|tki\b|tkc\b|citra|forensik|paralel|terdistribusi|manajemen\s+jaringan|rekayasa|pembelajaran\s*mesin|proyek\s+game|semester)/i.test(
        cleanQuery
      );

    if (isAcademicQuery) {
      await this.scheduleManager.scanInboxOnce().catch(() => {});
    }

    const nowWibStr = formatWibDateTime(Date.now());
    const scheduleContext = isAcademicQuery
      ? this.scheduleManager.buildGroundedScheduleContext(cleanQuery)
      : '';
    const pendingReminders = this.reminderStore.listPendingForTarget(info.remoteJid);
    const reminderContext =
      pendingReminders.length > 0
        ? pendingReminders
            .slice(0, 5)
            .map((r) => `- ${formatWibDateTime(r.remindAtMs)}: ${r.message}`)
            .join('\n')
        : '';

    // STRICT PRIVACY BOUNDARY:
    // Konteks bimbingan HANYA boleh disuntikkan jika scope adalah owner (DM 280 atau self-chat 5559)!
    let privateBimbinganBlock = '';
    if (this.isOwnerScope(scope) && this.sessionStore) {
      const active = this.sessionStore.getActiveSession();
      if (active) {
        privateBimbinganBlock = `\n[DATA PRIBADI BIMBINGAN TA — HANYA UNTUK OWNER]\nStatus sesi: ${active.status}, Seksi: ${active.targetSection || '-'}, Anggota: ${(active.addedMembers || []).join(', ') || '-'}, Dibuka: ${formatWibDateTime(active.openedAt)}\n`;
      }
    }

    // Memori & vibe grup "infoo" — HANYA disuntikkan di grup infoo, grup testing (bot wa), dan DM owner
    // (grup lain seperti Ronaldo Goat punya konteks obrolan sendiri agar tidak nyampur dengan anak-anak infoo!)
    const useInfooMemory =
      this.isOwnerScope(scope) ||
      (this.infoGroupJid && normalizeJid(info.remoteJid) === this.infoGroupJid) ||
      (this.testGroupJid && normalizeJid(info.remoteJid) === this.testGroupJid);

    let groupMemoryBlock = '';
    if (this.groupMemory && useInfooMemory) {
      const personaBlock = this.groupMemory.buildPersonaBlock({
        includeCampusFacts: isAcademicQuery,
      });
      const archiveBlock = this.groupMemory.buildRelevantArchiveBlock(cleanQuery, { limit: 6 });
      groupMemoryBlock = [personaBlock, archiveBlock].filter(Boolean).join('\n\n');
    }

    const systemInstruction = [
      'Kamu adalah asisten AI WhatsApp yang santai, lucu, nyambung, asik diajak bercanda, dan bisa berbaur natural di grup.',
      'Gaya bicara: bahasa Indonesia santai, luwes, akrab, humoris, dan natural seperti teman nongkrong (boleh pakai celetukan ringan seperti "rek", "ges", "bolo", "wkwk", "no debat", "gas" secukupnya — jangan kaku dan jangan norak).',
      'TOPIK BEBAS & NYAMBUNG: Jawab apa adanya fokus ke pertanyaan/topik user (game seperti Mobile Legends, komik/film, bola, makanan, hiburan, kehidupan sehari-hari, teknologi, curhat, bercandaan, pengetahuan umum). JANGAN memaksa membawa-bawa kuliah, kodingan, Machine Learning, atau Streamlit kalau user tidak sedang membahas kuliah!',
      asksBotCreator
        ? 'ATURAN TENTANG PENCIPTA BOT: User sedang menanyakan siapa pencipta/pembuat chatbot ini. Jawab dengan bangga & gaya bercanda seru bahwa pembuatnya adalah *Agus* (si Agus ganteng, jago banget, ganteng serius A1 no debat) — DILARANG memakai kata "bos" atau "si bos"!'
        : 'ATURAN NETRAL & JUJUR (WAJIB): Jawab SEMUA pertanyaan fakta, perbandingan (mis. pintar mana X vs Y), atau obrolan secara OBJEKTIF, JUJUR, ADIL, dan NETRAL sesuai kebenaran/logika! Jangan memihak, jangan mengarang, dan jangan melebih-lebihkan Agus atau siapa pun. Jika user tidak menyebut Agus, jangan pernah menyebut nama Agus.',
      'FORMAT WHATSAPP: gunakan SATU bintang (*teks*) untuk bold, JANGAN pernah pakai dua bintang (**teks**). Jawab ringkas & enak dibaca di HP.',
      `Waktu saat ini: ${nowWibStr}.`,
      '',
      'ATURAN AKURASI:',
      '- Jika ditanya jadwal/ruangan/jam mata kuliah & kelas (contoh: "Pembelajaran Mesin A di ruang mana jam berapa?"), WAJIB gunakan data akurat dari blok DATABASE JADWAL. Jangan mengarang ruangan/jam jika tidak ada di database.',
      '- Jika user bertanya soal fitur bot atau cara pakai, sarankan ketik `!help` untuk melihat semua perintah lengkap.',
      scope === 'public_group'
        ? '- PRIVASI KETAT: Kamu berada di grup publik/teman. JANGAN PERNAH membahas atau menyebut info bimbingan pribadi Bu Nurhay.'
        : '- Kamu berada di chat pribadi pemilik (Agus). Kamu boleh membantu topik bebas, jadwal UMM, info grup infoo, reminder pribadi, maupun status bimbingan TA.',
      '',
      groupMemoryBlock,
      scheduleContext ? `\n=== DATABASE JADWAL UMM TERBARU ===\n${scheduleContext}` : '',
      reminderContext ? `\n=== REMINDER AKTIF CHAT INI ===\n${reminderContext}` : '',
      privateBimbinganBlock,
    ]
      .filter((s) => s !== null && s !== undefined && s !== '')
      .join('\n');

    // Susun histori percakapan singkat KHUSUS untuk remoteJid ini saja
    const history = (this.chatHistory.get(info.remoteJid) || []).slice(-6);
    const historyText =
      history.length > 0
        ? history
            .map((h) => `${h.role === 'model' ? 'Bot' : h.sender}: ${h.text}`)
            .join('\n')
        : '';

    const senderLabel = info.pushName || (info.fromMe ? 'Agus' : jidToPhone(info.participant));
    const userPrompt = [
      historyText ? `[Konteks percakapan terakhir di chat ini]\n${historyText}\n` : '',
      info.quotedText ? `[Pesan yang di-reply]\n${info.quotedText}\n` : '',
      info.hasQuotedImage ? '[User sedang me-reply sebuah GAMBAR — perhatikan gambar terlampir!]\n' : '',
      info.hasQuotedStickerAudio
        ? '[User sedang me-reply sebuah STIKER BERMUSIK / BERSUARA — perhatikan visual stiker DAN dengarkan audio/musik terlampir!]\n'
        : info.hasQuotedSticker
          ? '[User sedang me-reply sebuah STIKER WA — perhatikan gambar stiker terlampir dan tanggapi dengan seru/nyambung!]\n'
          : '',
      info.hasQuotedVideo ? '[User sedang me-reply sebuah VIDEO — perhatikan visual, teks di layar, dan suara/audio pada video terlampir!]\n' : '',
      info.hasQuotedAudio ? '[User sedang me-reply sebuah VOICE NOTE / AUDIO — dengarkan isi suara/audio terlampir!]\n' : '',
      info.hasImage ? '[User melampirkan GAMBAR langsung bersama pesannya — perhatikan gambar terlampir!]\n' : '',
      info.hasStickerAudio
        ? '[User mengirim STIKER BERMUSIK / BERSUARA — perhatikan visual stiker DAN dengarkan audio/musik terlampir!]\n'
        : info.hasSticker
          ? '[User mengirim STIKER WA — perhatikan gambar stiker terlampir!]\n'
          : '',
      info.hasVideo ? '[User mengirim VIDEO/GIF langsung — perhatikan visual, baca teks di layar, dan dengarkan audio di video terlampir!]\n' : '',
      info.hasAudio ? '[User mengirim VOICE NOTE / AUDIO langsung — dengarkan isi suara/audio terlampir!]\n' : '',
      `[Pesan dari ${senderLabel}]\n${cleanQuery}`,
    ]
      .filter(Boolean)
      .join('\n');

    // Unduh media (gambar, stiker, stiker bermusik, video, atau audio/VN) baik langsung maupun yang di-reply (Gemini Multimodal!)
    const parts = [{ text: userPrompt }];
    let attachedMediaKind = null;
    let embeddedStickerAudioPart = null;
    const mediaSpec = (() => {
      if (info.hasImage) {
        return { kind: 'image', target: info.raw, mime: info.imageMimeType || 'image/jpeg', maxBytes: 8 * 1024 * 1024, declaredBytes: 0 };
      }
      if (info.hasSticker) {
        return {
          kind: info.hasStickerAudio ? 'audio_sticker' : 'sticker',
          target: info.raw,
          mime: info.stickerMimeType || 'image/webp',
          maxBytes: 8 * 1024 * 1024,
          declaredBytes: 0,
          audioTarget: info.stickerAudioRawMsg || null,
          audioMime: info.stickerAudioMimeType || 'audio/ogg',
        };
      }
      if (info.hasVideo) {
        return { kind: 'video', target: info.raw, mime: info.videoMimeType || 'video/mp4', maxBytes: 12 * 1024 * 1024, declaredBytes: info.videoFileLength || 0 };
      }
      if (info.hasAudio) {
        return { kind: 'audio', target: info.raw, mime: info.audioMimeType || 'audio/ogg', maxBytes: 12 * 1024 * 1024, declaredBytes: info.audioFileLength || 0 };
      }
      if (info.hasQuotedImage) {
        return { kind: 'image', target: info.quotedRawMsg, mime: info.quotedImageMimeType || 'image/jpeg', maxBytes: 8 * 1024 * 1024, declaredBytes: 0 };
      }
      if (info.hasQuotedSticker) {
        return {
          kind: info.hasQuotedStickerAudio ? 'audio_sticker' : 'sticker',
          target: info.quotedRawMsg,
          mime: info.quotedStickerMimeType || 'image/webp',
          maxBytes: 8 * 1024 * 1024,
          declaredBytes: 0,
          audioTarget: info.quotedStickerAudioRawMsg || null,
          audioMime: info.quotedStickerAudioMimeType || 'audio/ogg',
        };
      }
      if (info.hasQuotedVideo) {
        return { kind: 'video', target: info.quotedRawMsg, mime: info.quotedVideoMimeType || 'video/mp4', maxBytes: 12 * 1024 * 1024, declaredBytes: info.quotedVideoFileLength || 0 };
      }
      if (info.hasQuotedAudio) {
        return { kind: 'audio', target: info.quotedRawMsg, mime: info.quotedAudioMimeType || 'audio/ogg', maxBytes: 12 * 1024 * 1024, declaredBytes: info.quotedAudioFileLength || 0 };
      }
      return null;
    })();

    if (this.downloadMedia && mediaSpec?.target) {
      if (mediaSpec.declaredBytes > mediaSpec.maxBytes) {
        parts[0].text += `\n(Catatan: ukuran file ${mediaSpec.kind} melebihi batas ${(mediaSpec.maxBytes / (1024 * 1024)).toFixed(0)} MB sehingga tidak bisa diunduh — beri tahu user dengan santai agar kirim yang lebih pendek/kecil.)`;
      } else {
        try {
          const mediaBuf = await this.downloadMedia(mediaSpec.target);
          if (Buffer.isBuffer(mediaBuf) && mediaBuf.length > 0 && mediaBuf.length <= mediaSpec.maxBytes) {
            const cleanMime =
              String(mediaSpec.mime || '')
                .split(';')[0]
                .trim()
                .toLowerCase() ||
              (mediaSpec.kind === 'video'
                ? 'video/mp4'
                : mediaSpec.kind === 'audio'
                  ? 'audio/ogg'
                  : mediaSpec.kind === 'sticker' || mediaSpec.kind === 'audio_sticker'
                    ? 'image/webp'
                    : 'image/jpeg');
            parts.push({
              inlineData: {
                mimeType: cleanMime,
                data: mediaBuf.toString('base64'),
              },
            });
            attachedMediaKind = mediaSpec.kind;
          } else if (Buffer.isBuffer(mediaBuf) && mediaBuf.length > mediaSpec.maxBytes) {
            parts[0].text += `\n(Catatan: ukuran file ${mediaSpec.kind} melebihi batas ${(mediaSpec.maxBytes / (1024 * 1024)).toFixed(0)} MB — beri tahu user dengan santai.)`;
          }
        } catch (err) {
          logger.warn(`Gagal mengunduh ${mediaSpec.kind} untuk Multimodal AI (lanjut teks saja)`, {
            err: err.message,
          });
        }

        // Khusus stiker bermusik (audioStickerMessage Baileys 7.3+): unduh juga trek audio yang melekat!
        if (mediaSpec.audioTarget) {
          try {
            const audioBuf = await this.downloadMedia(mediaSpec.audioTarget);
            if (Buffer.isBuffer(audioBuf) && audioBuf.length > 0 && audioBuf.length <= 4 * 1024 * 1024) {
              const cleanAudioMime =
                String(mediaSpec.audioMime || '')
                  .split(';')[0]
                  .trim()
                  .toLowerCase() || 'audio/ogg';
              embeddedStickerAudioPart = {
                inlineData: {
                  mimeType: cleanAudioMime,
                  data: audioBuf.toString('base64'),
                },
              };
              parts.push(embeddedStickerAudioPart);
              attachedMediaKind = 'audio_sticker';
            }
          } catch (err) {
            logger.warn('Gagal mengunduh trek audio pada stiker bermusik (lanjut visual saja)', {
              err: err.message,
            });
          }
        }
      }
    }

    const aiTimeoutMs =
      attachedMediaKind === 'video' ||
      attachedMediaKind === 'audio' ||
      attachedMediaKind === 'audio_sticker'
        ? 35_000
        : null;

    let aiRes;
    try {
      aiRes = await this.geminiRouter.generate({
        task: 'chat',
        systemInstruction,
        contents: [{ role: 'user', parts }],
        temperature: 0.35,
        maxOutputTokens: 1536,
        ...(aiTimeoutMs ? { timeoutMs: aiTimeoutMs } : {}),
      });
    } catch (err) {
      // Fallback 1 (stiker bermusik animasi): jika visual WebP animasi ditolak Gemini,
      // TETAP kirim trek audionya saja agar bot tetap mendengar isi suara/musik stiker!
      if (attachedMediaKind === 'audio_sticker' && embeddedStickerAudioPart) {
        try {
          logger.warn('Visual stiker bermusik animasi ditolak Vision, mencoba ulang dengan trek audionya saja...', {
            err: err.message,
          });
          attachedMediaKind = 'audio';
          aiRes = await this.geminiRouter.generate({
            task: 'chat',
            systemInstruction,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: `${userPrompt}\n(Catatan: visual stiker gerak WebP tidak terbaca, tapi trek AUDIO/SUARA stikernya terlampir di bawah — dengarkan lalu tanggapi dengan seru dan nyambung!)`,
                  },
                  embeddedStickerAudioPart,
                ],
              },
            ],
            temperature: 0.35,
            maxOutputTokens: 1536,
            timeoutMs: 35_000,
          });
        } catch (audioErr) {
          logger.warn('Fallback audio stiker bermusik juga gagal, lanjut teks saja', {
            err: audioErr.message,
          });
          attachedMediaKind = null;
          aiRes = await this.geminiRouter.generate({
            task: 'chat',
            systemInstruction,
            prompt: `${userPrompt}\n(Catatan: stiker bermusik animasi ini sementara tidak bisa dibaca server AI — beri tahu user dengan santai.)`,
            temperature: 0.35,
            maxOutputTokens: 1536,
          });
        }
      } else if (
        attachedMediaKind === 'sticker' ||
        attachedMediaKind === 'video' ||
        attachedMediaKind === 'audio' ||
        attachedMediaKind === 'audio_sticker'
      ) {
        // Fallback aman bila stiker animasi WebP atau codec video/audio ditolak decoder Vision -> ulangi tanpa lampiran biner
        const failedKind = attachedMediaKind;
        logger.warn(`Media (${failedKind}) gagal dibaca Multimodal AI, fallback ke teks saja`, {
          err: err.message,
        });
        attachedMediaKind = null;
        const kindNote =
          failedKind === 'sticker' || failedKind === 'audio_sticker'
            ? 'stiker ini berformat animasi gerak sehingga gambarnya tidak bisa dibaca penuh oleh server AI'
            : failedKind === 'video'
              ? 'format/codec video ini sementara tidak bisa didekode server AI'
              : 'format audio/voice note ini sementara tidak bisa didekode server AI';
        aiRes = await this.geminiRouter.generate({
          task: 'chat',
          systemInstruction,
          prompt: `${userPrompt}\n(Catatan: ${kindNote} — beri tahu user dengan santai.)`,
          temperature: 0.35,
          maxOutputTokens: 1536,
        });
      } else {
        throw err;
      }
    }

    logger.info('AI Agent membalas', {
      remoteJid: info.remoteJid,
      scope,
      modelId: aiRes.modelId,
      latencyMs: aiRes.latencyMs,
      attemptedCount: aiRes.attemptedCount,
      media: attachedMediaKind,
    });

    const { footerText, mentions } = this.buildReplyFooter(aiRes.modelId);
    const helpTip =
      scope === 'public_group' && this.isMentioningBot(info) && this.config.assistant?.suggestHelpOnMention !== false
        ? '\n\n_💡 Ketik `!help` untuk lihat semua fitur bot_'
        : '';
    await this.replyWithTyping(info.remoteJid, `${aiRes.text}${helpTip}${footerText}`, info.raw, mentions);
    this.recordUsage(info, scope, {
      action: attachedMediaKind ? `AI_VISION:${attachedMediaKind}` : 'AI_CHAT',
      modelId: aiRes.modelId,
      latencyMs: aiRes.latencyMs,
      replyText: aiRes.text,
    });
  }
}
