import { parseListMessage, buildUpdatedListText, findPresentTeamMembers } from './listParser.js';
import { logger, beep } from '../utils/logger.js';

function randomInRange([min, max]) {
  const lo = Math.max(0, Number(min) || 0);
  const hi = Math.max(lo, Number(max) || lo);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
}

export class AutoLister {
  constructor({ config, sessionStore, sendText, sendPresence, markRead }) {
    this.config = config;
    this.sessionStore = sessionStore;
    this.sendText = sendText;
    this.sendPresence = sendPresence || (async () => {});
    this.markRead = markRead || (async () => {});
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
    const parsed = parseListMessage(session.latestText);
    const preview = buildUpdatedListText(parsed, this.config.team, this.config.rules, {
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

    // RE-CHECK snapshot terbaru untuk menghindari menimpa mahasiswa yang kirim selama jeda!
    const parsed = parseListMessage(session.latestText);
    const result = buildUpdatedListText(parsed, this.config.team, this.config.rules, {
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
    triggerMsgKey = null,
  }) {
    const session = this.sessionStore.getActiveSession();
    if (!session || session.status === 'CLOSED') return;

    this.sessionStore.updateSnapshot({
      msgId,
      text,
      parsed,
      fromSelf,
      force: isOfficialLecturer,
    });

    if (fromSelf) {
      const present = findPresentTeamMembers(parsed, this.config.team);
      if (present.size === this.config.team.length) {
        this.sessionStore.setStatus('VERIFIED');
      }
      return;
    }

    // Jika sedang menunggu jitter (QUEUED), biarkan timer memakai snapshot terbaru yang baru disimpan
    if (session.status === 'QUEUED') {
      logger.info('Snapshot list diperbarui selama jeda antrean (akan di-merge otomatis sebelum kirim).');
      return;
    }

    // Jika baru saja kirim (SUBMITTED / VERIFIED), cek apakah nama anggota tim kita hilang / ketimpa!
    if (session.status === 'SUBMITTED' || session.status === 'VERIFIED') {
      const presentNow = findPresentTeamMembers(parsed, this.config.team);
      const previouslyAdded = session.addedMembers || [];
      const missingNow = previouslyAdded.filter((name) => !presentNow.has(name));

      if (missingNow.length > 0 && !isOfficialLecturer) {
        logger.warn('OVERWRITE TERDETEKSI! Ada nama yang hilang di pesan terbaru:', {
          missingNow,
          presentNow: Array.from(presentNow),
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

        if (this.config.rules?.allowAutoCorrectOverwrite) {
          this.scheduleAttempt({ isCorrection: true, triggerMsgKey });
        }
      } else if (missingNow.length === 0 && session.status === 'SUBMITTED') {
        this.sessionStore.setStatus('VERIFIED');
        logger.info('Nama tim tetap aman di update list mahasiswa lain!', {
          presentNow: Array.from(presentNow),
        });
      }
    }
  }
}
