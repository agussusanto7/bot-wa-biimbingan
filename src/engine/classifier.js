import { parseListMessage, getHeaderSimilarity, getListProgressScore } from './listParser.js';

const OPEN_INTENT_RE =
  /(?:buka|dibuka|membuka)\s+(?:jadwal\s+)?bimbingan|silah?kan\s+(?:tulis|list|isi)\s+nama|(?:bisa|bs)\s+(?:tulis|list|isi)\s+nama|bagi\s+(?:yg|yang)\s+belum\s+kebagian\s+bimbingan|daftar\s+bimbingan/i;

const TRAP_PATTERNS = [
  /informasi\s+dan\s+pengumuman\s+tugas\s+akhir/i,
  /nama2\s+berikut|nama-nama\s+berikut/i,
  /harap\s+segera\s+mengisi\s+samanta/i,
  /aturan\s+baru\s+dr\s+koordinator/i,
  /terhitung\s+mulai\s+1\s+desember/i,
];

const STOP_AT_RE = /\bstop\s+di\s+(?:no\.?|nomor)\s*(\d{1,3})\b/i;
const CLOSE_STANDALONE_RE =
  /\b(?:closed|ditutup)\b|\bstop\s+dulu\b|\bdaftar\s+bimbingan\s+(?:minggu\s+ini\s+)?(?:closed|tutup)\b/i;
const CANCEL_RE =
  /\b(?:bimbingan\s+(?:minggu|hari)\s+ini\s+(?:belum\s+bisa|batal|tidak\s+ada|ditiadakan))\b/i;
const IMPORTANT_INFO_RE =
  /sorry\s+guys\s+maksudnya|update\s+info|ditunda|dimajukan|di\s*geser|bit\.ly\/|meet\.google|zoom\.us|kasih\s+emot|ruang\s+\d|poll:/i;

function isFreshOpeningTemplate(parsed) {
  if (parsed.sections.length === 0) return false;
  const filled = getListProgressScore(parsed);
  if (filled === 0) return true;
  // Dosen kadang mengirim ulang list yang sudah diisi beberapa orang dan masih terbuka
  return parsed.sections.some((s) => s.remainingSlots > 0 && !s.isStopped);
}

