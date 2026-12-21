import fs from 'node:fs';
import path from 'node:path';

const LOG_DIR = path.resolve(process.cwd(), 'logs');

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
}

function formatTime(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3
  )}`;
}

function getLogFilePath(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return path.join(LOG_DIR, `bot-${stamp}.jsonl`);
}

function writeJsonLog(entry) {
  try {
    ensureLogDir();
    fs.appendFileSync(getLogFilePath(), JSON.stringify(entry) + '\n', 'utf-8');
  } catch {
    // Jangan sampai kegagalan menulis log menghentikan proses utama bot.
  }
}

function emit(level, message, meta = undefined) {
  const now = new Date();
  const time = formatTime(now);
  const tag = level.padEnd(5, ' ');
  const metaText = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
  console.log(`[${time}] [${tag}] ${message}${metaText}`);
  writeJsonLog({ ts: now.toISOString(), level, message, ...(meta !== undefined ? { meta } : {}) });
}

export const logger = {
  info: (msg, meta) => emit('INFO', msg, meta),
  warn: (msg, meta) => emit('WARN', msg, meta),
  error: (msg, meta) => emit('ERROR', msg, meta),
  list: (msg, meta) => emit('LIST', msg, meta),
  skip: (msg, meta) => emit('SKIP', msg, meta),
  test: (msg, meta) => emit('TEST', msg, meta),
};

export function beep(enabled = true, count = 1) {
  if (!enabled) return;
  for (let i = 0; i < count; i++) {
    process.stdout.write('\x07');
  }
}
