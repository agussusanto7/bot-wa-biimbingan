import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../utils/logger.js';

const DEFAULT_MEMORY_DIR = path.resolve(process.cwd(), 'data', 'group-memory');

const STOP_WORDS = new Set([
  'yang', 'yg', 'di', 'ke', 'dari', 'dan', 'atau', 'ini', 'itu', 'ada', 'gak', 'ga', 'nggak',
  'tidak', 'tak', 'aja', 'saja', 'kok', 'sih', 'dong', 'deh', 'ya', 'yah', 'yo', 'rek', 'ges',
  'bolo', 'le', 'bro', 'gus', 'bot', 'tolong', 'coba', 'mau', 'bisa', 'apa', 'apakah', 'mana',
  'dimana', 'kapan', 'berapa', 'siapa', 'gimana', 'kenapa', 'sama', 'buat', 'untuk', 'kalau',
  'kalo', 'lek', 'nek', 'iki', 'iku', 'kui', 'wes', 'wis', 'sek', 'ae', 'kan', 'tadi', 'kemarin',
  'info', 'cek', 'cari', 'tanya', 'tahu', 'tau', 'nya', 'ku', 'mu', 'kita', 'kami', 'aku', 'kamu',
]);

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function normalizeForSearch(str = '') {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9\s./:-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeQuery(str = '') {
  return normalizeForSearch(str)
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function isTrivialMessage(text = '') {
  const t = String(text || '').trim();
  if (!t || t.length < 3) return true;
  if (/^\[(sticker|image|video|audio|gif|contact|location)\]$/i.test(t)) return true;
  if (/^_?(this message was deleted|waiting for this message|null)_?$/i.test(t)) return true;
  return false;
}

/**
 * Parser untuk file ekspor WhatsApp format Markdown (chat.md) seperti:
 * ## December 3, 2026
 * [5:41 PM] **Raffi It 2:** ono sing ngerti a TU/ruang dosen infor buka e jam piro
 */
export function parseWhatsAppMarkdownExport(rawMarkdown = '', { ownerDisplayName = 'Agus' } = {}) {
  const lines = String(rawMarkdown || '').split(/\r?\n/);
  const messages = [];
  let currentDate = '';
  let currentMsg = null;

  const flushCurrent = () => {
    if (!currentMsg) return;
    const text = currentMsg.lines
      .join('\n')
      .replace(/^> _[^\n]*_\n?/gm, '') // hilangkan quote header panjang agar hemat & bersih
      .trim();
    if (!isTrivialMessage(text)) {
      messages.push({
        date: currentMsg.date,
        time: currentMsg.time,
        sender: currentMsg.sender === 'You' ? ownerDisplayName : currentMsg.sender,
        text: text.slice(0, 600),
      });
    }
    currentMsg = null;
  };

  for (const line of lines) {
    const dateMatch = line.match(/^##\s+(.+)$/);
    if (dateMatch) {
      flushCurrent();
      currentDate = dateMatch[1].trim();
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      flushCurrent();
      continue;
    }

    // Pesan sistem (garis miring __...__) -> abaikan
    if (/^\[[^\]]+\]\s+__.*__$/.test(line.trim())) {
      flushCurrent();
      continue;
    }

    const msgMatch = line.match(/^\[([^\]]+)\]\s+\*\*(.+?):\*\*\s*(.*)$/);
    if (msgMatch) {
      flushCurrent();
      currentMsg = {
        date: currentDate,
        time: msgMatch[1].trim(),
        sender: msgMatch[2].trim(),
        lines: msgMatch[3] ? [msgMatch[3]] : [],
      };
      continue;
    }

    if (currentMsg) {
      // Hindari menyimpan wall-of-text ribuan baris hasil paste panjang di arsip pencarian
      if (currentMsg.lines.length < 12) {
        currentMsg.lines.push(line);
      }
    }
  }
  flushCurrent();

  return messages;
}

export class GroupMemory {
  constructor({ baseDir = DEFAULT_MEMORY_DIR, maxArchiveSize = 5000 } = {}) {
    this.baseDir = baseDir;
    this.maxArchiveSize = maxArchiveSize;
    this.profilePath = path.join(baseDir, 'infoo-profile.json');
    this.archivePath = path.join(baseDir, 'infoo-archive.json');

    this.profile = null;
    this.archive = []; // Array<{ date, time, sender, text, norm }>
    this.saveTimer = null;

    ensureDir(this.baseDir);
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.profilePath)) {
        this.profile = JSON.parse(fs.readFileSync(this.profilePath, 'utf-8'));
      }
    } catch (err) {
      logger.warn('Gagal membaca infoo-profile.json', { err: err.message });
      this.profile = null;
    }

    try {
      if (fs.existsSync(this.archivePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.archivePath, 'utf-8'));
        const list = Array.isArray(parsed?.messages) ? parsed.messages : [];
        this.archive = list.map((m) => ({
          ...m,
          norm: normalizeForSearch(`${m.sender} ${m.date} ${m.text}`),
        }));
      }
    } catch (err) {
      logger.warn('Gagal membaca infoo-archive.json', { err: err.message });
      this.archive = [];
    }
  }

  saveProfile(profileObj) {
    ensureDir(this.baseDir);
    this.profile = profileObj;
    fs.writeFileSync(this.profilePath, JSON.stringify(profileObj, null, 2), 'utf-8');
  }

  saveArchiveNow() {
    ensureDir(this.baseDir);
    const trimmed = this.archive.slice(-this.maxArchiveSize).map(({ date, time, sender, text }) => ({
      date,
      time,
      sender,
      text,
    }));
    fs.writeFileSync(
      this.archivePath,
      JSON.stringify({ updatedAt: new Date().toISOString(), count: trimmed.length, messages: trimmed }, null, 2),
      'utf-8'
    );
  }

  scheduleSaveArchive() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.saveArchiveNow();
      } catch (err) {
        logger.warn('Gagal menyimpan infoo-archive.json', { err: err.message });
      }
    }, 5000);
  }

  importFromMarkdown(rawMarkdown, { ownerDisplayName = 'Agus' } = {}) {
    const parsed = parseWhatsAppMarkdownExport(rawMarkdown, { ownerDisplayName });
    this.archive = parsed.slice(-this.maxArchiveSize).map((m) => ({
      ...m,
      norm: normalizeForSearch(`${m.sender} ${m.date} ${m.text}`),
    }));
    this.saveArchiveNow();
    return this.archive.length;
  }

  appendLiveMessage({ sender, text, timestampMs = Date.now() }) {
    if (isTrivialMessage(text)) return false;
    const d = new Date(timestampMs);
    const date = d.toLocaleDateString('en-US', {
      timeZone: 'Asia/Jakarta',
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    });
    const time = d.toLocaleTimeString('en-US', {
      timeZone: 'Asia/Jakarta',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

    const entry = {
      date,
      time,
      sender: String(sender || 'Anggota').trim(),
      text: String(text).trim().slice(0, 600),
    };
    entry.norm = normalizeForSearch(`${entry.sender} ${entry.date} ${entry.text}`);
    this.archive.push(entry);
    if (this.archive.length > this.maxArchiveSize) {
      this.archive.splice(0, this.archive.length - this.maxArchiveSize);
    }
    this.scheduleSaveArchive();
    return true;
  }

  /**
   * Mencari potongan obrolan paling relevan dari arsip grup infoo.
   * Memprioritaskan kecocokan kata kunci + pesan yang lebih baru (recency boost).
   */
  searchArchive(queryText = '', { limit = 8 } = {}) {
    const tokens = tokenizeQuery(queryText);
    if (tokens.length === 0 || this.archive.length === 0) return [];

    const total = this.archive.length;
    const scored = [];

    for (let i = 0; i < total; i++) {
      const m = this.archive[i];
      let hits = 0;
      let exactWordHits = 0;

      for (const tok of tokens) {
        if (m.norm.includes(tok)) {
          hits++;
          if (new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(m.norm)) {
            exactWordHits++;
          }
        }
      }

      if (hits === 0) continue;
      // Jika query >= 2 kata, butuh minimal 2 kecocokan atau 1 kecocokan spesifik panjang (>=5 huruf)
      if (tokens.length >= 2 && hits === 1 && !tokens.some((t) => t.length >= 5 && m.norm.includes(t))) {
        continue;
      }

      // Bonus pesan yang lebih baru (akhir array) & bonus link/dokumen
      const recencyBonus = (i / total) * 1.8;
      const richBonus = /https?:\/\/|\[document\]/i.test(m.text) ? 0.6 : 0;
      const score = hits * 3 + exactWordHits * 1.5 + recencyBonus + richBonus;

      scored.push({ idx: i, score, entry: m });
    }

    scored.sort((a, b) => b.score - a.score);

    // Ambil top hasil dan urutkan kronologis agar AI mudah mengikuti alur tanya-jawabnya
    const top = scored.slice(0, limit);
    top.sort((a, b) => a.idx - b.idx);
    return top.map((x) => x.entry);
  }

  buildPersonaBlock({ includeCampusFacts = false } = {}) {
    if (!this.profile) return '';
    const p = this.profile;
    const lines = [];
    lines.push('=== PROFIL & VIBE GRUP "infoo" ===');
    if (p.description) lines.push(p.description);
    if (p.vibe) lines.push(`Gaya bicara: ${p.vibe}`);

    if (Array.isArray(p.members) && p.members.length > 0) {
      lines.push(
        `Anggota grup: ${p.members
          .map((m) => `${m.name}${m.nicknames?.length ? ` (${m.nicknames.join('/')})` : ''}${m.note ? ` — ${m.note}` : ''}`)
          .join('; ')}.`
      );
    }

    if (includeCampusFacts && Array.isArray(p.campusFacts) && p.campusFacts.length > 0) {
      lines.push('Info kuliah & kampus yang diketahui grup:');
      for (const f of p.campusFacts) {
        lines.push(`- ${f}`);
      }
    }

    if (Array.isArray(p.birthdays) && p.birthdays.length > 0) {
      lines.push(`Ultah anggota yang tercatat: ${p.birthdays.map((b) => `${b.name} (${b.date})`).join(', ')}.`);
    }

    return lines.join('\n');
  }

  buildRelevantArchiveBlock(queryText = '', { limit = 8 } = {}) {
    const hits = this.searchArchive(queryText, { limit });
    if (hits.length === 0) return '';
    const lines = ['=== REFERENSI ARSIP OBROLAN GRUP "infoo" YANG RELEVAN ==='];
    for (const h of hits) {
      lines.push(`[${h.date} ${h.time}] ${h.sender}: ${h.text.replace(/\n+/g, ' / ').slice(0, 260)}`);
    }
    return lines.join('\n');
  }

  getStats() {
    return {
      hasProfile: Boolean(this.profile),
      archiveCount: this.archive.length,
    };
  }
}
