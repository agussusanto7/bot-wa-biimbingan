import fs from 'node:fs';
import path from 'node:path';
import { normalizeJid, jidToPhone } from '../wa/messageUtils.js';

const DEFAULT_TITIP_PATH = path.resolve(process.cwd(), 'data', 'titip-bimbingan.json');

function toDisplayName(raw = '') {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^a-zA-Z0-9\s.'-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  // Rapikan huruf kapital awal kata jika semuanya huruf kecil atau semuanya huruf besar
  if (cleaned === cleaned.toLowerCase() || cleaned === cleaned.toUpperCase()) {
    return cleaned
      .toLowerCase()
      .split(' ')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ');
  }
  return cleaned;
}

function buildAliases(display) {
  const low = display.toLowerCase().trim();
  const tokens = low.split(/\s+/).filter((t) => t.length >= 3);
  const set = new Set([low]);
  if (tokens.length > 1) {
    set.add(tokens[0]);
  }
  return Array.from(set);
}

function samePersonJid(a = '', b = '') {
  const na = normalizeJid(a);
  const nb = normalizeJid(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.endsWith('@s.whatsapp.net') && nb.endsWith('@s.whatsapp.net')) {
    return jidToPhone(na) === jidToPhone(nb);
  }
  return false;
}

function matchesRequester(entry, info) {
  if (!entry || !info) return false;
  const entryJids = [entry.requesterJid, entry.requesterPn].filter(Boolean);
  const infoJids = [info.remoteJid, info.remoteJidAlt, info.participant, info.participantAlt, info.senderPn, info.senderLid].filter(Boolean);
  for (const ej of entryJids) {
    for (const ij of infoJids) {
      if (samePersonJid(ej, ij)) return true;
    }
  }
  return false;
}

