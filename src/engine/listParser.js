import { cleanInvisible } from '../wa/messageUtils.js';

const DAY_NAMES = ['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'];
const DAY_HEADER_RE =
  /^\s*(?:bimbingan\s+(?:online|offline|luring|daring)|kelas\s+[a-z0-9\s]+|(?:senin|selasa|rabu|kamis|jumat|sabtu|minggu)(?=[\s:(,.\-]|$)).*$/i;
const SLOT_LINE_RE = /^(\s*)(\d{1,3})\s*[.)]\s*(.*)$/;
const DST_LINE_RE = /^\s*dst\.?\s*$/i;
const STOP_MARKER_RE = /^\s*(full|stop|penuh|closed|tutup)\s*[.!]*\s*$/i;
const FOOTER_START_RE = /^\s*(rule|note|catatan|nb|ket(?:erangan)?|penting|info)\s*:/i;
const QUOTA_RE =
  /(?:kuota\s*(?:maks\.?|max\.?|maksimal)?|maks\.?|max\.?|maksimal|terbatas(?:\s+(?:untuk|unt))?)\s*(?:untuk|unt)?\s*(\d{1,3})\s*(?:orang|org|mhs|mahasiswa|seat)?/i;

function normalizeTextForMatch(str = '') {
  return cleanInvisible(str)
    .toLowerCase()
    .replace(/[\\`*_{}[\]()~>#+\-=|!?:;.,"'’‘“”/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractQuota(text = '') {
  const cleaned = cleanInvisible(text);
  const match = cleaned.match(QUOTA_RE);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 && num <= 200 ? num : null;
}

export function isSectionHeaderLine(line = '') {
  const trimmed = cleanInvisible(line).trim();
  if (!trimmed) return false;
  if (trimmed.length > 110) return false;
  if (SLOT_LINE_RE.test(trimmed)) return false;
  if (FOOTER_START_RE.test(trimmed)) return false;
  if (STOP_MARKER_RE.test(trimmed)) return false;
  if (/^(assalamu|waalaikum|insyaall?oh|besok|saya\s+buka|silah?kan|mohon\s+maaf|bagi\s+yg|buat\s+yang|dalam\s+rangka|hari\s+senin)/i.test(trimmed)) {
    return false;
  }
  if (!DAY_HEADER_RE.test(trimmed)) return false;

  // Pastikan kalimat seperti "Senin besok tidak ada bimbingan" tidak salah dianggap header
  if (/^(?:senin|selasa|rabu|kamis|jumat|sabtu|minggu)\b/i.test(trimmed)) {
    const looksLikeHeader =
      trimmed.includes(':') ||
      /\(/.test(trimmed) ||
      /\bpkl\.?/i.test(trimmed) ||
      /\bjam\s+\d/i.test(trimmed) ||
      /\bmaks\.?|max\.?|kuota|orang|org|khusus|online|offline/i.test(trimmed) ||
      trimmed.split(/\s+/).length <= 5;
    return looksLikeHeader;
  }

  return true;
}

export function parseListMessage(rawText = '') {
  const text = cleanInvisible(rawText);
  const lines = text.split('\n');
  const globalQuota = extractQuota(text);

  const sections = [];
  let currentSection = null;
  let inFooter = false;
  let hasAnySlot = false;
  const headerLines = [];

  function startSection(titleLine, lineIndex) {
    const sec = {
      title: titleLine,
      headerLineIndex: lineIndex,
      endLineIndex: lineIndex,
      quota: extractQuota(titleLine),
      hasExplicitHeader: Boolean(titleLine),
      isStopped: false,
      stopLineIndex: -1,
      slots: [], // { lineIndex, num, rawName, isEmpty, afterStop }
      dstLineIndex: -1,
      lastSlotLineIndex: -1,
    };
    sections.push(sec);
    currentSection = sec;
    return sec;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (FOOTER_START_RE.test(trimmed)) {
      // Footer seperti RULE: / Note: tidak memutus section jika belum ada slot sama sekali,
      // namun menandakan akhir area daftar bila sudah ada section/slot.
      if (sections.length > 0 || hasAnySlot) {
        inFooter = true;
        currentSection = null;
      } else {
        headerLines.push(trimmed);
      }
      continue;
    }

    if (inFooter) {
      continue;
    }

    const slotMatch = line.match(SLOT_LINE_RE);
    if (slotMatch) {
      hasAnySlot = true;
      if (!currentSection) {
        startSection('', -1);
      }
      const num = Number(slotMatch[2]);
      const rawName = slotMatch[3].trim();
      const isEmpty = rawName.replace(/[\\\s._-]+/g, '').length === 0;
      currentSection.slots.push({
        lineIndex: i,
        num,
        rawName,
        isEmpty,
        afterStop: currentSection.isStopped,
      });
      currentSection.lastSlotLineIndex = i;
      currentSection.endLineIndex = i;
      continue;
    }

    if (DST_LINE_RE.test(trimmed) && currentSection) {
      currentSection.dstLineIndex = i;
      currentSection.endLineIndex = i;
      continue;
    }

    if (STOP_MARKER_RE.test(trimmed) && currentSection) {
      currentSection.isStopped = true;
      currentSection.stopLineIndex = i;
      currentSection.endLineIndex = i;
      continue;
    }

    if (isSectionHeaderLine(line)) {
      startSection(trimmed, i);
      continue;
    }

    if (!trimmed) {
      if (currentSection && currentSection.slots.length === 0) {
        continue;
      }
      continue;
    }

    // Baris teks biasa sebelum section / slot pertama dianggap header pengumuman
    if (sections.length === 0 && !hasAnySlot) {
      headerLines.push(trimmed);
    } else if (currentSection && currentSection.slots.length > 0 && currentSection.isStopped) {
      // Baris setelah FULL/Stop yang bukan section header baru (mis. catatan kecil)
      currentSection.endLineIndex = i;
    }
  }

  // Hitung metrik efektif setiap section
  const activeSections = sections.filter((s) => s.hasExplicitHeader || s.slots.length > 0);
  const isMultiSection = activeSections.filter((s) => s.hasExplicitHeader).length >= 2;

  for (const sec of activeSections) {
    const activeSlots = sec.slots.filter((sl) => !sl.afterStop);
    const filledSlots = activeSlots.filter((sl) => !sl.isEmpty);
    const emptyActiveSlots = activeSlots.filter((sl) => sl.isEmpty);

    // Jika template berisi beberapa baris kosong berurutan (>= 2) tanpa teks kuota eksplisit,
    // anggap jumlah baris template sebagai kuota sementara.
    let templateQuota = null;
    if (sec.slots.length >= 2 && emptyActiveSlots.length >= 1 && !sec.isStopped && sec.dstLineIndex === -1) {
      const maxNum = Math.max(...activeSlots.map((sl) => sl.num));
      templateQuota = maxNum;
    }

    let effectiveQuota = sec.quota ?? (isMultiSection ? templateQuota : globalQuota ?? templateQuota);
    if (effectiveQuota === null && isMultiSection && globalQuota !== null) {
      // Kasus UTS: "terbatas 10 orang ... Senin: Selasa: Rabu: Kamis:"
      effectiveQuota = globalQuota;
    }

    sec.effectiveQuota = effectiveQuota;
    sec.filledCount = filledSlots.length;
    sec.activeSlots = activeSlots;
    sec.filledSlots = filledSlots;
    sec.emptyActiveSlots = emptyActiveSlots;

    if (sec.isStopped) {
      sec.remainingSlots = 0;
    } else if (effectiveQuota !== null) {
      sec.remainingSlots = Math.max(0, effectiveQuota - filledSlots.length);
    } else {
      sec.remainingSlots = Infinity;
    }
  }

  const headerFingerprint = normalizeTextForMatch(headerLines.slice(0, 3).join(' ')).slice(0, 140);

  return {
    rawText: text,
    lines,
    headerLines,
    headerFingerprint,
    globalQuota,
    hasAnySlot,
    isMultiSection,
    sections: activeSections,
  };
}

export function memberMatchesText(member, entryText = '') {
  const normalized = normalizeTextForMatch(entryText);
  if (!normalized) return false;
  const aliases = [member.display, ...(member.aliases || [])]
    .map((a) => normalizeTextForMatch(a))
    .filter(Boolean);

  for (const alias of aliases) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`);
    if (re.test(normalized)) return true;
  }
  return false;
}

