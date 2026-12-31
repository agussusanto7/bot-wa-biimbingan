import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  Browsers,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { logger } from '../utils/logger.js';
import { normalizeJid } from './messageUtils.js';

const AUTH_DIR = path.resolve(process.cwd(), 'auth_info');

function createSimpleCache(maxEntries = 1000, ttlMs = 30 * 60 * 1000) {
  const store = new Map();
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      if (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    del(key) {
      store.delete(key);
    },
    flushAll() {
      store.clear();
    },
  };
}

// Cache bersama agar retry counter & metadata grup tidak hilang saat reconnect
const msgRetryCounterCache = createSimpleCache(1000, 15 * 60 * 1000);
const groupMetadataCache = createSimpleCache(100, 60 * 60 * 1000);
const recentMessagesCache = createSimpleCache(300, 60 * 60 * 1000);

function msgCacheKey(key = {}) {
  return `${normalizeJid(key.remoteJid || '')}:${key.id || ''}:${key.fromMe ? 'me' : 'them'}`;
}

function msgCacheFallbackKey(key = {}) {
  return `${normalizeJid(key.remoteJid || '')}:${key.id || ''}`;
}

export function rememberMessage(msg) {
  if (!msg?.key?.id || !msg?.message) return;
  recentMessagesCache.set(msgCacheKey(msg.key), msg.message);
  recentMessagesCache.set(msgCacheFallbackKey(msg.key), msg.message);
}

export function cacheGroupMetadata(meta) {
  if (!meta?.id) return;
  groupMetadataCache.set(normalizeJid(meta.id), meta);
}

export async function createWhatsAppClient({ config, onReady, onMessages, onMessagesUpdate }) {
  let currentSock = null;
  let shouldReconnect = true;
  let reconnectTimer = null;
  let hasConnectedOnce = false;
  let lastDisconnectMeta = null;

  async function startSocket() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
      logger.info(`Menggunakan protokol WA Web v${version.join('.')}`);
    } catch (err) {
      logger.warn('Gagal mengambil versi terbaru WA Web, memakai default Baileys.', {
        err: err.message,
      });
    }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.windows('Desktop'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      msgRetryCounterCache,
      maxMsgRetryCount: 5,
      retryRequestDelayMs: 500,
      shouldIgnoreJid: (jid) => jid === 'status@broadcast' || jid?.endsWith('@newsletter'),
      cachedGroupMetadata: async (jid) => groupMetadataCache.get(normalizeJid(jid)),
      getMessage: async (key) =>
        recentMessagesCache.get(msgCacheKey(key)) || recentMessagesCache.get(msgCacheFallbackKey(key)),
    });

    currentSock = sock;
    let pairingRequested = false;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('groups.update', (updates) => {
      for (const upd of updates || []) {
        if (!upd?.id) continue;
        const existing = groupMetadataCache.get(normalizeJid(upd.id));
        if (existing) {
          groupMetadataCache.set(normalizeJid(upd.id), { ...existing, ...upd });
        }
      }
    });

    sock.ev.on('group-participants.update', ({ id }) => {
      if (!id) return;
      groupMetadataCache.del(normalizeJid(id));
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (config.usePairingCode && config.pairingPhoneNumber && !state.creds.registered) {
          if (!pairingRequested) {
            pairingRequested = true;
            try {
              const cleanNumber = String(config.pairingPhoneNumber).replace(/\D/g, '');
              const code = await sock.requestPairingCode(cleanNumber);
              logger.info(`PAIRING CODE WA Utama: ${code}`);
              logger.info('Buka WA HP -> Perangkat Tertaut -> Tautkan dengan nomor telepon.');
            } catch (err) {
              logger.error('Gagal meminta pairing code', { err: err.message });
            }
          }
        } else {
          logger.info('Scan QR berikut dengan WA Utama (Perangkat Tertaut -> Tautkan Perangkat):');
          qrcode.generate(qr, { small: true });
        }
      }

      if (connection === 'open') {
        const meJid = normalizeJid(sock.user?.id || '');
        logger.info('Terhubung ke WhatsApp!', { me: meJid, name: sock.user?.name || '' });
        const connMeta = {
          isReconnect: hasConnectedOnce,
          lastDisconnect: lastDisconnectMeta,
        };
        hasConnectedOnce = true;
        lastDisconnectMeta = null;
        if (onReady) {
          try {
            await onReady(sock, connMeta);
          } catch (err) {
            logger.error('Error di handler onReady', { err: err.message });
          }
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const reason = lastDisconnect?.error?.message || 'unknown';
        lastDisconnectMeta = { atMs: Date.now(), statusCode, reason };
        logger.warn('Koneksi WhatsApp tertutup.', {
          statusCode,
          reason,
        });

        if (isLoggedOut) {
          logger.error(
            'Sesi WA logout. Hapus folder auth_info/ lalu jalankan ulang untuk scan QR kembali.'
          );
          shouldReconnect = false;
          return;
        }

        if (shouldReconnect) {
          const scheduleRetry = (delayMs = 3000) => {
            logger.info(`Mencoba reconnect dalam ${Math.round(delayMs / 1000)} detik...`);
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              if (!shouldReconnect) return;
              startSocket().catch((err) => {
                logger.error('Reconnect gagal, menjadwalkan ulang...', { err: err.message });
                if (shouldReconnect) scheduleRetry(5000);
              });
            }, delayMs);
          };
          scheduleRetry(3000);
        }
      }
    });

    if (onMessages) {
      sock.ev.on('messages.upsert', async (event) => {
        try {
          await onMessages(sock, event);
        } catch (err) {
          logger.error('Error memproses messages.upsert', { err: err.message });
        }
      });
    }

    if (onMessagesUpdate) {
      sock.ev.on('messages.update', async (updates) => {
        try {
          await onMessagesUpdate(sock, updates);
        } catch (err) {
          logger.error('Error memproses messages.update', { err: err.message });
        }
      });
    }

    return sock;
  }

  await startSocket();

  return {
    get sock() {
      return currentSock;
    },
    stop: () => {
      shouldReconnect = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        currentSock?.end(undefined);
      } catch {
        // ignore
      }
    },
  };
}

export async function downloadMediaBuffer(msg, sock) {
  return downloadMediaMessage(
    msg,
    'buffer',
    {},
    {
      logger: pino({ level: 'silent' }),
      reuploadRequest: sock?.updateMediaMessage,
    }
  );
}

export function matchGroupFromList(groups, groupConfig) {
  if (!groupConfig) return null;
  if (groupConfig.jid) {
    const exact = groups.find((g) => normalizeJid(g.id) === normalizeJid(groupConfig.jid));
    if (exact) return exact;
  }

  const target = (groupConfig.nameMatch || '').trim().toLowerCase();
  if (!target) return null;

  return (
    groups.find((g) => (g.subject || '').trim().toLowerCase() === target) ||
    groups.find((g) => (g.subject || '').toLowerCase().includes(target)) ||
    null
  );
}

export async function listAllGroups(sock) {
  const groups = await sock.groupFetchAllParticipating();
  return Object.values(groups).sort((a, b) => (a.subject || '').localeCompare(b.subject || ''));
}

export async function resolveTargetGroup(sock, groupConfig, preloadedGroups = null) {
  const groups = preloadedGroups || (await listAllGroups(sock));
  for (const g of groups) {
    cacheGroupMetadata(g);
  }
  return matchGroupFromList(groups, groupConfig);
}
