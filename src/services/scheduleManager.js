import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../utils/logger.js';

const DEFAULT_BASE_DIR = path.resolve(process.cwd(), 'data', 'schedules');

const COURSE_ALIASES = {
  pkpl: 'penjaminan kualitas perangkat lunak',
  rus: 'rekayasa ulang sistem',
  tki: 'temu kembali informasi',
  tkc: 'temu kembali citra',
  etprof: 'etika profesi',
  imk: 'interaksi manusia komputer',
  jsn: 'jaringan sensor nirkabel',
  sister: 'sistem terdistribusi',
  ml: 'pembelajaran mesin',
  'machine learning': 'pembelajaran mesin',
  jarkom: 'jaringan komputer',
  manjar: 'manajemen jaringan',
  pgl: 'pemrograman game lanjut',
  pweb: 'pemrograman web',
  pmob: 'pemrograman mobile',
  pbo: 'pemrograman berorientasi objek',
  metpen: 'metode penelitian',
  metnum: 'metode numerik',
  arkom: 'arsitektur komputer',
  strukdat: 'struktur data',
  statprob: 'statistik dan probabilitas',
  tbo: 'teori bahasa dan automata',
  basdat: 'basisdata',
  praskripsi: 'pra skripsi',
  ai: 'kecerdasan buatan',
};

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeText(str = '') {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

function tokenFuzzyMatch(queryToken, targetToken) {
  if (!queryToken || !targetToken) return false;
  if (queryToken === targetToken) return true;
  if (targetToken.includes(queryToken) && queryToken.length >= 4) return true;
  if (queryToken.includes(targetToken) && targetToken.length >= 4) return true;
  if (queryToken.length >= 5 && targetToken.length >= 5) {
    const maxDist = queryToken.length >= 8 ? 2 : 1;
    return levenshtein(queryToken, targetToken) <= maxDist;
  }
  return false;
}

/**
 * Mencocokkan kode kelas yang ditanyakan user (mis. "A", "A1", "E", "G")
 * terhadap isi sel tabel jadwal UMM (mis. "A, B", "AB", "A/C,B,D", "C/G 1", "A1", "DEF", "GHI").
 */
export function classMatchesCell(requestedClass = '', cellClasses = '') {
  const req = String(requestedClass || '')
    .toUpperCase()
    .replace(/\s+/g, '');
  if (!req) return true;

  const raw = String(cellClasses || '').toUpperCase().trim();
  if (!raw) return false;

  // Pisahkan token berdasarkan koma, garis miring, &, +, spasi
  const segments = raw
    .split(/[,/&+]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Kasus kelas dengan angka (mis. "A1", "G2")
  const reqHasDigit = /\d/.test(req);

  for (const seg of segments) {
    const compact = seg.replace(/\s+/g, '');
    if (compact === req) return true;

    // Pola "C/G 1" -> setelah split '/' bisa menjadi "C" dan "G 1" (compact "G1")
    // Jika user mencari "A" dan sel berisi "A1" atau "A2", tetap cocok (subkelas A)
    if (!reqHasDigit && req.length === 1) {
      if (new RegExp(`^${req}\\d+$`).test(compact)) return true;

      // Pola gabungan huruf kelas di UMM: "AB", "CD", "EF", "GH", "IJ", "BD", "DEF", "GHI", "IJK", "JK"
      if (/^[A-Z]{2,5}$/.test(compact) && compact.includes(req)) {
        return true;
      }

      // Pola seperti "A1 A2" atau "A 1"
      const words = seg.split(/\s+/).filter(Boolean);
      for (const w of words) {
        if (w === req || new RegExp(`^${req}\\d+$`).test(w)) return true;
      }
    } else if (reqHasDigit) {
      // Misal user cari "A1" -> cocok dengan "A1" atau sel umum "A" / "AB"
      const letterOnly = req.replace(/\d+$/, '');
      if (compact === letterOnly) return true;
      if (/^[A-Z]{2,5}$/.test(compact) && letterOnly.length === 1 && compact.includes(letterOnly)) {
        return true;
      }
      // Pola "C/G 1" dimana segmen sebelumnya "C" dan segmen ini "G 1": cek jika digit sama
      if (new RegExp(`^${letterOnly}\\s*${req.slice(letterOnly.length)}$`).test(seg)) {
        return true;
      }
    }
  }

  // Handle pola gabungan dengan akhiran angka bersama seperti "C/G 1" ketika mencari "C1"
  if (reqHasDigit) {
    const letterOnly = req.replace(/\d+$/, '');
    const digitPart = req.slice(letterOnly.length);
    const slashDigitRe = new RegExp(`\\b[A-Z/]*${letterOnly}[A-Z/]*\\s*${digitPart}\\b`);
    if (slashDigitRe.test(raw)) return true;
  }

  return false;
}

export function detectScheduleType(text = '', fallback = 'UAS') {
  const low = String(text || '').toLowerCase();
  if (/\buas\b/.test(low)) return 'UAS';
  if (/\buts\b/.test(low)) return 'UTS';
  return fallback;
}

function normalizeUrlForDownload(url = '') {
  const trimmed = String(url || '').trim();
  // Konversi link share Google Drive ke direct download
  const driveMatch = trimmed.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (driveMatch) {
    return `https://drive.google.com/uc?export=download&id=${driveMatch[1]}`;
  }
  const openMatch = trimmed.match(/drive\.google\.com\/open\?id=([a-zA-Z0-9_-]+)/);
  if (openMatch) {
    return `https://drive.google.com/uc?export=download&id=${openMatch[1]}`;
  }
  return trimmed;
}

function looksLikeCloudflareChallenge(text = '') {
  const low = String(text || '').toLowerCase();
  return (
    low.includes('_cf_chl_opt') ||
    low.includes('/cdn-cgi/challenge-platform') ||
    (low.includes('just a moment') && low.includes('cloudflare'))
  );
}

function extractJsonObject(rawText = '') {
  let cleaned = String(rawText || '').trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) cleaned = fenced[1].trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned);
}

