import { parseListMessage, buildUpdatedListText, findPresentTeamMembers } from './listParser.js';
import { logger, beep } from '../utils/logger.js';

function randomInRange([min, max]) {
  const lo = Math.max(0, Number(min) || 0);
  const hi = Math.max(lo, Number(max) || lo);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
}

export class AutoLister {
  constructor({ config, sessionStore, getTeam, sendText, sendPresence, markRead, onNotifyOwner, onSessionVerified }) {
    this.config = config;
    this.sessionStore = sessionStore;
    this.getTeam = getTeam || (() => this.config.team || []);
    this.sendText = sendText;
    this.sendPresence = sendPresence || (async () => {});
    this.markRead = markRead || (async () => {});
    this.onNotifyOwner = onNotifyOwner || (async () => {});
    this.onSessionVerified = onSessionVerified || (() => {});
    this.verifiedNotifiedSessionIds = new Set();
    this.pendingTimer = null;
    this.typingTimer = null;
    this.typingRefreshTimer = null;
    this.isTypingActive = false;
    this.pendingSessionId = null;
    this.watchTimer = null;
    this.isSending = false;
  }

  async stopTyping() {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
    if (this.typingRefreshTimer) {
      clearInterval(this.typingRefreshTimer);
      this.typingRefreshTimer = null;
    }
    if (this.isTypingActive) {
      this.isTypingActive = false;
      try {
        await this.sendPresence('paused');
      } catch {
        // Jangan biarkan error presence mengganggu alur utama.
      }
    }
  }

