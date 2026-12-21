import { loadConfig, getActiveGroupConfig, getActiveSenderConfig } from './config.js';
import {
  createWhatsAppClient,
  listAllGroups,
  resolveTargetGroup,
  rememberMessage,
} from './wa/client.js';
import { extractMessageInfo, normalizeJid } from './wa/messageUtils.js';
import { classifyMessage } from './engine/classifier.js';
import { parseListMessage } from './engine/listParser.js';
import { SessionStore } from './engine/sessionStore.js';
import { AutoLister } from './engine/autoLister.js';
import { logger, beep } from './utils/logger.js';

const LIST_GROUPS_ONLY = process.argv.includes('--list-groups');

function isTriggerSender(info, senderConfig, participantMeta = null) {
  if (senderConfig.allowAnySenderInTest) {
    return true;
  }

  const allowedJids = (senderConfig.jids || []).map(normalizeJid).filter(Boolean);
  if (allowedJids.length > 0 && allowedJids.includes(info.participant)) {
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
  const isTestMode = config.mode === 'TEST';

  logger.info('=== BOT WA BIMBINGAN STARTED ===', {
    mode: config.mode,
    dryRun: config.dryRun,
    targetGroup: groupConfig.jid || groupConfig.nameMatch,
    team: config.team.map((m) => m.display),
  });

  const sessionStore = new SessionStore();
  let activeSock = null;
  let targetGroupJid = groupConfig.jid ? normalizeJid(groupConfig.jid) : null;
  let participantMap = new Map();

  const autoLister = new AutoLister({
    config,
    sessionStore,
    sendText: async (text) => {
      if (!activeSock || !targetGroupJid) {
        throw new Error('Socket WA atau targetGroupJid belum siap.');
      }
      const sent = await activeSock.sendMessage(targetGroupJid, { text });
      rememberMessage(sent);
      return sent;
    },
    sendPresence: async (presence) => {
      if (!activeSock || !targetGroupJid) return;
      await activeSock.sendPresenceUpdate(presence, targetGroupJid);
    },
    markRead: async (msgKey) => {
      if (!activeSock || !msgKey) return;
      await activeSock.readMessages([msgKey]);
    },
  });

  const client = await createWhatsAppClient({
    config,
    onReady: async (sock) => {
      activeSock = sock;

      if (LIST_GROUPS_ONLY) {
        const groups = await listAllGroups(sock);
        console.log('\n=== DAFTAR GRUP WA ===');
        for (const g of groups) {
          console.log(`- ${g.subject} | JID: ${g.id} | Anggota: ${g.participants?.length || 0}`);
        }
        console.log('======================\n');
        client.stop();
        process.exit(0);
      }

      const group = await resolveTargetGroup(sock, groupConfig);
      if (!group) {
        logger.error(
          `Grup target tidak ditemukan ("${groupConfig.jid || groupConfig.nameMatch}"). Jalankan "npm run list-groups" untuk melihat JID grup.`
        );
        return;
      }

      targetGroupJid = normalizeJid(group.id);
      participantMap = buildParticipantMap(group);

      logger.info(`Grup target terkunci: "${group.subject}"`, {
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

      logger.info(
        config.dryRun
          ? 'Bot SIAP (DRY-RUN: hanya mencetak draft di terminal, belum kirim pesan).'
          : 'Bot SIAP (FULL AUTO LIVE: akan otomatis mengirim list saat jadwal valid masuk!).'
      );
    },

    onMessages: async (sock, { messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      if (!targetGroupJid) return;

      for (const msg of messages || []) {
        rememberMessage(msg);
        const info = extractMessageInfo(msg);
        if (!info) continue;
        if (info.remoteJid !== targetGroupJid) continue;

        // Proteksi pesan lama (mis. saat reconnect)
        const ageSec = (Date.now() - info.timestampMs) / 1000;
        const maxAge = config.rules?.maxMessageAgeSeconds ?? 120;
        if (ageSec > maxAge) {
          logger.skip(`Abaikan pesan lama (${Math.round(ageSec)}s)`, { id: info.id });
          continue;
        }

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

        const participantMeta = participantMap.get(info.participant) || null;
        const allowedTrigger = info.fromMe
          ? false
          : isTriggerSender(info, senderConfig, participantMeta);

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
            }
          }
          continue;
        }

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
            logger.list('=== PEMBUKA LIST BIMBINGAN TERDETEKSI ===', {
              sender: info.pushName || info.participant,
              sections: decision.parsed.sections.map((s) => ({
                title: s.title || 'utama',
                quota: s.effectiveQuota === null ? 'unlimited' : s.effectiveQuota,
                remaining: s.remainingSlots === Infinity ? 'unlimited' : s.remainingSlots,
              })),
            });

            sessionStore.openSession({
              msgId: info.id,
              parsed: decision.parsed,
              timestampMs: info.timestampMs,
              senderJid: info.participant,
            });
            autoLister.scheduleAttempt({ isCorrection: false, triggerMsgKey: msg.key });
            break;
          }

          case 'LIST_UPDATE':
          case 'LECTURER_LIST_UPDATE': {
            const isOfficial = decision.type === 'LECTURER_LIST_UPDATE';
            logger.info(
              isOfficial
                ? 'Dosen mengirim update/koreksi list resmi.'
                : `Update list dari ${info.pushName || info.participant}`,
              {
                filledSlots: decision.parsed.sections.reduce((n, s) => n + s.filledCount, 0),
              }
            );
            autoLister.handleIncomingListUpdate({
              msgId: info.id,
              text: info.text,
              parsed: decision.parsed,
              fromSelf: false,
              isOfficialLecturer: isOfficial,
              triggerMsgKey: msg.key,
            });
            break;
          }

          case 'STOP_AT_NUMBER': {
            const active = sessionStore.getActiveSession();
            if (active && active.status !== 'CLOSED') {
              active.hardCapQuota = decision.stopAtNumber;
              sessionStore.save();
              logger.warn(`Batas kuota diperbarui dosen: Stop di nomor ${decision.stopAtNumber}.`);
            }
            break;
          }

          case 'CLOSE_SESSION': {
            autoLister.cancelPending(decision.reason);
            sessionStore.closeSession(decision.reason);
            logger.warn(`Sesi ditutup oleh pengirim (${decision.reason}).`, {
              preview: info.text.slice(0, 120),
            });
            break;
          }

          case 'IMPORTANT_INFO': {
            logger.warn(`INFO PENTING [${decision.reason}] dari ${info.pushName || info.participant}:`, {
              text: info.text.slice(0, 220),
            });
            beep(config.rules?.beepsOnAction, 1);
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
    },

    onMessagesUpdate: async (sock, updates) => {
      if (!targetGroupJid) return;
      for (const upd of updates || []) {
        if (normalizeJid(upd?.key?.remoteJid || '') !== targetGroupJid) continue;
        // Jika dosen mengedit pesan pembuka (editedMessage lewat update event), log agar terlihat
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