function normalizeParsedSchedule(raw, meta = {}) {
  const type = detectScheduleType(raw?.type || raw?.title || meta.typeHint || meta.fileName, 'UAS');
  const entries = [];

  for (const item of Array.isArray(raw?.entries) ? raw.entries : []) {
    const course = String(item?.course || item?.mk || '').trim();
    if (!course) continue;

    const color = String(item?.color || '').toLowerCase().trim();
    const semLevel = String(item?.semesterLevel || item?.semester_level || '').toLowerCase().trim();
    const isSemester7 =
      item?.isSemester7 === true ||
      color.includes('kuning') ||
      color.includes('yellow') ||
      semLevel.includes('7');

    const rooms = [];
    for (const r of Array.isArray(item?.rooms) ? item.rooms : []) {
      const room = String(r?.room || '').trim();
      const classes = String(r?.classes || '').trim();
      if (room && classes) {
        rooms.push({ room, classes });
      }
    }

    entries.push({
      date: String(item?.date || '').trim(),
      day: String(item?.day || '').trim(),
      time: String(item?.time || '').trim(),
      session: String(item?.session ?? '').trim(),
      course,
      color: color || (isSemester7 ? 'kuning' : 'lainnya'),
      semesterLevel: semLevel || (isSemester7 ? 'semester_7' : 'umum'),
      isSemester7,
      rooms,
    });
  }

  return {
    type,
    title: String(raw?.title || `Jadwal ${type} Prodi Informatika UMM`).trim(),
    semester: String(raw?.semester || '').trim(),
    academicYear: String(raw?.academicYear || '').trim(),
    entries,
  };
}

function entryKey(e) {
  return `${normalizeText(e.course)}||${normalizeText(e.day)}||${normalizeText(e.session)}||${normalizeText(e.time)}`;
}

function roomMapToString(rooms = []) {
  return rooms
    .map((r) => `${r.room}: ${r.classes}`)
    .sort()
    .join(' | ');
}