export function findPresentTeamMembers(parsed, team) {
  const present = new Set();
  for (const sec of parsed.sections) {
    for (const slot of sec.slots) {
      if (slot.isEmpty || slot.afterStop) continue;
      for (const member of team) {
        if (memberMatchesText(member, slot.rawName)) {
          present.add(member.display);
        }
      }
    }
  }
  return present;
}

export function getListProgressScore(parsed) {
  let filled = 0;
  for (const sec of parsed.sections) {
    filled += sec.slots.filter((s) => !s.isEmpty).length;
  }
  return filled;
}

export function getHeaderSimilarity(a = '', b = '') {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.9;

  const setA = new Set(a.split(' ').filter((w) => w.length >= 3));
  const setB = new Set(b.split(' ').filter((w) => w.length >= 3));
  if (setA.size === 0 || setB.size === 0) return 0;

  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap++;
  }
  return overlap / Math.min(setA.size, setB.size);
}

function getDayRank(title = '', preferredDays = []) {
  const low = title.toLowerCase();
  for (let i = 0; i < preferredDays.length; i++) {
    if (low.includes(preferredDays[i].toLowerCase())) return i;
  }
  for (let i = 0; i < DAY_NAMES.length; i++) {
    if (low.includes(DAY_NAMES[i])) return preferredDays.length + i;
  }
  return preferredDays.length + 50;
}