  cancelPending(reason = 'CANCELLED') {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
      this.pendingSessionId = null;
      logger.info(`Jadwal auto-list dibatalkan (${reason})`);
    }
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    void this.stopTyping();
  }

  scheduleAttempt({ isCorrection = false, triggerMsgKey = null } = {}) {
    const session = this.sessionStore.getActiveSession();
    if (!session) return;

    if (session.status === 'CLOSED') {
      logger.skip('Sesi sudah CLOSED, tidak dijadwalkan.');
      return;
    }

    if (!isCorrection && ['QUEUED', 'SUBMITTED', 'VERIFIED'].includes(session.status)) {
      return;
    }

    if (isCorrection) {
      const maxCorrect = this.config.rules?.maxAutoCorrect ?? 1;
      if (session.autoCorrectCount >= maxCorrect) {
        logger.warn(`Batas auto-koreksi tercapai (${maxCorrect}x). Tidak kirim ulang lagi.`);
        return;
      }
    }

    // Evaluasi awal dulu sebelum menunggu jitter — kalau kategori tidak cocok / full, langsung skip!
    const activeTeam = this.getActiveTeam(session);
    if (activeTeam.length === 0) {
      this.sessionStore.setStatus('VERIFIED');
      logger.skip('Semua anggota tim pada sesi ini sudah opt-out/dibatalkan.');
      return;
    }

    const parsed = parseListMessage(session.latestText);
    const preview = buildUpdatedListText(parsed, activeTeam, this.config.rules, {
      hardCapQuota: session.hardCapQuota,
    });

    if (!preview.ok) {
      this.sessionStore.setStatus('FILTERED_OUT', { filterReason: preview.skipReason });
      logger.skip(`Auto-list dilewati: ${preview.skipReason}`, preview.detail ? { detail: preview.detail } : undefined);
      return;
    }

    if (!preview.changed) {
      this.sessionStore.setStatus('VERIFIED');
      logger.info('Semua nama tim sudah ada di list!', { alreadyPresent: preview.alreadyPresent });
      return;
    }

    const jitterRange = isCorrection
      ? this.config.rules?.correctJitterMs || [2500, 4500]
      : this.config.rules?.jitterMs || [2500, 5000];
    const totalDelayMs = randomInRange(jitterRange);
    const simulateTyping = Boolean(this.config.rules?.simulateTyping) && !this.config.dryRun;
    const readDelayMs =
      simulateTyping && this.config.rules?.readDelayMs
        ? Math.min(randomInRange(this.config.rules.readDelayMs), Math.floor(totalDelayMs * 0.45))
        : 0;

    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
    }
    void this.stopTyping();

    this.pendingSessionId = session.id;
    this.sessionStore.setStatus('QUEUED');
    logger.list(
      isCorrection
        ? `Race condition terdeteksi! Menjadwalkan koreksi otomatis dalam ${totalDelayMs}ms${simulateTyping ? ' (+ simulasi mengetik)' : ''}...`
        : `List bimbingan valid terdeteksi! Menjadwalkan auto-list dalam ${totalDelayMs}ms${simulateTyping ? ' (+ simulasi mengetik)' : ''}...`,
      {
        section: preview.targetSection,
        willAdd: preview.addedMembers,
        alreadyPresent: preview.alreadyPresent,
      }
    );

    if (simulateTyping) {
      this.typingTimer = setTimeout(async () => {
        this.typingTimer = null;
        const current = this.sessionStore.getActiveSession();
        if (!current || current.id !== session.id || current.status !== 'QUEUED') return;

        if (this.config.rules?.markReadBeforeReply && triggerMsgKey) {
          try {
            await this.markRead(triggerMsgKey);
          } catch {
            // abaikan
          }
        }

        try {
          await this.sendPresence('composing');
          this.isTypingActive = true;
          logger.info('Status WA: sedang mengetik...');
        } catch {
          return;
        }

        // Refresh indikator "mengetik..." setiap 4 detik jika delay panjang
        this.typingRefreshTimer = setInterval(() => {
          if (!this.isTypingActive) return;
          void this.sendPresence('composing').catch(() => {});
        }, 4000);
      }, readDelayMs);
    }

    this.pendingTimer = setTimeout(() => {
      this.executeSend(session.id, isCorrection).catch((err) => {
        logger.error('Gagal mengeksekusi auto-list', { err: err.message });
      });
    }, totalDelayMs);
  }

  getActiveTeam(session) {
    const optedOut = new Set(session?.optOutMembers || []);
    return (this.getTeam() || []).filter((m) => !optedOut.has(m.display));
  }

  notifySessionVerifiedOnce(session) {
    if (!session?.id || this.verifiedNotifiedSessionIds.has(session.id)) return;
    this.verifiedNotifiedSessionIds.add(session.id);
    if (this.verifiedNotifiedSessionIds.size > 100) {
      const oldest = this.verifiedNotifiedSessionIds.values().next().value;
      if (oldest !== undefined) this.verifiedNotifiedSessionIds.delete(oldest);
    }
    try {
      this.onSessionVerified(session);
    } catch (err) {
      logger.warn('Error pada callback onSessionVerified', { err: err.message });
    }
  }

  async executeSend(expectedSessionId, isCorrection = false) {
    this.pendingTimer = null;
    this.pendingSessionId = null;

    if (this.isSending) return;
    const session = this.sessionStore.getActiveSession();
    if (!session || session.id !== expectedSessionId) {
      await this.stopTyping();
      return;
    }
    if (session.status === 'CLOSED') {
      await this.stopTyping();
      logger.skip('Sesi ditutup tepat sebelum pengiriman. Batal kirim.');
      return;
    }

    const activeTeam = this.getActiveTeam(session);
    if (activeTeam.length === 0) {
      await this.stopTyping();
      this.sessionStore.setStatus('VERIFIED');
      logger.skip('Re-check: semua anggota tim sudah opt-out, batal kirim.');
      return;
    }

    // RE-CHECK snapshot terbaru untuk menghindari menimpa mahasiswa yang kirim selama jeda!
    const parsed = parseListMessage(session.latestText);
    const result = buildUpdatedListText(parsed, activeTeam, this.config.rules, {
      hardCapQuota: session.hardCapQuota,
    });

    if (!result.ok) {
      await this.stopTyping();
      this.sessionStore.setStatus('FILTERED_OUT', { filterReason: result.skipReason });
      logger.skip(`Re-check gagal, batal kirim: ${result.skipReason}`, result.detail ? { detail: result.detail } : undefined);
      return;
    }

    if (!result.changed) {
      await this.stopTyping();
      this.sessionStore.setStatus('VERIFIED');
      logger.info('Re-check: semua nama tim sudah masuk, tidak perlu kirim ulang.');
      return;
    }

    if (this.config.dryRun) {
      logger.test('=== DRY-RUN: DRAFT PESAN YANG AKAN DIKIRIM ===');
      console.log(result.outputText);
      logger.test('=== AKHIR DRAFT ===', {
        section: result.targetSection,
        addedMembers: result.addedMembers,
        isCorrection,
      });
      this.sessionStore.setStatus('SUBMITTED', {
        submittedAt: Date.now(),
        targetSection: result.targetSection,
        addedMembers: result.addedMembers,
        autoCorrectCount: session.autoCorrectCount + (isCorrection ? 1 : 0),
        lastSenderWasSelf: true,
      });
      beep(this.config.rules?.beepsOnAction, 1);
      return;
    }

    this.isSending = true;
    try {
      await this.stopTyping();
      const sent = await this.sendText(result.outputText);
      const sentMsgId = sent?.key?.id || '';
      const updatedParsed = parseListMessage(result.outputText);

      this.sessionStore.updateSnapshot({
        msgId: sentMsgId,
        text: result.outputText,
        parsed: updatedParsed,
        fromSelf: true,
        force: true,
      });

      this.sessionStore.setStatus('SUBMITTED', {
        submittedAt: Date.now(),
        submittedMsgId: sentMsgId,
        targetSection: result.targetSection,
        addedMembers: result.addedMembers,
        autoCorrectCount: session.autoCorrectCount + (isCorrection ? 1 : 0),
      });

      logger.list(
        isCorrection ? 'Koreksi list berhasil terkirim!' : 'Auto-list berhasil terkirim!',
        {
          section: result.targetSection,
          addedMembers: result.addedMembers,
          remainingSlotsAfter:
            result.remainingSlotsAfter === Infinity ? 'unlimited' : result.remainingSlotsAfter,
        }
      );
      beep(this.config.rules?.beepsOnAction, 2);

      void this.onNotifyOwner(
        `✅ *${isCorrection ? 'Koreksi Auto-List' : 'Auto-List Bimbingan'} Terkirim!*\n` +
          `• Sesi: ${result.targetSection || 'utama'}\n` +
          `• Ditambahkan: ${result.addedMembers.join(', ')}\n` +
          `• Sisa kuota: ${result.remainingSlotsAfter === Infinity ? 'bebas' : result.remainingSlotsAfter}`
      ).catch(() => {});

      this.startPostSendWatch(session.id);
    } finally {
      await this.stopTyping();
      this.isSending = false;
    }
  }

  startPostSendWatch(sessionId) {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    const watchMs = (this.config.rules?.postSendWatchSeconds ?? 15) * 1000;
    this.watchTimer = setTimeout(() => {
      const session = this.sessionStore.getActiveSession();
      if (session && session.id === sessionId && session.status === 'SUBMITTED') {
        this.sessionStore.setStatus('VERIFIED');
        logger.info('Sesi terverifikasi aman (tidak ada overwrite selama masa pantau).');
        this.notifySessionVerifiedOnce(session);
      }
      this.watchTimer = null;
    }, watchMs);
  }

  handleIncomingListUpdate({
    msgId,
    text,
    parsed,
    fromSelf = false,
    isOfficialLecturer = false,
    isTrustedEditor = false,
    senderName = '',
    triggerMsgKey = null,
  }) {
    const session = this.sessionStore.getActiveSession();
    if (!session || session.status === 'CLOSED') return;

    const trustedEdit = Boolean(fromSelf || isTrustedEditor || isOfficialLecturer);
    const optedOut = new Set(session.optOutMembers || []);
    const previouslyAdded = (session.addedMembers || []).filter((name) => !optedOut.has(name));
    const presentNow = findPresentTeamMembers(parsed, this.getTeam());
    const missingNow = previouslyAdded.filter((name) => !presentNow.has(name));

    this.sessionStore.updateSnapshot({
      msgId,
      text,
      parsed,
      fromSelf,
      force: trustedEdit,
    });

    if (fromSelf) {
      if ((session.status === 'SUBMITTED' || session.status === 'VERIFIED') && missingNow.length > 0) {
        this.sessionStore.addOptOutMembers(missingNow);
        logger.info('Edit manual oleh bot/self menghapus nama dari list (dicatat opt-out, tidak ditambah ulang).', {
          removed: missingNow,
        });
      }
      const activeTeam = this.getActiveTeam(session);
      const allActivePresent = activeTeam.every((m) => presentNow.has(m.display));
      if (allActivePresent) {
        this.sessionStore.setStatus('VERIFIED');
      }
      return;
    }

    // Jika sedang menunggu jitter (QUEUED), biarkan timer memakai snapshot terbaru yang baru disimpan
    if (session.status === 'QUEUED') {
      logger.info('Snapshot list diperbarui selama jeda antrean (akan di-merge otomatis sebelum kirim).');
      return;
    }

    // Jika sudah kirim (SUBMITTED / VERIFIED), evaluasi dengan Opsi 2 (Gabungan Pintar):
    // 1) Edit dari owner (280/5559), tim (Vinito/Richa), atau dosen -> selalu dianggap sengaja (opt-out)
    // 2) Hanya auto-koreksi saat status SUBMITTED & dalam jendela waktu (default 30 detik)
    // 3) Jika hanya sebagian nama tim yang hilang (bukan semua yang baru ditambahkan) -> dianggap hapus sengaja!
    if (session.status === 'SUBMITTED' || session.status === 'VERIFIED') {
      if (missingNow.length === 0) {
        if (session.status === 'SUBMITTED') {
          this.sessionStore.setStatus('VERIFIED');
          logger.info('Nama tim tetap aman di update list mahasiswa lain!', {
            presentNow: Array.from(presentNow),
          });
          this.notifySessionVerifiedOnce(session);
        }
        return;
      }

      const who = senderName || (isOfficialLecturer ? 'Dosen' : 'pengirim');

      // Aturan 1: Pengirim adalah owner (280), anggota tim (Vinito/Richa/titipan), atau dosen
      if (trustedEdit) {
        this.sessionStore.addOptOutMembers(missingNow);
        this.sessionStore.setStatus('VERIFIED');
        this.notifySessionVerifiedOnce(session);
        logger.info('Nama dihapus oleh owner/tim/dosen — dicatat opt-out, TIDAK ditambahkan ulang.', {
          sender: who,
          removed: missingNow,
        });
        void this.onNotifyOwner(
          `ℹ️ *Edit List Bimbingan (${who}):*\n` +
            `• Nama dihapus: *${missingNow.join(', ')}*\n` +
            `• Status: dicatat batal (bot tidak menambahkan ulang).`
        ).catch(() => {});
        return;
      }

      // Aturan 2: Sudah VERIFIED atau melewati jendela waktu race condition (default 30 detik)
      const windowSec = this.config.rules?.overwriteWindowSeconds ?? 30;
      const elapsedSec = session.submittedAt ? (Date.now() - session.submittedAt) / 1000 : Infinity;
      const outsideRaceWindow = session.status === 'VERIFIED' || elapsedSec > windowSec;

      if (outsideRaceWindow) {
        this.sessionStore.updateSnapshot({ msgId, text, parsed, fromSelf: false, force: true });
        this.sessionStore.addOptOutMembers(missingNow);
        this.sessionStore.setStatus('VERIFIED');
        logger.warn('Nama hilang di luar jendela race condition — dianggap hapus sengaja, TIDAK ditambah ulang.', {
          sender: who,
          removed: missingNow,
          elapsedSec: Number.isFinite(elapsedSec) ? Math.round(elapsedSec) : null,
          windowSec,
        });
        beep(this.config.rules?.beepsOnAction, 1);
        void this.onNotifyOwner(
          `ℹ️ *Perubahan List Bimbingan (Lewat Batas Pantau ${windowSec} dtk):*\n` +
            `• Nama dihapus: *${missingNow.join(', ')}* (oleh ${who})\n` +
            `• Bot *tidak* menambahkan ulang agar aman dari penalti batal hadir.`
        ).catch(() => {});
        return;
      }

      // Aturan 3: Hanya sebagian nama yang baru bot tambahkan hilang (mis. Agus & Richa masih ada, cuma Vinito hilang)
      const requireAllMissing = this.config.rules?.onlyAutoCorrectWhenAllAddedMissing !== false;
      const isPartialRemoval =
        requireAllMissing && previouslyAdded.length > 1 && missingNow.length < previouslyAdded.length;

      if (isPartialRemoval) {
        const stillPresent = previouslyAdded.filter((name) => presentNow.has(name));
        this.sessionStore.updateSnapshot({ msgId, text, parsed, fromSelf: false, force: true });
        this.sessionStore.addOptOutMembers(missingNow);
        this.sessionStore.setStatus('VERIFIED');
        logger.warn('Hanya sebagian nama tim yang hilang — dianggap hapus sengaja, TIDAK ditambah ulang.', {
          sender: who,
          removed: missingNow,
          stillPresent,
        });
        beep(this.config.rules?.beepsOnAction, 1);
        void this.onNotifyOwner(
          `ℹ️ *Edit Sebagian List Bimbingan:*\n` +
            `• Nama dihapus: *${missingNow.join(', ')}* (masih ada: ${stillPresent.join(', ')})\n` +
            `• Pengirim: ${who}\n` +
            `• Dianggap hapus sengaja — bot *tidak* menambahkan ulang.`
        ).catch(() => {});
        return;
      }

      // Lolos semua 3 pengaman -> Race condition sejati dalam <= 30 detik & semua nama yang baru ditambah hilang serentak!
      logger.warn('OVERWRITE RACE CONDITION TERDETEKSI! Semua nama yang baru ditambah hilang serentak:', {
        sender: who,
        missingNow,
        elapsedSec: Math.round(elapsedSec * 10) / 10,
      });
      // Paksa update snapshot ke pesan terbaru mahasiswa yang menimpa,
      // agar koreksi menggabungkan nama mereka (bukan kembali memakai snapshot lama kita).
      this.sessionStore.updateSnapshot({
        msgId,
        text,
        parsed,
        fromSelf: false,
        force: true,
      });
      beep(this.config.rules?.beepsOnAction, 3);
      this.sessionStore.setStatus('OVERWRITTEN');

      void this.onNotifyOwner(
        `⚠️ *OVERWRITE TERDETEKSI di List Bimbingan (${Math.round(elapsedSec)} dtk setelah kirim)!*\n` +
          `• Nama yang ketimpa: ${missingNow.join(', ')} (oleh ${who})\n` +
          `• Auto-koreksi: ${this.config.rules?.allowAutoCorrectOverwrite ? 'dijadwalkan' : 'nonaktif'}`
      ).catch(() => {});

      if (this.config.rules?.allowAutoCorrectOverwrite) {
        this.scheduleAttempt({ isCorrection: true, triggerMsgKey });
      }
    }
  }
}