export function computeScheduleDiff(prevSchedule, nextSchedule) {
  if (!prevSchedule || !Array.isArray(prevSchedule.entries) || prevSchedule.entries.length === 0) {
    return { isFirstVersion: true, hasChanges: true, added: [], removed: [], changed: [] };
  }

  // Indeks berdasarkan nama MK + nomor kemunculan agar perubahan hari/jam pada MK yang sama terdeteksi sebagai CHANGED
  const groupByCourse = (entries) => {
    const map = new Map();
    for (const e of entries) {
      const base = normalizeText(e.course);
      const list = map.get(base) || [];
      list.push(e);
      map.set(base, list);
    }
    return map;
  };

  const prevByCourse = groupByCourse(prevSchedule.entries);
  const nextByCourse = groupByCourse(nextSchedule.entries);

  const added = [];
  const removed = [];
  const changed = [];

  for (const [courseKey, nextList] of nextByCourse.entries()) {
    const prevList = prevByCourse.get(courseKey);
    if (!prevList) {
      for (const e of nextList) added.push(e);
      continue;
    }

    // Jika jumlah baris untuk MK ini sama (paling umum: 1 baris), bandingkan langsung
    if (prevList.length === nextList.length) {
      for (let i = 0; i < nextList.length; i++) {
        const p = prevList[i];
        const n = nextList[i];
        const diffs = [];

        if (normalizeText(p.day) !== normalizeText(n.day) || normalizeText(p.date) !== normalizeText(n.date)) {
          diffs.push(`Tanggal/Hari: ${p.day} ${p.date} -> ${n.day} ${n.date}`);
        }
        if (normalizeText(p.time) !== normalizeText(n.time) || normalizeText(p.session) !== normalizeText(n.session)) {
          diffs.push(`Jam/Sesi: ${p.time} (Sesi ${p.session}) -> ${n.time} (Sesi ${n.session})`);
        }
        if (roomMapToString(p.rooms) !== roomMapToString(n.rooms)) {
          const prevRoomMap = new Map(p.rooms.map((r) => [r.room, r.classes]));
          const nextRoomMap = new Map(n.rooms.map((r) => [r.room, r.classes]));
          const allRooms = new Set([...prevRoomMap.keys(), ...nextRoomMap.keys()]);
          const roomChanges = [];
          for (const rm of allRooms) {
            const a = prevRoomMap.get(rm) || '-';
            const b = nextRoomMap.get(rm) || '-';
            if (a !== b) roomChanges.push(`${rm} (${a} -> ${b})`);
          }
          diffs.push(`Ruang/Kelas: ${roomChanges.join(', ')}`);
        }

        if (diffs.length > 0) {
          changed.push({
            course: n.course,
            isSemester7: n.isSemester7 || p.isSemester7,
            diffs,
            prev: p,
            next: n,
          });
        }
      }
    } else {
      // Multi-row MK berbeda jumlah baris -> bandingkan berbasis key lengkap
      const prevSet = new Map(prevList.map((e) => [entryKey(e), e]));
      const nextSet = new Map(nextList.map((e) => [entryKey(e), e]));
      for (const [k, e] of nextSet) {
        if (!prevSet.has(k)) added.push(e);
        else {
          const p = prevSet.get(k);
          if (roomMapToString(p.rooms) !== roomMapToString(e.rooms)) {
            changed.push({
              course: e.course,
              isSemester7: e.isSemester7 || p.isSemester7,
              diffs: [`Ruang berubah: ${roomMapToString(p.rooms)} -> ${roomMapToString(e.rooms)}`],
              prev: p,
              next: e,
            });
          }
        }
      }
      for (const [k, e] of prevSet) {
        if (!nextSet.has(k)) removed.push(e);
      }
    }
  }

  for (const [courseKey, prevList] of prevByCourse.entries()) {
    if (!nextByCourse.has(courseKey)) {
      for (const e of prevList) removed.push(e);
    }
  }

  return {
    isFirstVersion: false,
    hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0,
    added,
    removed,
    changed,
  };
}

export function formatSemester7Summary(schedule, diff = null) {
  const lines = [];
  const headerTag = diff && !diff.isFirstVersion
    ? `🔄 *REVISI ${schedule.title.toUpperCase()} (v${schedule.version})*`
    : `📢 *${schedule.title.toUpperCase()} (v${schedule.version})*`;

  lines.push(headerTag);
  if (schedule.semester || schedule.academicYear) {
    lines.push(`Semester ${schedule.semester || '-'} · TA ${schedule.academicYear || '-'}`);
  }
  lines.push('');

  // Tampilkan ringkasan perubahan jika ini adalah revisi
  if (diff && !diff.isFirstVersion && diff.hasChanges) {
    lines.push('⚠️ *PERUBAHAN DARI VERSI SEBELUMNYA:*');
    for (const c of diff.changed.slice(0, 12)) {
      const tag = c.isSemester7 ? ' [Smt 7]' : '';
      lines.push(`• *${c.course}*${tag}: ${c.diffs.join('; ')}`);
    }
    for (const a of diff.added.slice(0, 8)) {
      const tag = a.isSemester7 ? ' [Smt 7]' : '';
      lines.push(`• ➕ *${a.course}*${tag} (${a.day} ${a.date}, ${a.time})`);
    }
    for (const r of diff.removed.slice(0, 8)) {
      lines.push(`• ➖ *${r.course}* dihapus dari jadwal`);
    }
    lines.push('');
  }

  const smt7 = (schedule.entries || []).filter((e) => e.isSemester7);
  lines.push(`🟡 *RANGKUMAN MK SEMESTER 7 (Warna Kuning — ${smt7.length} MK):*`);

  if (smt7.length === 0) {
    lines.push('_(Tidak ditemukan baris MK berwarna kuning pada dokumen ini — silakan cek file PDF terlampir.)_');
  } else {
    const byDay = new Map();
    for (const e of smt7) {
      const dayLabel = `${e.day || 'Hari'}${e.date ? `, ${e.date}` : ''}`.trim();
      const arr = byDay.get(dayLabel) || [];
      arr.push(e);
      byDay.set(dayLabel, arr);
    }

    for (const [dayLabel, items] of byDay.entries()) {
      lines.push('');
      lines.push(`📅 *${dayLabel}*`);
      for (const e of items) {
        const roomSummary =
          e.rooms.length > 0
            ? e.rooms.map((r) => `${r.classes} → ${r.room}`).join(' | ')
            : 'Cek PDF';
        const sesiStr = e.session ? ` (Sesi ${e.session})` : '';
        lines.push(`• *${e.course}*`);
        lines.push(`  ⏰ ${e.time || '-'}${sesiStr}`);
        lines.push(`  🏫 ${roomSummary}`);
      }
    }
  }

  lines.push('');
  lines.push(
    `📊 Total seluruh MK tersimpan di memori bot: *${schedule.entries.length} MK* (semua semester).`
  );
  lines.push(
    `💬 Mau tanya ruangan/jam MK lain (contoh: *"Pembelajaran Mesin A di ruang mana jam berapa?"*)? Langsung *@tag* bot ini!`
  );

  return lines.join('\n');
}

