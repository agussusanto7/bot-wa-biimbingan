import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../utils/logger.js';

const DEFAULT_REMINDERS_PATH = path.resolve(process.cwd(), 'data', 'reminders.json');

const DAY_INDEX = {
  minggu: 0,
  ahad: 0,
  senin: 1,
  selasa: 2,
  rabu: 3,
  kamis: 4,
  jumat: 5,
  "jum'at": 5,
  sabtu: 6,
};

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function formatWibDateTime(ms) {
  const d = new Date(ms);
  return d.toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }) + ' WIB';
}

function getWibParts(date = new Date()) {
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
  for (const part of fmt.formatToParts(date)) {
    map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

function makeWibMs(year, month, day, hour, minute) {
  const pad = (n) => String(n).padStart(2, '0');
  const iso = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+07:00`;
  return Date.parse(iso);
}

/**
 * Parser waktu reminder bahasa Indonesia (WIB / Asia/Jakarta):
 * - "10 menit lagi bawa berkas"
 * - "2 jam lagi cek jadwal"
 * - "besok jam 08.00 bawa revisi bab 3"
 * - "lusa 14:30 kumpul"
 * - "kamis jam 09.00 bimbingan"
 * - "jam 19.30 rapat"
 * - "25/12 jam 08.00 UAS"
 */
export function parseIndonesianReminder(rawInput = '', nowMs = Date.now()) {
  const text = String(rawInput || '').trim();
  if (!text) return null;

  // 1) Relatif: "15 menit lagi ..." / "2 jam lagi ..."
  const relMatch = text.match(/^(\d{1,3})\s*(menit|mnt|jam|hari)\s*(?:lagi)?\s+(.+)$/i);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const message = relMatch[3].trim();
    const mult =
      unit.startsWith('m') ? 60_000 : unit.startsWith('j') ? 3_600_000 : 86_400_000;
    return { remindAtMs: nowMs + qty * mult, message };
  }

  const nowWib = getWibParts(new Date(nowMs));

  // 2) Tanggal eksplisit: "25/12 jam 08.00 ..." atau "2026-12-25 08:00 ..."
  const isoDateMatch = text.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})\s+(?:jam\s+|pkl\.?\s*)?(\d{1,2})[:.](\d{2})\s+(.+)$/i
  );
  if (isoDateMatch) {
    const remindAtMs = makeWibMs(
      Number(isoDateMatch[1]),
      Number(isoDateMatch[2]),
      Number(isoDateMatch[3]),
      Number(isoDateMatch[4]),
      Number(isoDateMatch[5])
    );
    return { remindAtMs, message: isoDateMatch[6].trim() };
  }

  const dmyMatch = text.match(
    /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s+(?:jam\s+|pkl\.?\s*)?(\d{1,2})[:.](\d{2})\s+(.+)$/i
  );
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    let year = dmyMatch[3] ? Number(dmyMatch[3]) : nowWib.year;
    if (year < 100) year += 2000;
    let remindAtMs = makeWibMs(year, month, day, Number(dmyMatch[4]), Number(dmyMatch[5]));
    if (!dmyMatch[3] && remindAtMs <= nowMs) {
      remindAtMs = makeWibMs(year + 1, month, day, Number(dmyMatch[4]), Number(dmyMatch[5]));
    }
    return { remindAtMs, message: dmyMatch[6].trim() };
  }

  // 3) Hari relatif: "hari ini / besok / lusa [jam] HH.MM <pesan>"
  const relDayMatch = text.match(
    /^(hari\s+ini|besok|lusa)\s+(?:jam\s+|pkl\.?\s*)?(\d{1,2})(?:[:.](\d{2}))?\s*(?:wib)?\s+(.+)$/i
  );
  if (relDayMatch) {
    const kw = relDayMatch[1].toLowerCase().replace(/\s+/g, ' ');
    const offsetDays = kw === 'hari ini' ? 0 : kw === 'besok' ? 1 : 2;
    const hour = Number(relDayMatch[2]);
    const minute = relDayMatch[3] ? Number(relDayMatch[3]) : 0;
    if (hour <= 23 && minute <= 59) {
      const baseMidnight = makeWibMs(nowWib.year, nowWib.month, nowWib.day, 0, 0);
      const targetDate = new Date(baseMidnight + offsetDays * 86_400_000);
      const tp = getWibParts(targetDate);
      const remindAtMs = makeWibMs(tp.year, tp.month, tp.day, hour, minute);
      return { remindAtMs, message: relDayMatch[4].trim() };
    }
  }

  // 4) Nama hari: "kamis jam 09.00 <pesan>"
  const weekdayMatch = text.match(
    /^(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\s+(?:jam\s+|pkl\.?\s*)?(\d{1,2})(?:[:.](\d{2}))?\s*(?:wib)?\s+(.+)$/i
  );
  if (weekdayMatch) {
    const targetDow = DAY_INDEX[weekdayMatch[1].toLowerCase()];
    const hour = Number(weekdayMatch[2]);
    const minute = weekdayMatch[3] ? Number(weekdayMatch[3]) : 0;
    if (targetDow !== undefined && hour <= 23 && minute <= 59) {
      const baseMidnight = makeWibMs(nowWib.year, nowWib.month, nowWib.day, 0, 0);
      const currentDow = new Date(baseMidnight + 12 * 3_600_000).getUTCDay();
      let deltaDays = (targetDow - currentDow + 7) % 7;
      let candidate = makeWibMs(nowWib.year, nowWib.month, nowWib.day, hour, minute) + deltaDays * 86_400_000;
      if (candidate <= nowMs) {
        candidate += 7 * 86_400_000;
      }
      return { remindAtMs: candidate, message: weekdayMatch[4].trim() };
    }
  }

  // 5) Jam saja: "jam 15.30 <pesan>" atau "08:00 <pesan>"
  const timeOnlyMatch = text.match(/^(?:jam\s+|pkl\.?\s*)?(\d{1,2})[:.](\d{2})\s*(?:wib)?\s+(.+)$/i);
  if (timeOnlyMatch) {
    const hour = Number(timeOnlyMatch[1]);
    const minute = Number(timeOnlyMatch[2]);
    if (hour <= 23 && minute <= 59) {
      let remindAtMs = makeWibMs(nowWib.year, nowWib.month, nowWib.day, hour, minute);
      if (remindAtMs <= nowMs) {
        remindAtMs += 86_400_000;
      }
      return { remindAtMs, message: timeOnlyMatch[3].trim() };
    }
  }

  return null;
}

export class ReminderStore {
  constructor({ filePath = DEFAULT_REMINDERS_PATH, onDue = null } = {}) {
    this.filePath = filePath;
    this.onDue = onDue;
    this.timer = null;
    this.dailyBrowserCheckTimer = null;
    this.state = {
      reminders: [],
      lastDailyBrowserCheckSlot: null,
    };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          this.state = {
            reminders: Array.isArray(parsed.reminders) ? parsed.reminders : [],
            lastDailyBrowserCheckSlot: parsed.lastDailyBrowserCheckSlot || null,
          };
        }
      }
    } catch (err) {
      logger.warn('Gagal membaca reminders.json, mulai kosong.', { err: err.message });
    }
  }

  save() {
    try {
      ensureDir(this.filePath);
      fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf-8');
    } catch (err) {
      logger.warn('Gagal menyimpan reminders.json', { err: err.message });
    }
  }

  addReminder({ targetJid, scope = 'group', message, remindAtMs, createdBy = '' }) {
    const item = {
      id: `rem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      targetJid,
      scope, // 'owner_dm' | 'group'
      message: String(message || '').trim(),
      remindAtMs,
      createdBy,
      createdAt: Date.now(),
      sent: false,
      sentAt: null,
    };
    this.state.reminders.push(item);
    // Jaga agar riwayat tidak tumbuh tanpa batas
    const active = this.state.reminders.filter((r) => !r.sent);
    const done = this.state.reminders.filter((r) => r.sent).slice(-50);
    this.state.reminders = [...done, ...active];
    this.save();
    return item;
  }

  listPendingForTarget(targetJid) {
    return this.state.reminders
      .filter((r) => !r.sent && r.targetJid === targetJid)
      .sort((a, b) => a.remindAtMs - b.remindAtMs);
  }

  cancelReminderForTarget(targetJid, indexOrId) {
    const pending = this.listPendingForTarget(targetJid);
    let target = null;
    const asNum = Number(indexOrId);
    if (Number.isInteger(asNum) && asNum >= 1 && asNum <= pending.length) {
      target = pending[asNum - 1];
    } else {
      target = pending.find((r) => r.id === indexOrId);
    }
    if (!target) return null;
    this.state.reminders = this.state.reminders.filter((r) => r.id !== target.id);
    this.save();
    return target;
  }

  async checkDueNow(nowMs = Date.now()) {
    const due = this.state.reminders.filter((r) => !r.sent && r.remindAtMs <= nowMs);
    if (due.length === 0) return [];

    const fired = [];
    for (const item of due) {
      item.sent = true;
      item.sentAt = nowMs;
      this.save();
      fired.push(item);

      if (typeof this.onDue === 'function') {
        try {
          await this.onDue(item);
        } catch (err) {
          logger.error('Gagal mengirim reminder jatuh tempo', { id: item.id, err: err.message });
        }
      }
    }
    return fired;
  }

  start({
    pollIntervalMs = 15_000,
    browserCheckConfig = null,
    onBrowserCheckReminder = null,
  } = {}) {
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.checkDueNow();
      }, pollIntervalMs);
    }

    if (
      browserCheckConfig?.enabled &&
      Array.isArray(browserCheckConfig.hoursWib) &&
      browserCheckConfig.hoursWib.length > 0 &&
      typeof onBrowserCheckReminder === 'function' &&
      !this.dailyBrowserCheckTimer
    ) {
      this.dailyBrowserCheckTimer = setInterval(() => {
        const wib = getWibParts(new Date());
        if (!browserCheckConfig.hoursWib.includes(wib.hour) || wib.minute > 5) return;
        const slotKey = `${wib.year}-${wib.month}-${wib.day}-${wib.hour}`;
        if (this.state.lastDailyBrowserCheckSlot === slotKey) return;
        this.state.lastDailyBrowserCheckSlot = slotKey;
        this.save();
        void onBrowserCheckReminder(slotKey).catch((err) => {
          logger.warn('Gagal mengirim reminder cek web UMM', { err: err.message });
        });
      }, 60_000);
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.dailyBrowserCheckTimer) {
      clearInterval(this.dailyBrowserCheckTimer);
      this.dailyBrowserCheckTimer = null;
    }
  }
}