export function classifyMessage({
  info,
  isAllowedTriggerSender,
  isTestMode,
  activeSession,
  team,
}) {
  const text = info?.text || '';
  if (!text) {
    if (info?.isRevoke) {
      return { type: 'REVOKE', revokedId: info.revokedId };
    }
    return { type: 'IGNORE', reason: 'EMPTY_TEXT' };
  }

  if (info.isReaction) {
    return { type: 'IGNORE', reason: 'REACTION' };
  }

  if (info.isPoll) {
    return { type: 'IMPORTANT_INFO', reason: 'POLL' };
  }

  const lower = text.toLowerCase();
  const parsed = parseListMessage(text);
  const sameGroupAsActive =
    !activeSession?.groupJid || !info?.remoteJid || activeSession.groupJid === info.remoteJid;
  const matchesActiveHeader =
    sameGroupAsActive &&
    activeSession?.status &&
    activeSession.status !== 'CLOSED' &&
    parsed.sections.length > 0 &&
    getHeaderSimilarity(parsed.headerFingerprint, activeSession.headerFingerprint) >= 0.65;

  // Cek pesan penutupan / stop di nomor tertentu (hanya valid dari trigger sender)
  if (isAllowedTriggerSender) {
    const stopAtMatch = text.match(STOP_AT_RE);
    if (stopAtMatch) {
      return {
        type: 'STOP_AT_NUMBER',
        stopAtNumber: Number(stopAtMatch[1]),
      };
    }

    // Hati-hati: pesan "Ok ya.. CLOSED" itu penutup sesi,
    // tetapi pesan pembuka baru yang kebetulan menyebut "CLOSED" jarang terjadi.
    const looksLikePureClose =
      CLOSE_STANDALONE_RE.test(text) && !parsed.hasAnySlot && parsed.sections.length === 0;
    if (looksLikePureClose) {
      return { type: 'CLOSE_SESSION', reason: 'LECTURER_CLOSED' };
    }

    if (
      CANCEL_RE.test(text) &&
      !OPEN_INTENT_RE.test(text) &&
      parsed.sections.length === 0
    ) {
      return { type: 'CLOSE_SESSION', reason: 'LECTURER_CANCELLED' };
    }
  }

  // Filter pesan jebakan non-list (forward pengumuman TA, daftar mahasiswa belum isi samanta, dll.)
  if (info.isForwarded && !isTestMode) {
    return { type: 'IGNORE', reason: 'FORWARDED_MESSAGE' };
  }
  if (info.isForwarded && isTestMode && !OPEN_INTENT_RE.test(text)) {
    return { type: 'IGNORE', reason: 'FORWARDED_MESSAGE' };
  }
  if (TRAP_PATTERNS.some((re) => re.test(text))) {
    return { type: 'IGNORE', reason: 'TRAP_PATTERN' };
  }

  const filledCount = getListProgressScore(parsed);
  const hasOpeningIntent = OPEN_INTENT_RE.test(text);
  const hasListStructure =
    parsed.sections.length > 0 &&
    (parsed.hasAnySlot || parsed.sections.filter((s) => s.hasExplicitHeader).length >= 2);

  // Jika pengirim trigger mengirim template pembuka KOSONG baru (0 nama terisi + kalimat buka bimbingan),
  // SELALU perlakukan sebagai pembukaan sesi baru (OPEN_LIST) — mencegah bentrok antar minggu
  // saat sesi minggu sebelumnya tidak pernah mendapat pesan "CLOSED".
  const isFreshEmptyReopen =
    isAllowedTriggerSender &&
    hasOpeningIntent &&
    hasListStructure &&
    filledCount === 0 &&
    isFreshOpeningTemplate(parsed);

  if (isFreshEmptyReopen) {
    return { type: 'OPEN_LIST', parsed };
  }

  // Di mode TEST, satu akun (Agus siuu Bot) bisa mensimulasikan dosen DAN mahasiswa.
  // Jika pesan cocok dengan header sesi aktif dan berisi lebih banyak nama (atau merupakan edit list),
  // prioritaskan sebagai LIST_UPDATE agar tidak memicu sesi baru!
  if (matchesActiveHeader && parsed.hasAnySlot) {
    if (!isAllowedTriggerSender) {
      return { type: 'LIST_UPDATE', parsed };
    }
    if (isTestMode && filledCount > 0) {
      return { type: 'LIST_UPDATE', parsed };
    }
    // Di PROD, jika dosen sendiri mengirim ulang list yang sudah terisi (contoh: Sep 23 memisahkan Kamis/Jumat atau menaruh FULL),
    // treat sebagai LIST_UPDATE yang punya prioritas tinggi (koreksi resmi dosen!).
    if (!isTestMode && activeSession.status !== 'IDLE') {
      return { type: 'LECTURER_LIST_UPDATE', parsed };
    }
  }

  // Cek apakah ini pembukaan list bimbingan baru
  if (isAllowedTriggerSender && hasOpeningIntent && hasListStructure && isFreshOpeningTemplate(parsed)) {
    return { type: 'OPEN_LIST', parsed };
  }

  // Update list dari anggota lain walau header sedikit terpotong (fallback: punya >=2 slot dan mirip sesi aktif)
  if (
    !isAllowedTriggerSender &&
    sameGroupAsActive &&
    activeSession &&
    activeSession.status !== 'CLOSED' &&
    parsed.hasAnySlot &&
    getHeaderSimilarity(parsed.headerFingerprint, activeSession.headerFingerprint) >= 0.4
  ) {
    return { type: 'LIST_UPDATE', parsed };
  }

  // Cek mention ke salah satu anggota tim atau info penting dari dosen
  const teamNames = (team || []).map((m) => m.display.toLowerCase());
  const mentionsTeam = teamNames.some((n) => lower.includes(`@${n}`));
  if (isAllowedTriggerSender && (IMPORTANT_INFO_RE.test(text) || mentionsTeam)) {
    return { type: 'IMPORTANT_INFO', reason: mentionsTeam ? 'MENTION' : 'SCHEDULE_INFO' };
  }

  if (mentionsTeam) {
    return { type: 'IMPORTANT_INFO', reason: 'MENTION' };
  }

  return { type: 'IGNORE', reason: 'NORMAL_CHAT' };
}
