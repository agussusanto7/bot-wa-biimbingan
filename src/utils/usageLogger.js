import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_USAGE_LOG_PATH = path.resolve(process.cwd(), 'logs', 'log.txt');
const ENTRY_SEPARATOR = '------------------------------------------------------------';

function formatWibStamp(ms = Date.now()) {
  const d = new Date(ms);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(d)) {
    map[part.type] = part.value;
  }
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} WIB`;
}

function cleanOneLine(str = '', maxLen = 220) {
  return String(str || '')
    .replace(/\r?\n+/g, ' / ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export class UsageLogger {
  constructor(filePath = DEFAULT_USAGE_LOG_PATH) {
    this.filePath = filePath;
  }

  ensureDir() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  log({
    timestampMs = Date.now(),
    chatName = '',
    remoteJid = '',
    scope = '',
    userName = '',
    phone = '',
    senderJid = '',
    action = 'CHAT',
    modelId = '',
    latencyMs = null,
    inputText = '',
    replyText = '',
  }) {
    try {
      this.ensureDir();
      const stamp = formatWibStamp(timestampMs);
      const chatLabel = chatName ? `${chatName} (${remoteJid})` : remoteJid || '-';
      const modelInfo = modelId
        ? ` | Model: ${modelId}${Number.isFinite(latencyMs) ? ` (${latencyMs}ms)` : ''}`
        : '';

      const block = [
        `[${stamp}] [${scope || '-'}]`,
        `  Chat  : ${chatLabel}`,
        `  User  : ${userName || '-'} | Nomor: ${phone || '-'} | JID: ${senderJid || '-'}`,
        `  Aksi  : ${action}${modelInfo}`,
        `  Pesan : ${cleanOneLine(inputText, 240) || '-'}`,
        `  Balas : ${cleanOneLine(replyText, 240) || '-'}`,
        ENTRY_SEPARATOR,
      ].join('\n');

      fs.appendFileSync(this.filePath, block + '\n', 'utf-8');
      return block;
    } catch {
      return '';
    }
  }

  readRecent(limit = 5) {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const raw = fs.readFileSync(this.filePath, 'utf-8').trim();
      if (!raw) return [];
      const blocks = raw
        .split(ENTRY_SEPARATOR)
        .map((b) => b.trim())
        .filter(Boolean);
      return blocks.slice(-Math.max(1, Math.min(20, limit)));
    } catch {
      return [];
    }
  }
}