export function isSectionExcluded(section, parsed, excludeKeywords = []) {
  const haystack = normalizeTextForMatch(
    section.hasExplicitHeader ? section.title : parsed.headerLines.join(' ')
  );
  if (!haystack) return null;

  for (const kw of excludeKeywords) {
    const normKw = normalizeTextForMatch(kw);
    if (normKw && haystack.includes(normKw)) {
      return kw;
    }
  }
  return null;
}

export function buildUpdatedListText(parsed, team, rules = {}, options = {}) {
  const excludeKeywords = rules.excludeSectionKeywords || [];
  const preferredDays = rules.preferredDays || [];
  const partialFill = rules.partialFillWhenLowQuota !== false;
  const hardCapQuota = Number.isFinite(options.hardCapQuota) ? options.hardCapQuota : null;

  const alreadyPresentSet = findPresentTeamMembers(parsed, team);
  const alreadyPresent = team.filter((m) => alreadyPresentSet.has(m.display)).map((m) => m.display);
  const missingMembers = team.filter((m) => !alreadyPresentSet.has(m.display));

  if (missingMembers.length === 0) {
    return {
      ok: true,
      changed: false,
      skipReason: 'ALREADY_ALL_PRESENT',
      targetSection: null,
      addedMembers: [],
      alreadyPresent,
      outputText: parsed.rawText,
    };
  }

  if (parsed.sections.length === 0) {
    return {
      ok: false,
      changed: false,
      skipReason: 'NO_LIST_SECTIONS',
      targetSection: null,
      addedMembers: [],
      alreadyPresent,
      outputText: parsed.rawText,
    };
  }

  const candidates = [];
  const excludedReasons = [];

  for (let idx = 0; idx < parsed.sections.length; idx++) {
    const sec = parsed.sections[idx];
    const excludedBy = isSectionExcluded(sec, parsed, excludeKeywords);
    if (excludedBy) {
      excludedReasons.push(`${sec.title || 'utama'}: "${excludedBy}"`);
      continue;
    }

    let quota = sec.effectiveQuota;
    if (hardCapQuota !== null) {
      quota = quota === null ? hardCapQuota : Math.min(quota, hardCapQuota);
    }

    const remaining = sec.isStopped
      ? 0
      : quota === null
        ? Infinity
        : Math.max(0, quota - sec.filledCount);

    if (remaining <= 0) {
      continue;
    }

    if (!partialFill && remaining < missingMembers.length) {
      continue;
    }

    const fitsAll = remaining >= missingMembers.length;
    const isClassSpecific = /\bkelas\b/i.test(sec.title);
    const dayRank = getDayRank(sec.title || parsed.headerLines.join(' '), preferredDays);

    candidates.push({
      idx,
      sec,
      quota,
      remaining,
      fitsAll,
      isClassSpecific,
      dayRank,
    });
  }

  if (candidates.length === 0) {
    const allExcluded = excludedReasons.length === parsed.sections.length && excludedReasons.length > 0;
    return {
      ok: false,
      changed: false,
      skipReason: allExcluded ? 'EXCLUDED_CATEGORY' : 'FULL_OR_INSUFFICIENT_QUOTA',
      detail: excludedReasons.join('; '),
      targetSection: null,
      addedMembers: [],
      alreadyPresent,
      outputText: parsed.rawText,
    };
  }

  candidates.sort((a, b) => {
    if (a.fitsAll !== b.fitsAll) return a.fitsAll ? -1 : 1;
    if (a.isClassSpecific !== b.isClassSpecific) return a.isClassSpecific ? 1 : -1;
    if (a.dayRank !== b.dayRank) return a.dayRank - b.dayRank;
    return a.idx - b.idx;
  });

  const chosen = candidates[0];
  const sec = chosen.sec;
  const maxAdd = chosen.remaining === Infinity ? missingMembers.length : chosen.remaining;
  const toAdd = missingMembers.slice(0, maxAdd);

  if (toAdd.length === 0) {
    return {
      ok: false,
      changed: false,
      skipReason: 'FULL_OR_INSUFFICIENT_QUOTA',
      targetSection: sec.title || 'utama',
      addedMembers: [],
      alreadyPresent,
      outputText: parsed.rawText,
    };
  }

  const outLines = [...parsed.lines];
  const addedMembers = [];
  let queueIdx = 0;

  // 1) Isi slot bernomor kosong yang valid terlebih dahulu (sebelum FULL/Stop & dalam batas kuota)
  const usedNums = new Set(sec.filledSlots.map((s) => s.num));
  const reusableEmptySlots = sec.emptyActiveSlots.filter((sl) => {
    if (chosen.quota !== null && sl.num > chosen.quota) return false;
    return true;
  });

  for (const sl of reusableEmptySlots) {
    if (queueIdx >= toAdd.length) break;
    // Jika mahasiswa lain sempat menulis nomor duplikat (mis. "3. Aldela" lalu "3."),
    // jangan pakai nomor yang sudah terisi — kita hapus/ganti nanti lewat append yang rapi.
    if (usedNums.has(sl.num)) continue;

    const match = outLines[sl.lineIndex].match(/^(\s*\d{1,3}\s*[.)])/);
    const prefix = match ? match[1] : `${sl.num}.`;
    const member = toAdd[queueIdx++];
    outLines[sl.lineIndex] = `${prefix} ${member.display}`;
    usedNums.add(sl.num);
    addedMembers.push(member.display);
  }

  // 2) Sisa anggota yang belum tertampung di baris kosong -> tambahkan di bawah slot terakhir (atau di bawah header section kosong)
  const remainingToAppend = toAdd.slice(queueIdx);
  if (remainingToAppend.length > 0) {
    const highestNum =
      sec.filledSlots.length > 0
        ? Math.max(...sec.filledSlots.map((s) => s.num))
        : sec.activeSlots.length > 0
          ? Math.max(
              ...sec.activeSlots
                .filter((s) => !s.isEmpty || usedNums.has(s.num))
                .map((s) => s.num),
              0
            )
          : 0;

    let nextNum = Math.max(highestNum, ...Array.from(usedNums), 0) + 1;
    const newLines = remainingToAppend.map((member) => {
      addedMembers.push(member.display);
      return `${nextNum++}. ${member.display}`;
    });

    if (sec.dstLineIndex !== -1) {
      // Sisipkan sebelum "dst."
      outLines.splice(sec.dstLineIndex, 0, ...newLines);
    } else if (sec.lastSlotLineIndex !== -1) {
      outLines.splice(sec.lastSlotLineIndex + 1, 0, ...newLines);
    } else if (sec.headerLineIndex !== -1) {
      outLines.splice(sec.headerLineIndex + 1, 0, ...newLines);
    }
  }

  // Rapikan jika ada baris kosong duplikat yang nomornya sudah terpakai (contoh: "3. Aldela", "3.")
  const duplicateBlankLineIndexes = new Set(
    sec.emptyActiveSlots
      .filter((sl) => usedNums.has(sl.num) && !reusableEmptySlots.some((r) => r.lineIndex === sl.lineIndex && !usedNums.has(r.num)))
      .filter((sl) => sec.filledSlots.some((f) => f.num === sl.num))
      .map((sl) => sl.lineIndex)
  );
  const finalOutput = outLines
    .filter((_, idx) => !duplicateBlankLineIndexes.has(idx))
    .join('\n');
  const remainingAfter =
    chosen.remaining === Infinity ? Infinity : Math.max(0, chosen.remaining - addedMembers.length);

  return {
    ok: true,
    changed: addedMembers.length > 0,
    skipReason: null,
    targetSection: sec.title || 'utama',
    addedMembers,
    alreadyPresent,
    remainingSlotsBefore: chosen.remaining,
    remainingSlotsAfter: remainingAfter,
    outputText: finalOutput,
  };
}
