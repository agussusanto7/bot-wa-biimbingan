import fs from 'node:fs';
import { classifyMessage } from '../src/engine/classifier.js';
import { buildUpdatedListText } from '../src/engine/listParser.js';
import { cleanInvisible } from '../src/wa/messageUtils.js';

const team = [
  { display: 'Vinito', aliases: ['vinito', 'vito', 'vinito adrian', 'vinito adrian prakoso'] },
  { display: 'Agus', aliases: ['agus', 'agus susanto'] },
  { display: 'Richa', aliases: ['richa', 'richa cinta', 'richa cinta sari'] },
];

const rules = {
  excludeSectionKeywords: [
    'sudah daftar sidang',
    'sdh daftar sidang',
    'bab 4',
    'siap sidang',
    'jalur publikasi',
    'belum pernah bimbingan',
    'kendala isi samanta',
  ],
  preferredDays: ['kamis', 'jumat', 'rabu', 'selasa', 'senin'],
  partialFillWhenLowQuota: true,
};

const raw = fs.readFileSync('chat.md', 'utf-8');
const blocks = raw.split(/\n(?=\[\d)/);

let openCount = 0;
let closeCount = 0;
let stopCount = 0;
let missedWithList = 0;

console.log('=== REPLAY SEMUA PESAN DOSEN DI chat.md ===\n');

for (const b of blocks) {
  const marker = '**ibu Nurhay Dosen Pembimbing:**';
  if (!b.includes(marker)) continue;
  const idx = b.indexOf(marker);
  const body = b.slice(idx + marker.length).replace(/\n---\n[\s\S]*$/, '').trim();
  if (!body || body.startsWith('>')) continue;

  const isForwarded = /^\[Forwarded\]/i.test(body);
  const isPoll = /^\*\*Poll:/i.test(body);
  const info = {
    text: cleanInvisible(body),
    isForwarded,
    isPoll,
    isReaction: false,
    isRevoke: false,
  };

  const cls = classifyMessage({
    info,
    isAllowedTriggerSender: true,
    isTestMode: false,
    activeSession: null,
    team,
  });

  const preview = body.replace(/\n/g, ' / ').slice(0, 90);

  if (cls.type === 'OPEN_LIST') {
    openCount++;
    const res = buildUpdatedListText(cls.parsed, team, rules);
    console.log(
      `[OPEN_LIST] ok=${res.ok} sec="${res.targetSection || ''}" add=${JSON.stringify(
        res.addedMembers
      )} skip=${res.skipReason || '-'} | ${preview}`
    );
  } else if (cls.type === 'CLOSE_SESSION') {
    closeCount++;
    console.log(`[CLOSE    ] ${cls.reason} | ${preview}`);
  } else if (cls.type === 'STOP_AT_NUMBER') {
    stopCount++;
    console.log(`[STOP_AT  ] nomor=${cls.stopAtNumber} | ${preview}`);
  } else if (/(^|\n)\s*1\.\s*/.test(body) && !isForwarded) {
    missedWithList++;
    console.log(`[SKIP_1.  ] ${cls.reason} | ${preview}`);
  }
}

console.log(
  `\nRingkasan: OPEN_LIST=${openCount}, CLOSE=${closeCount}, STOP_AT=${stopCount}, SKIP_1.=${missedWithList}`
);
