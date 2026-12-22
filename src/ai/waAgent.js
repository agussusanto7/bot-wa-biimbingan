import { normalizeJid, jidToPhone } from '../wa/messageUtils.js';
import { formatSemester7Summary, detectScheduleType } from '../services/scheduleManager.js';
import { parseIndonesianReminder, formatWibDateTime } from '../services/reminderStore.js';
import { logger } from '../utils/logger.js';

const GROUP_PREFIXES = ['!bot', '!ai', '!uas', '!uts', '!jadwal', '!ingatkan', '!reminder', '!model', '!help'];
const OWNER_PREFIXES = [
  ...GROUP_PREFIXES,
  '!bimbingan',
  '!update-uas',
  '!update-uts',
  '!watch-url',
];

function startsWithAny(text, prefixes) {
  const low = String(text || '').trim().toLowerCase();
  return prefixes.some((p) => low === p || low.startsWith(`${p} `) || low.startsWith(`${p}\n`));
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
    return Boolean(this.isSentByBot(info.quotedId));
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
      // hanya respons jika pakai prefix '!' atau kirim PDF jadwal agar tidak mengganggu balasan manual.
      if (info.fromMe) {
        if (startsWithAny(text, OWNER_PREFIXES)) return true;
        if (isPdfDoc && this.looksLikeScheduleUpload(info)) return true;
        return false;
      }

      // Pesan masuk dari nomor utama Anda (280) ke bot (5559):
      // Boleh perintah '!', PDF jadwal, reply, ATAU chat bebas natural langsung!
      if (startsWithAny(text, OWNER_PREFIXES)) return true;
      if (isPdfDoc && this.looksLikeScheduleUpload(info)) return true;
      if (this.config.assistant?.allowNaturalChatInOwnerDm !== false && text.length > 0) {
        return true;
      }
      if (this.isReplyingToBot(info) && text.length > 0) return true;
      return false;
    }

    if (scope === 'owner_self_dm') {
      // Di chat "Pesan ke diri sendiri" milik nomor bot (5559) yang sering dipakai catatan pribadi,
      // bot HANYA merespons jika pakai prefix '!', PDF jadwal, atau reply pesan bot.
      if (startsWithAny(text, OWNER_PREFIXES)) return true;
      if (isPdfDoc && this.looksLikeScheduleUpload(info)) return true;
      if (this.isReplyingToBot(info) && text.length > 0) return true;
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
      if (isPdfDoc && this.isOwnerMessage(info) && startsWithAny(text, ['!update-uas', '!update-uts'])) {
        return true;
      }

      if (info.fromMe) {
        // Nomor bot mengetik sendiri di grup infoo -> wajib pakai prefix atau reply pesan bot
        return startsWithAny(text, GROUP_PREFIXES) || (this.isReplyingToBot(info) && text.length > 0);
      }

      // Teman lain (atau nomor utama 280) di grup whitelist -> merespons saat @tag nomor bot, reply pesan bot, atau perintah grup
      if (this.isMentioningBot(info)) return true;
      if (this.isReplyingToBot(info) && text.length > 0) return true;
      if (startsWithAny(text, GROUP_PREFIXES)) return true;
      return false;
    }

    return false;
  }

  looksLikeScheduleUpload(info) {
    const caption = (info.text || '').toLowerCase();
    const fname = (info.documentFileName || '').toLowerCase();
    if (startsWithAny(caption, ['!update-uas', '!update-uts'])) return true;
    return /jadwal/.test(fname) && /(uts|uas)/.test(fname);
  }

  async handleMessage(info) {
    if (!this.config.assistant?.enabled) return false;
    if (!info || info.isReaction || info.isRevoke) return false;

    const scope = this.resolveScope(info);
    if (!scope) {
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
  }

  async handleDeterministicCommands(info, scope, text) {
    const low = text.toLowerCase();

    // !help
    if (low === '!help' || low === '!bot help') {
      const lines = [
        '🤖 *Menu Bot Asisten WA*',
        '• *@tag bot* + pertanyaan apa saja → jawab otomatis pakai AI Agent',
        '• Contoh tanya jadwal: *@tag Pembelajaran Mesin A di ruang mana jam berapa?*',
        '• `!uas` / `!uts` → tampilkan rangkuman MK Semester 7 (kuning) terbaru',
        '• `!ingatkan <waktu> <pesan>` → buat pengingat (contoh: `!ingatkan besok jam 08.00 bawa kartu ujian`)',
        '• `!reminder` → lihat daftar pengingat aktif di chat ini',
        '• `!reminder hapus <nomor>` → batalkan pengingat',
        '• `!model` → cek status kuota/cooldown semua model AI fallback',
      ];
      if (this.isOwnerScope(scope)) {
        lines.push('');
        lines.push('🔒 *Perintah Khusus Owner (Aktif di DM 280 & Self-Chat 5559):*');
        lines.push('• `!bimbingan` → cek status sesi bimbingan Bu Nurhay terakhir');
        lines.push('• Kirim file PDF jadwal + caption `!update-uas` / `!update-uts` → parse semua MK, deteksi kuning Smt 7, hitung diff, dan kirim rangkuman ke grup *infoo*');
        lines.push('• `!watch-url <link Google Drive / PDF publik>` → pantau link jadwal non-Cloudflare secara otomatis');
        if (scope === 'owner_dm') {
          lines.push('• Di chat pribadi ini, Anda juga bisa langsung tanya/ngobrol bebas tanpa harus mengetik `!bot`.');
        }
      }
      await this.replyWithTyping(info.remoteJid, lines.join('\n'), info.raw);
      return true;
    }

    // !uas / !uts (tanpa argumen pertanyaan tambahan)
    if (low === '!uas' || low === '!uts' || low === '!jadwal') {
      const reqType = low === '!uts' ? 'UTS' : low === '!uas' ? 'UAS' : null;
      const sc = this.scheduleManager.getSchedule(reqType);
      if (!sc) {
        const msg = this.isOwnerScope(scope)
          ? `Belum ada file PDF jadwal ${reqType || 'UTS/UAS'} tersimpan.\nKirim file PDF-nya ke chat ini dengan caption \`!update-${(reqType || 'uas').toLowerCase()}\` atau simpan ke folder \`data/schedules/inbox/\`.`
          : `Belum ada data jadwal ${reqType || 'UTS/UAS'} terbaru yang masuk ke bot.`;
        await this.replyWithTyping(info.remoteJid, msg, info.raw);
        return true;
      }
      await this.replyWithTyping(info.remoteJid, formatSemester7Summary(sc, null), info.raw);
      return true;
    }

    // !model -> tampilkan status semua model fallback
    if (low === '!model' || low === '!models') {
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
      await this.replyWithTyping(info.remoteJid, lines.join('\n'), info.raw);
      return true;
    }

    // !bimbingan -> STRICT OWNER ONLY (DM 280 & Self-Chat 5559)!
    if (low === '!bimbingan' || low.startsWith('!bimbingan ')) {
      if (!this.isOwnerScope(scope)) {
        await this.replyWithTyping(
          info.remoteJid,
          '🔒 Info bimbingan bersifat pribadi dan tidak dapat diakses dari grup ini.',
          info.raw
        );
        return true;
      }
      const active = this.sessionStore?.getActiveSession();
      if (!active) {
        await this.replyWithTyping(
          info.remoteJid,
          'Belum ada catatan sesi bimbingan aktif di state bot saat ini.',
          info.raw
        );
        return true;
      }
      const summary = [
        '📋 *Status Sesi Bimbingan Terakhir (Pribadi)*',
        `• Status: *${active.status}*`,
        `• Seksi target: ${active.targetSection || '-'}`,
        `• Anggota ditambahkan: ${(active.addedMembers || []).join(', ') || '-'}`,
        `• Dibuka: ${formatWibDateTime(active.openedAt)}`,
        active.submittedAt ? `• Terkirim: ${formatWibDateTime(active.submittedAt)}` : null,
      ]
        .filter(Boolean)
        .join('\n');
      await this.replyWithTyping(info.remoteJid, summary, info.raw);
      return true;
    }

    // !watch-url -> OWNER ONLY
    if (low.startsWith('!watch-url ')) {
      if (!this.isOwnerScope(scope)) return false;
      const url = text.slice('!watch-url '.length).trim();
      const item = this.scheduleManager.addWatchUrl(url, detectScheduleType(url, 'UAS'));
      await this.replyWithTyping(
        info.remoteJid,
        `👁️ URL jadwal ditambahkan ke daftar pantauan (${item.type}):\n${item.url}\nSedang melakukan pengecekan awal...`,
        info.raw
      );
      await this.scheduleManager.checkWatchedUrlsOnce();
      return true;
    }

    // !ingatkan <waktu> <pesan>
    if (low.startsWith('!ingatkan ') || low.startsWith('!remind ')) {
      const payload = text.replace(/^!(?:ingatkan|remind)\s+/i, '').trim();
      const parsed = parseIndonesianReminder(payload);
      if (!parsed) {
        await this.replyWithTyping(
          info.remoteJid,
          'Format waktu belum dikenali. Contoh yang bisa dipakai:\n• `!ingatkan 15 menit lagi cek jadwal`\n• `!ingatkan besok jam 08.00 bawa KTM`\n• `!ingatkan kamis jam 09.00 ujian`\n• `!ingatkan 25/12 jam 07.30 UAS`',
          info.raw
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
      await this.replyWithTyping(
        info.remoteJid,
        `⏰ Pengingat tersimpan!\n• Waktu: *${formatWibDateTime(rem.remindAtMs)}*\n• Pesan: ${rem.message}`,
        info.raw
      );
      return true;
    }

    // !reminder [hapus N]
    if (low === '!reminder' || low === '!reminders' || low.startsWith('!reminder ')) {
      const delMatch = text.match(/^!reminders?\s+(?:hapus|del|cancel)\s+(\S+)/i);
      if (delMatch) {
        const removed = this.reminderStore.cancelReminderForTarget(info.remoteJid, delMatch[1]);
        await this.replyWithTyping(
          info.remoteJid,
          removed
            ? `🗑️ Pengingat dibatalkan: "${removed.message}"`
            : `Pengingat nomor/ID \`${delMatch[1]}\` tidak ditemukan di chat ini.`,
          info.raw
        );
        return true;
      }

      const pending = this.reminderStore.listPendingForTarget(info.remoteJid);
      if (pending.length === 0) {
        await this.replyWithTyping(
          info.remoteJid,
          'Belum ada pengingat aktif di chat ini. Buat dengan `!ingatkan besok jam 08.00 ...`',
          info.raw
        );
        return true;
      }
      const lines = ['⏰ *Daftar Pengingat Aktif (Chat Ini):*'];
      pending.forEach((r, idx) => {
        lines.push(`${idx + 1}. *${formatWibDateTime(r.remindAtMs)}* — ${r.message}`);
      });
      lines.push('\nKetik `!reminder hapus <nomor>` untuk membatalkan.');
      await this.replyWithTyping(info.remoteJid, lines.join('\n'), info.raw);
      return true;
    }

    return false;
  }

  async handleAiQuestion(info, scope, rawText) {
    // Bersihkan prefix (!bot / !ai / !jadwal / !uas / !uts) & @mention nomor bot
    let cleanQuery = rawText.replace(/^!(?:bot|ai|jadwal|uas|uts)\s+/i, '').trim();
    cleanQuery = stripOwnMention(cleanQuery, Array.from(this.botPhones));
    if (!cleanQuery) {
      cleanQuery = 'Halo, ada yang bisa saya bantu?';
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
        await this.replyWithTyping(
          info.remoteJid,
          `⏰ Siap, pengingat sudah dicatat!\n• Waktu: *${formatWibDateTime(rem.remindAtMs)}*\n• Pesan: ${rem.message}`,
          info.raw
        );
        return;
      }
    }

    // Jika ada URL non-Cloudflare yang dipantau, lakukan live freshness check singkat saat ditanya jadwal
    if (/(jadwal|uts|uas|ruang|jam|sesi|kelas|mk|matkul)/i.test(cleanQuery)) {
      await this.scheduleManager.scanInboxOnce().catch(() => {});
    }

    const nowWibStr = formatWibDateTime(Date.now());
    const scheduleContext = this.scheduleManager.buildGroundedScheduleContext(cleanQuery);
    const pendingReminders = this.reminderStore.listPendingForTarget(info.remoteJid);
    const reminderContext =
      pendingReminders.length > 0
        ? pendingReminders
            .slice(0, 5)
            .map((r) => `- ${formatWibDateTime(r.remindAtMs)}: ${r.message}`)
            .join('\n')
        : 'Tidak ada reminder aktif.';

    // STRICT PRIVACY BOUNDARY:
    // Konteks bimbingan HANYA boleh disuntikkan jika scope adalah owner (DM 280 atau self-chat 5559)!
    let privateBimbinganBlock = '';
    if (this.isOwnerScope(scope) && this.sessionStore) {
      const active = this.sessionStore.getActiveSession();
      if (active) {
        privateBimbinganBlock = `\n[DATA PRIBADI BIMBINGAN TA — HANYA UNTUK OWNER]\nStatus sesi: ${active.status}, Seksi: ${active.targetSection || '-'}, Anggota: ${(active.addedMembers || []).join(', ') || '-'}, Dibuka: ${formatWibDateTime(active.openedAt)}\n`;
      }
    }

    // Memori & vibe grup "infoo" (aktif di grup infoo, grup testing bot wa, dan owner DM)
    let groupMemoryBlock = '';
    if (this.groupMemory) {
      const personaBlock = this.groupMemory.buildPersonaBlock();
      const archiveBlock = this.groupMemory.buildRelevantArchiveBlock(cleanQuery, { limit: 7 });
      groupMemoryBlock = [personaBlock, archiveBlock].filter(Boolean).join('\n\n');
    }

    const systemInstruction = [
      'Kamu adalah bot asisten AI WhatsApp di circle mahasiswa Semester 7 Prodi Informatika UMM (grup "infoo").',
      'Jawab dalam bahasa Indonesia santai, luwes, akrab, dan asik ala anak Informatika UMM Malang (boleh pakai sapaan santai seperti "rek", "ges", "bolo", "aman", "gas", "wkwk" secukupnya agar natural, tidak kaku/robotik, tapi tetap sopan, ringkas, dan jelas untuk format WhatsApp dengan *bold* seperlunya).',
      `Waktu saat ini: ${nowWibStr}.`,
      '',
      'ATURAN PENTING:',
      '- Jika ditanya jadwal/ruangan/jam suatu mata kuliah & kelas (contoh: "Pembelajaran Mesin A di ruang mana jam berapa?"), WAJIB gunakan data akurat dari blok DATABASE JADWAL di bawah.',
      '- Jangan mengarang nama ruangan, jam, atau tanggal jika tidak ada di database atau arsip! Jika belum ada data jadwal resminya, katakan jujur apa adanya.',
      '- Ingat: mata kuliah Semester 7 ditandai warna KUNING di jadwal, tetapi kamu tetap wajib bisa menjawab MK semester mana pun (putih/biru/oranye/hijau/kuning) jika ada di database.',
      '- Jika ditanya soal hal yang pernah dibahas di grup infoo (jam buka TU, link spreadsheet grup matkul, InfoKHS, tugas/modul, ultah anggota, obrolan sebelumnya), manfaatkan blok PROFIL & ARSIP GRUP "infoo" di bawah.',
      scope === 'public_group'
        ? '- PRIVASI KETAT: Kamu sedang berada di grup publik/teman. JANGAN PERNAH membahas atau menyebut info bimbingan pribadi Bu Nurhay.'
        : '- Kamu sedang berada di chat pribadi pemilik (Agus). Kamu boleh membantu soal jadwal UMM, info grup infoo, reminder pribadi, maupun status bimbingan TA.',
      '',
      groupMemoryBlock,
      '',
      '=== DATABASE JADWAL UMM TERBARU ===',
      scheduleContext,
      '',
      '=== REMINDER AKTIF CHAT INI ===',
      reminderContext,
      privateBimbinganBlock,
    ]
      .filter((s) => s !== null && s !== undefined)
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
      `[Pesan dari ${senderLabel}]\n${cleanQuery}`,
    ]
      .filter(Boolean)
      .join('\n');

    const aiRes = await this.geminiRouter.generate({
      task: 'chat',
      systemInstruction,
      prompt: userPrompt,
      temperature: 0.35,
      maxOutputTokens: 1536,
    });

    logger.info('AI Agent membalas', {
      remoteJid: info.remoteJid,
      scope,
      modelId: aiRes.modelId,
      latencyMs: aiRes.latencyMs,
      attemptedCount: aiRes.attemptedCount,
    });

    const { footerText, mentions } = this.buildReplyFooter(aiRes.modelId);
    await this.replyWithTyping(info.remoteJid, `${aiRes.text}${footerText}`, info.raw, mentions);
  }
}