export class ScheduleManager {
  constructor({ geminiRouter, baseDir = DEFAULT_BASE_DIR, config = {}, onScheduleUpdated = null } = {}) {
    this.geminiRouter = geminiRouter;
    this.baseDir = baseDir;
    this.inboxDir = path.join(baseDir, 'inbox');
    this.filesDir = path.join(baseDir, 'files');
    this.dbPath = path.join(baseDir, 'schedules.json');
    this.config = config;
    this.onScheduleUpdated = onScheduleUpdated;
    this.inboxTimer = null;
    this.urlTimer = null;
    this.isScanning = false;

    this.state = {
      schedules: {}, // { UAS: {...}, UTS: {...} }
      processedHashes: {}, // { sha256: { fileName, type, processedAt } }
      watchedUrls: [], // [{ url, type, lastSha256, lastEtag, lastModified, lastCheckedAt }]
    };

    ensureDir(this.baseDir);
    ensureDir(this.inboxDir);
    ensureDir(this.filesDir);
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.dbPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.dbPath, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          this.state = {
            schedules: parsed.schedules || {},
            processedHashes: parsed.processedHashes || {},
            watchedUrls: Array.isArray(parsed.watchedUrls) ? parsed.watchedUrls : [],
          };
        }
      }
    } catch (err) {
      logger.warn('Gagal membaca schedules.json, mulai dari state kosong.', { err: err.message });
    }
  }

  save() {
    try {
      ensureDir(this.baseDir);
      fs.writeFileSync(this.dbPath, JSON.stringify(this.state, null, 2), 'utf-8');
    } catch (err) {
      logger.warn('Gagal menyimpan schedules.json', { err: err.message });
    }
  }

  getSchedule(type = null) {
    if (type) {
      return this.state.schedules[type.toUpperCase()] || null;
    }
    return this.state.schedules.UAS || this.state.schedules.UTS || null;
  }

  getAllSchedules() {
    return Object.values(this.state.schedules);
  }

  addWatchUrl(url, typeHint = 'UAS') {
    const clean = String(url || '').trim();
    if (!clean) throw new Error('URL tidak boleh kosong.');
    const existing = this.state.watchedUrls.find((w) => w.url === clean);
    if (existing) return existing;
    const item = {
      url: clean,
      type: detectScheduleType(typeHint || clean, 'UAS'),
      lastSha256: null,
      lastEtag: null,
      lastModified: null,
      lastCheckedAt: null,
      blockedByCloudflare: false,
    };
    this.state.watchedUrls.push(item);
    this.save();
    return item;
  }

  async parseSchedulePdf(pdfBuffer, { fileName = 'jadwal.pdf', typeHint = '' } = {}) {
    if (!this.geminiRouter || !this.geminiRouter.isConfigured()) {
      throw new Error('GeminiRouter belum siap / GEMINI_API_KEY belum diisi.');
    }

    const prompt = `Kamu adalah parser tabel jadwal ujian resmi Prodi Informatika UMM yang sangat presisi.
Bacalah file PDF jadwal ujian ini secara visual (termasuk WARNA LATAR belakang setiap baris kolom MK dan seluruh kolom ruangan sampai paling kanan).

ATURAN WAJIB:
1. Perhatikan legenda warna di bagian bawah tabel (biasanya: Hijau = MK semester 1, Oranye = MK semester 3, Biru = MK semester 5, KUNING = MK semester 7, Putih/tanpa warna = MK umum/lainnya).
2. Ekstrak SEMUA baris mata kuliah pada SEMUA halaman — baik yang berwarna kuning, biru, oranye, hijau, MAUPUN putih (seperti Pancasila, Pembelajaran Mesin, Bahasa Indonesia, dll.). Jangan lewatkan satu pun!
3. Jika kolom Tanggal, Hari, Jam, atau Sesi di-merge vertikal (rowspan), wariskan nilai tanggal/hari/jam/sesi yang benar ke setiap baris mata kuliah di blok tersebut.
4. Untuk setiap baris mata kuliah, baca SEMUA kolom ruangan dari kiri sampai kolom paling kanan yang berisi teks kelas (contoh: "A1", "A2", "A, B", "AB", "CD", "EF", "A/C,B,D", "C/G 1", "GHI", "JK", dll.). Pastikan nama ruang diambil tepat dari header kolom di atasnya (contoh: "401 GKB 2", "308B GKB 2", "R.Sidang FT GKB 3", "601 GKB 4", dst.).
5. Set "isSemester7": true HANYA jika baris mata kuliah tersebut berlatar warna KUNING (sesuai legenda MK semester 7).
6. Kembalikan HANYA JSON valid dengan skema berikut tanpa teks tambahan:
{
  "title": "string judul jadwal",
  "type": "UTS atau UAS",
  "semester": "Ganjil atau Genap",
  "academicYear": "misal 2026/2027",
  "entries": [
    {
      "date": "tanggal sesuai tabel",
      "day": "Senin/Selasa/Rabu/Kamis/Jum'at/Sabtu",
      "time": "misal 09:10 - 10:10",
      "session": "misal 2",
      "course": "Nama Mata Kuliah persis",
      "color": "kuning | biru | oranye | hijau | putih",
      "semesterLevel": "semester_7 | semester_5 | semester_3 | semester_1 | umum",
      "isSemester7": true,
      "rooms": [
        { "room": "308B GKB 2", "classes": "A, B" }
      ]
    }
  ]
}
Nama file: ${fileName}${typeHint ? ` (petunjuk jenis: ${typeHint})` : ''}.`;

    const response = await this.geminiRouter.generate({
      task: 'document',
      temperature: 0.1,
      maxOutputTokens: 16384,
      responseMimeType: 'application/json',
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: 'application/pdf',
                data: pdfBuffer.toString('base64'),
              },
            },
          ],
        },
      ],
    });

    const parsedJson = extractJsonObject(response.text);
    const normalized = normalizeParsedSchedule(parsedJson, { fileName, typeHint });
    return {
      schedule: normalized,
      modelId: response.modelId,
      latencyMs: response.latencyMs,
    };
  }

  async ingestPdfBuffer({
    buffer,
    fileName = 'jadwal.pdf',
    typeHint = '',
    sourceLabel = 'manual',
    sourceUrl = null,
    forceReparse = false,
  }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('Buffer PDF kosong.');
    }

    const hash = sha256Buffer(buffer);
    const existingByHash = this.state.processedHashes[hash];
    if (existingByHash && !forceReparse) {
      const existingSchedule = this.state.schedules[existingByHash.type];
      if (existingSchedule) {
        return {
          changed: false,
          duplicate: true,
          schedule: existingSchedule,
          diff: { isFirstVersion: false, hasChanges: false, added: [], removed: [], changed: [] },
          summaryText: formatSemester7Summary(existingSchedule, null),
        };
      }
    }

    logger.info('Memproses dokumen PDF jadwal UMM dengan Gemini Multimodal...', {
      fileName,
      sizeKB: Math.round(buffer.length / 1024),
      sourceLabel,
    });

    const { schedule: parsed, modelId, latencyMs } = await this.parseSchedulePdf(buffer, {
      fileName,
      typeHint,
    });

    const type = parsed.type;
    const prevSchedule = this.state.schedules[type] || null;
    const diff = computeScheduleDiff(prevSchedule, parsed);
    const version = prevSchedule ? (prevSchedule.version || 1) + 1 : 1;

    const safeFileName = `${type.toLowerCase()}-v${version}-${hash.slice(0, 8)}-${path
      .basename(fileName)
      .replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const savedFilePath = path.join(this.filesDir, safeFileName);
    ensureDir(this.filesDir);
    fs.writeFileSync(savedFilePath, buffer);

    const record = {
      ...parsed,
      version,
      sha256: hash,
      fileName: path.basename(fileName),
      filePath: savedFilePath,
      sourceLabel,
      sourceUrl,
      modelUsed: modelId,
      parseLatencyMs: latencyMs,
      updatedAt: new Date().toISOString(),
    };

    this.state.schedules[type] = record;
    this.state.processedHashes[hash] = {
      fileName: record.fileName,
      type,
      version,
      processedAt: record.updatedAt,
    };
    this.save();

    const summaryText = formatSemester7Summary(record, diff);

    logger.list(`Jadwal ${type} v${version} berhasil di-parse!`, {
      modelId,
      totalCourses: record.entries.length,
      semester7Courses: record.entries.filter((e) => e.isSemester7).length,
      hasDiffChanges: diff.hasChanges,
    });

    if (typeof this.onScheduleUpdated === 'function') {
      await this.onScheduleUpdated({
        schedule: record,
        diff,
        summaryText,
        pdfBuffer: buffer,
      });
    }

    return {
      changed: true,
      duplicate: false,
      schedule: record,
      diff,
      summaryText,
      pdfBuffer: buffer,
    };
  }

  /**
   * Memindai folder data/schedules/inbox/ secara lokal.
   * Jika user menyimpan/drop PDF jadwal terbaru dari Chrome ke folder ini,
   * bot otomatis memproses dan menyiarkan rangkumannya ke grup infoo.
   */
  async scanInboxOnce() {
    if (this.isScanning) return [];
    this.isScanning = true;
    const results = [];

    try {
      ensureDir(this.inboxDir);
      const files = fs
        .readdirSync(this.inboxDir)
        .filter((f) => f.toLowerCase().endsWith('.pdf'))
        .sort();

      for (const fileName of files) {
        const fullPath = path.join(this.inboxDir, fileName);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile() || stat.size === 0) continue;
          const buf = fs.readFileSync(fullPath);
          const hash = sha256Buffer(buf);
          if (this.state.processedHashes[hash]) {
            // Sudah pernah diproses — pindahkan keluar dari inbox agar tidak dipindai berulang
            const doneDir = path.join(this.inboxDir, 'processed');
            ensureDir(doneDir);
            fs.renameSync(fullPath, path.join(doneDir, `${Date.now()}-${fileName}`));
            continue;
          }

          const res = await this.ingestPdfBuffer({
            buffer: buf,
            fileName,
            typeHint: detectScheduleType(fileName, ''),
            sourceLabel: 'inbox-folder',
          });
          results.push(res);

          const doneDir = path.join(this.inboxDir, 'processed');
          ensureDir(doneDir);
          fs.renameSync(fullPath, path.join(doneDir, `${Date.now()}-${fileName}`));
        } catch (err) {
          logger.error(`Gagal memproses PDF dari inbox: ${fileName}`, { err: err.message });
        }
      }
    } finally {
      this.isScanning = false;
    }

    return results;
  }

  /**
   * Memantau URL langsung yang TIDAK diblokir Cloudflare (mis. Google Drive / direct PDF host publik).
   * Jika mendeteksi Cloudflare anti-bot challenge, langsung berhenti dan melaporkan tanpa bypass.
   */
  async checkWatchedUrlsOnce() {
    const results = [];
    for (const item of this.state.watchedUrls) {
      if (item.blockedByCloudflare) continue;
      const downloadUrl = normalizeUrlForDownload(item.url);

      try {
        // Cek ringan HEAD dulu untuk ETag / Last-Modified bila tersedia
        let shouldDownload = true;
        try {
          const headRes = await fetch(downloadUrl, { method: 'HEAD', redirect: 'follow' });
          const etag = headRes.headers.get('etag');
          const lastMod = headRes.headers.get('last-modified');
          if (
            headRes.ok &&
            item.lastSha256 &&
            ((etag && etag === item.lastEtag) || (lastMod && lastMod === item.lastModified))
          ) {
            shouldDownload = false;
          }
        } catch {
          // HEAD kadang tidak didukung — lanjut ke GET
        }

        item.lastCheckedAt = new Date().toISOString();
        if (!shouldDownload) {
          this.save();
          continue;
        }

        const res = await fetch(downloadUrl, { redirect: 'follow' });
        const contentType = (res.headers.get('content-type') || '').toLowerCase();

        if (!res.ok || contentType.includes('text/html')) {
          const snippet = (await res.text()).slice(0, 2000);
          if (looksLikeCloudflareChallenge(snippet)) {
            item.blockedByCloudflare = true;
            this.save();
            logger.warn(
              'URL jadwal terproteksi Cloudflare Anti-Bot Challenge — pemantauan URL ini dihentikan otomatis (tidak melakukan bypass). Gunakan upload PDF via WA pribadi atau folder inbox.',
              { url: item.url }
            );
            continue;
          }
          logger.warn('URL jadwal tidak mengembalikan file PDF langsung.', {
            url: item.url,
            status: res.status,
            contentType,
          });
          continue;
        }

        const arrayBuf = await res.arrayBuffer();
        const buf = Buffer.from(arrayBuf);
        const hash = sha256Buffer(buf);

        item.lastEtag = res.headers.get('etag') || item.lastEtag;
        item.lastModified = res.headers.get('last-modified') || item.lastModified;

        if (hash !== item.lastSha256) {
          item.lastSha256 = hash;
          this.save();
          const urlFileName = path.basename(new URL(downloadUrl).pathname) || `jadwal-${item.type}.pdf`;
          const resIngest = await this.ingestPdfBuffer({
            buffer: buf,
            fileName: urlFileName.endsWith('.pdf') ? urlFileName : `${urlFileName}.pdf`,
            typeHint: item.type,
            sourceLabel: 'watched-url',
            sourceUrl: item.url,
          });
          results.push(resIngest);
        } else {
          this.save();
        }
      } catch (err) {
        logger.warn('Gagal mengecek URL jadwal', { url: item.url, err: err.message });
      }
    }
    return results;
  }

  startWatchers() {
    const inboxIntervalMs = (this.config.inboxPollSeconds ?? 5) * 1000;
    const urlIntervalMs = (this.config.urlPollMinutes ?? 5) * 60 * 1000;

    if (!this.inboxTimer) {
      void this.scanInboxOnce();
      this.inboxTimer = setInterval(() => {
        void this.scanInboxOnce();
      }, inboxIntervalMs);
    }

    if (!this.urlTimer) {
      if (this.state.watchedUrls.length > 0) {
        void this.checkWatchedUrlsOnce();
      }
      this.urlTimer = setInterval(() => {
        if (this.state.watchedUrls.length > 0) {
          void this.checkWatchedUrlsOnce();
        }
      }, urlIntervalMs);
    }

    logger.info('Pemantau jadwal UMM aktif', {
      inboxDir: this.inboxDir,
      inboxPollSeconds: this.config.inboxPollSeconds ?? 5,
      watchedUrls: this.state.watchedUrls.length,
    });
  }

  stopWatchers() {
    if (this.inboxTimer) {
      clearInterval(this.inboxTimer);
      this.inboxTimer = null;
    }
    if (this.urlTimer) {
      clearInterval(this.urlTimer);
      this.urlTimer = null;
    }
  }

  /**
   * Pencarian deterministik akurat di seluruh database jadwal (semua semester & MK putih/kuning/biru/oranye/hijau).
   * Contoh query: "pembelajaran mesin A di ruang mana jam berapa?", "etika profesi E", "pra skripsi CD"
   */
  searchCourses(queryText = '', { preferredType = null } = {}) {
    const rawQuery = normalizeText(queryText);
    if (!rawQuery) return { schedule: null, requestedClass: null, matches: [] };

    // Deteksi apakah user menyebut UTS atau UAS secara eksplisit
    let targetType = preferredType;
    if (!targetType) {
      if (/\buts\b/.test(rawQuery)) targetType = 'UTS';
      else if (/\buas\b/.test(rawQuery)) targetType = 'UAS';
    }

    const schedule = targetType
      ? this.state.schedules[targetType] || this.getSchedule()
      : this.getSchedule();

    if (!schedule || !Array.isArray(schedule.entries) || schedule.entries.length === 0) {
      return { schedule: null, requestedClass: null, matches: [] };
    }

    // Perluas singkatan umum (pkpl, ml, etprof, tki, dll.)
    let expandedQuery = rawQuery;
    for (const [abbr, full] of Object.entries(COURSE_ALIASES)) {
      const re = new RegExp(`\\b${abbr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
      if (re.test(expandedQuery)) {
        expandedQuery = `${expandedQuery} ${full}`;
      }
    }

    // Ekstrak kode kelas opsional dari kalimat user (mis. "kelas A", "mesin A", "etika profesi E", "pkpl A1")
    const stopWords = new Set([
      'jadwal', 'uts', 'uas', 'mk', 'matkul', 'mata', 'kuliah', 'di', 'ruang', 'ruangan',
      'mana', 'jam', 'berapa', 'kapan', 'hari', 'apa', 'itu', 'yang', 'yg', 'tolong', 'cek',
      'cari', 'kasih', 'tau', 'tahu', 'dong', 'min', 'bot', 'kelas', 'sesi', 'tanggal',
      'untuk', 'unt', 'ya', 'sih', 'kak', 'bro', 'gan', 'pak', 'bu', 'ada', 'dimana', 'info',
      'semester', 'smt', 'kuning', 'terbaru', 'revisi', 'update',
    ]);

    let requestedClass = null;
    const explicitClassMatch = queryText.match(/\bkelas\s+([A-Za-z]\d?)\b/i);
    if (explicitClassMatch) {
      requestedClass = explicitClassMatch[1].toUpperCase();
    } else {
      // Cari token huruf tunggal / huruf+angka seperti "A", "A1", "B2", "CD" yang bukan kata umum
      const rawTokens = queryText
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
      for (const tok of rawTokens) {
        if (/^[A-Za-z]\d?$/.test(tok) && !['u', 'i', 'y'].includes(tok.toLowerCase())) {
          requestedClass = tok.toUpperCase();
          break;
        }
        if (/^(AB|CD|EF|GH|IJ|JK|BD|DEF|GHI|IJK)$/i.test(tok)) {
          requestedClass = tok.toUpperCase();
          break;
        }
      }
    }

    const queryTokens = expandedQuery
      .split(' ')
      .filter((t) => t.length >= 2 && !stopWords.has(t) && t.toUpperCase() !== requestedClass);

    const scored = [];
    for (const entry of schedule.entries) {
      const courseNorm = normalizeText(entry.course);
      const courseTokens = courseNorm.split(' ').filter((t) => t.length >= 2);
      if (courseTokens.length === 0) continue;

      let matchedCount = 0;
      let exactSubstring = false;

      if (expandedQuery.includes(courseNorm)) {
        exactSubstring = true;
        matchedCount = courseTokens.length;
      } else {
        for (const ct of courseTokens) {
          if (queryTokens.some((qt) => tokenFuzzyMatch(qt, ct))) {
            matchedCount++;
          }
        }
      }

      if (matchedCount === 0) continue;

      const coverage = matchedCount / courseTokens.length;
      // Minimal cocok 1 token kuat atau >= 50% kata nama MK
      if (!exactSubstring && coverage < 0.5 && matchedCount < 2) continue;

      const matchingRooms = requestedClass
        ? entry.rooms.filter((r) => classMatchesCell(requestedClass, r.classes))
        : entry.rooms;

      scored.push({
        entry,
        score: (exactSubstring ? 10 : 0) + coverage * 5 + matchedCount,
        matchingRooms,
      });
    }

    scored.sort((a, b) => b.score - a.score);
    return {
      schedule,
      requestedClass,
      matches: scored.slice(0, 6),
    };
  }

  buildGroundedScheduleContext(queryText = '') {
    const schedules = this.getAllSchedules();
    if (schedules.length === 0) {
      return 'Belum ada file PDF jadwal UTS/UAS yang tersimpan di database bot.';
    }

    const search = this.searchCourses(queryText);
    const lines = [];

    for (const sc of schedules) {
      lines.push(
        `[Database ${sc.type}] ${sc.title} (v${sc.version}, update: ${sc.updatedAt}, total ${sc.entries.length} MK, MK Semester 7 kuning: ${sc.entries.filter((e) => e.isSemester7).length} MK)`
      );
    }

    if (search.matches.length > 0) {
      lines.push('');
      lines.push(
        `HASIL PENCARIAN AKURAT DI DATABASE (${search.schedule.type} v${search.schedule.version}${search.requestedClass ? `, filter kelas: ${search.requestedClass}` : ''}):`
      );
      for (const m of search.matches) {
        const e = m.entry;
        const roomsToShow = m.matchingRooms.length > 0 ? m.matchingRooms : e.rooms;
        const roomStr =
          roomsToShow.length > 0
            ? roomsToShow.map((r) => `${r.room} [kelas: ${r.classes}]`).join('; ')
            : 'Tidak tercantum di tabel / cek PDF';
        lines.push(
          `- MK: ${e.course} (${e.isSemester7 ? 'MK Semester 7 - Kuning' : `Warna ${e.color}`}) | Hari/Tgl: ${e.day}, ${e.date} | Jam: ${e.time} (Sesi ${e.session}) | Ruang cocok: ${roomStr}`
        );
        if (search.requestedClass && m.matchingRooms.length === 0 && e.rooms.length > 0) {
          lines.push(
            `  (Catatan: kelas ${search.requestedClass} tidak ditemukan pada baris ini; daftar semua ruang MK ini: ${e.rooms.map((r) => `${r.room} [${r.classes}]`).join('; ')})`
          );
        }
      }
    } else {
      // Jika tidak ada query spesifik, sertakan ringkasan singkat MK Semester 7 yang aktif
      const active = this.getSchedule();
      if (active) {
        const smt7 = active.entries.filter((e) => e.isSemester7);
        lines.push('');
        lines.push(`Daftar MK Semester 7 (kuning) pada ${active.type} v${active.version}:`);
        for (const e of smt7) {
          lines.push(
            `- ${e.course} | ${e.day} ${e.date} | ${e.time} (Sesi ${e.session}) | ${e.rooms.map((r) => `${r.classes}@${r.room}`).join(', ')}`
          );
        }
      }
    }

    return lines.join('\n');
  }
}