export class TitipStore {
  constructor(options = {}) {
    this.filePath = options.filePath || DEFAULT_TITIP_PATH;
    this.maxPending = options.maxPending ?? 10;
    this.maxApproved = options.maxApproved ?? 5;
    this.requestCooldownMs = options.requestCooldownMs ?? 30_000;
    this.lastRequestBySender = new Map();
    this.state = { pending: [], approved: [] };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        this.state = {
          pending: Array.isArray(parsed?.pending) ? parsed.pending : [],
          approved: Array.isArray(parsed?.approved) ? parsed.approved : [],
        };
      }
    } catch {
      this.state = { pending: [], approved: [] };
    }
  }

  save() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf-8');
    fs.renameSync(tmp, this.filePath);
  }

  getPending() {
    return [...this.state.pending];
  }

  getApproved() {
    return [...this.state.approved];
  }

  validateName(rawName, coreTeam = []) {
    const trimmed = String(rawName || '').trim();
    if (!trimmed) {
      return { ok: false, error: 'Format: `!titip <Nama>` (contoh: `!titip Ilham`).' };
    }
    if (/^[!/]/.test(trimmed) || /https?:\/\//i.test(trimmed)) {
      return { ok: false, error: 'Nama tidak valid. Tulis nama biasa saja, contoh: `!titip Ilham`.' };
    }
    const display = toDisplayName(trimmed);
    if (display.length < 2 || display.length > 40) {
      return { ok: false, error: 'Panjang nama harus antara 2–40 karakter.' };
    }
    const low = display.toLowerCase();
    const inCore = (coreTeam || []).some(
      (m) =>
        (m.display || '').toLowerCase() === low ||
        (m.aliases || []).some((a) => String(a || '').toLowerCase() === low)
    );
    if (inCore) {
      return {
        ok: false,
        error: `Nama *${display}* sudah ada di tim inti permanen (otomatis ikut list tiap bimbingan).`,
      };
    }
    return { ok: true, display, aliases: buildAliases(display) };
  }

  requestTitip({ rawName, requesterJid, requesterPn = '', requesterName = '', coreTeam = [] }) {
    const senderKey = normalizeJid(requesterPn || requesterJid || '');
    const now = Date.now();
    const lastTs = this.lastRequestBySender.get(senderKey) || 0;
    if (senderKey && now - lastTs < this.requestCooldownMs) {
      const waitSec = Math.ceil((this.requestCooldownMs - (now - lastTs)) / 1000);
      return {
        ok: false,
        rateLimited: true,
        error: `Tunggu ${waitSec} detik sebelum mengirim permintaan titip lagi ya.`,
      };
    }

    const v = this.validateName(rawName, coreTeam);
    if (!v.ok) return v;

    const low = v.display.toLowerCase();
    if (this.state.approved.some((a) => a.display.toLowerCase() === low)) {
      return {
        ok: false,
        error: `Nama *${v.display}* sudah disetujui dan masuk antrean bimbingan berikutnya!`,
      };
    }

    const existingFromSender = this.state.pending.find((p) =>
      matchesRequester(p, { remoteJid: requesterJid, senderPn: requesterPn })
    );
    if (existingFromSender) {
      return {
        ok: false,
        duplicateSender: true,
        error: `Kamu masih punya permintaan titip yang menunggu ACC atas nama *${existingFromSender.display}*. Ketik \`!batal\` dulu jika ingin mengganti nama.`,
      };
    }

    if (this.state.pending.some((p) => p.display.toLowerCase() === low)) {
      return {
        ok: false,
        error: `Nama *${v.display}* sudah ada di antrean menunggu ACC Agus.`,
      };
    }

    if (this.state.pending.length >= this.maxPending) {
      return {
        ok: false,
        error: 'Antrean permintaan titip sedang penuh. Coba hubungi Agus langsung ya.',
      };
    }

    const entry = {
      id: `t${now.toString(36).slice(-5)}`,
      display: v.display,
      aliases: v.aliases,
      requesterJid: normalizeJid(requesterJid || ''),
      requesterPn: normalizeJid(requesterPn || ''),
      requesterName: String(requesterName || '').trim(),
      requestedAt: now,
    };

    if (senderKey) this.lastRequestBySender.set(senderKey, now);
    this.state.pending.push(entry);
    this.save();
    return { ok: true, entry };
  }

  addDirectApproved({ rawName, requesterName = 'Agus (Owner)', coreTeam = [] }) {
    const v = this.validateName(rawName, coreTeam);
    if (!v.ok) return v;

    const low = v.display.toLowerCase();
    if (this.state.approved.some((a) => a.display.toLowerCase() === low)) {
      return {
        ok: false,
        error: `Nama *${v.display}* sudah ada di daftar titipan aktif.`,
      };
    }
    if (this.state.approved.length >= this.maxApproved) {
      return {
        ok: false,
        error: `Batas maksimal titipan (${this.maxApproved} orang tambahan) sudah tercapai. Hapus dulu dengan \`!batal <nama>\` jika ingin mengganti.`,
      };
    }

    // Jika kebetulan ada di pending dengan nama sama, pindahkan dari pending agar bersih
    const pendingIdx = this.state.pending.findIndex((p) => p.display.toLowerCase() === low);
    let source = null;
    if (pendingIdx >= 0) {
      source = this.state.pending.splice(pendingIdx, 1)[0];
    }

    const entry = {
      id: source?.id || `t${Date.now().toString(36).slice(-5)}`,
      display: v.display,
      aliases: v.aliases,
      requesterJid: source?.requesterJid || '',
      requesterPn: source?.requesterPn || '',
      requesterName: source?.requesterName || requesterName,
      approvedAt: Date.now(),
      oneShot: true,
    };

    this.state.approved.push(entry);
    this.save();
    return { ok: true, entry, promotedFromPending: Boolean(source) };
  }

  findIndexByQuery(list, query = '') {
    const q = String(query || '').trim().toLowerCase();
    if (!q) {
      return list.length === 1 ? 0 : -1;
    }
    const asNum = Number(q);
    if (Number.isInteger(asNum) && asNum >= 1 && asNum <= list.length) {
      return asNum - 1;
    }
    let idx = list.findIndex((item) => item.id?.toLowerCase() === q || item.display.toLowerCase() === q);
    if (idx >= 0) return idx;
    idx = list.findIndex((item) => item.display.toLowerCase().includes(q));
    return idx;
  }

  approve(query = '') {
    if (this.state.pending.length === 0) {
      return { ok: false, error: 'Tidak ada permintaan titip yang sedang menunggu ACC.' };
    }

    const q = String(query || '').trim().toLowerCase();
    if (q === 'all' || q === 'semua') {
      const remainingCap = Math.max(0, this.maxApproved - this.state.approved.length);
      if (remainingCap === 0) {
        return {
          ok: false,
          error: `Batas maksimal titipan (${this.maxApproved} orang) sudah penuh.`,
        };
      }
      const toApprove = this.state.pending.splice(0, remainingCap);
      const approvedEntries = toApprove.map((p) => ({
        ...p,
        approvedAt: Date.now(),
        oneShot: true,
      }));
      this.state.approved.push(...approvedEntries);
      this.save();
      return { ok: true, entries: approvedEntries };
    }

    const idx = this.findIndexByQuery(this.state.pending, query);
    if (idx < 0) {
      if (!q && this.state.pending.length > 1) {
        return {
          ok: false,
          error: `Ada ${this.state.pending.length} permintaan menunggu ACC. Sebutkan nama atau nomornya, contoh: \`!acc 1\` atau \`!acc ${this.state.pending[0].display}\` (atau \`!acc all\`).`,
        };
      }
      return { ok: false, error: `Permintaan titip "${query}" tidak ditemukan di antrean pending.` };
    }

    if (this.state.approved.length >= this.maxApproved) {
      return {
        ok: false,
        error: `Batas maksimal titipan (${this.maxApproved} orang tambahan) sudah penuh. Hapus dulu dengan \`!batal <nama>\`.`,
      };
    }

    const item = this.state.pending.splice(idx, 1)[0];
    const approvedEntry = { ...item, approvedAt: Date.now(), oneShot: true };
    this.state.approved.push(approvedEntry);
    this.save();
    return { ok: true, entries: [approvedEntry] };
  }

  reject(query = '') {
    if (this.state.pending.length === 0) {
      return { ok: false, error: 'Tidak ada permintaan titip yang sedang menunggu ACC.' };
    }

    const q = String(query || '').trim().toLowerCase();
    if (q === 'all' || q === 'semua') {
      const rejected = this.state.pending.splice(0);
      this.save();
      return { ok: true, entries: rejected };
    }

    const idx = this.findIndexByQuery(this.state.pending, query);
    if (idx < 0) {
      if (!q && this.state.pending.length > 1) {
        return {
          ok: false,
          error: `Ada ${this.state.pending.length} permintaan menunggu ACC. Sebutkan nama/nomornya, contoh: \`!tolak 1\` atau \`!tolak all\`.`,
        };
      }
      return { ok: false, error: `Permintaan titip "${query}" tidak ditemukan di antrean pending.` };
    }

    const removed = this.state.pending.splice(idx, 1)[0];
    this.save();
    return { ok: true, entries: [removed] };
  }

  cancelByOwner(query = '') {
    const q = String(query || '').trim().toLowerCase();
    if (!q) {
      return { ok: false, error: 'Format: `!batal <nama>` atau `!batal all` untuk menghapus semua titipan.' };
    }

    if (q === 'all' || q === 'semua') {
      const removed = [...this.state.approved, ...this.state.pending];
      if (removed.length === 0) {
        return { ok: false, error: 'Daftar titipan & antrean pending sudah kosong.' };
      }
      this.state.approved = [];
      this.state.pending = [];
      this.save();
      return { ok: true, entries: removed };
    }

    const appIdx = this.findIndexByQuery(this.state.approved, query);
    if (appIdx >= 0) {
      const removed = this.state.approved.splice(appIdx, 1)[0];
      this.save();
      return { ok: true, entries: [removed], from: 'approved' };
    }

    const pendIdx = this.findIndexByQuery(this.state.pending, query);
    if (pendIdx >= 0) {
      const removed = this.state.pending.splice(pendIdx, 1)[0];
      this.save();
      return { ok: true, entries: [removed], from: 'pending' };
    }

    return {
      ok: false,
      error: `Nama "${query}" tidak ditemukan di daftar titipan. (Tim inti permanen tidak dapat dihapus lewat \`!batal\`.)`,
    };
  }

  cancelByRequester(info, query = '') {
    const q = String(query || '').trim().toLowerCase();
    const matchTarget = (item) => {
      if (!matchesRequester(item, info)) return false;
      if (!q) return true;
      return item.display.toLowerCase().includes(q);
    };

    const appIdx = this.state.approved.findIndex(matchTarget);
    if (appIdx >= 0) {
      const removed = this.state.approved.splice(appIdx, 1)[0];
      this.save();
      return { ok: true, entry: removed, from: 'approved' };
    }

    const pendIdx = this.state.pending.findIndex(matchTarget);
    if (pendIdx >= 0) {
      const removed = this.state.pending.splice(pendIdx, 1)[0];
      this.save();
      return { ok: true, entry: removed, from: 'pending' };
    }

    return { ok: false, notFound: true };
  }

  hasEntryForRequester(info) {
    return (
      this.state.approved.some((item) => matchesRequester(item, info)) ||
      this.state.pending.some((item) => matchesRequester(item, info))
    );
  }

  isTrustedRequester(info) {
    return this.state.approved.some((item) => matchesRequester(item, info));
  }

  /**
   * Gabungkan Tim Inti (selalu prioritas di depan!) + Titipan Disetujui.
   */
  getMergedTeam(coreTeam = []) {
    const extras = this.state.approved.map((a) => ({
      display: a.display,
      aliases: a.aliases || buildAliases(a.display),
      isTitip: true,
    }));
    return [...(coreTeam || []), ...extras];
  }

  /**
   * Auto-reset 1x pakai setelah sesi bimbingan PROD berhasil terkirim:
   * hanya hapus nama titipan yang oneShot=true (dan sudah terproses di sesi tersebut).
   */
  consumeApprovedAfterProdSubmit(addedMembers = []) {
    if (this.state.approved.length === 0) return [];
    const addedSet = new Set((addedMembers || []).map((n) => String(n || '').toLowerCase()));
    const consumed = [];
    const kept = [];

    for (const item of this.state.approved) {
      if (item.oneShot !== false && (addedSet.size === 0 || addedSet.has(item.display.toLowerCase()))) {
        consumed.push(item);
      } else {
        kept.push(item);
      }
    }

    if (consumed.length > 0) {
      this.state.approved = kept;
      this.save();
    }
    return consumed;
  }
}
