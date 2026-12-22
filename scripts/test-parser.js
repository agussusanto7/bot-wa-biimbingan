import assert from 'node:assert/strict';
import { parseListMessage, buildUpdatedListText } from '../src/engine/listParser.js';
import { classifyMessage } from '../src/engine/classifier.js';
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

let passed = 0;

function runTest(name, fn) {
  fn();
  passed++;
  console.log(`PASS  ${name}`);
}

function makeInfo(text, extra = {}) {
  return {
    id: 'msg-1',
    remoteJid: '12345@g.us',
    fromMe: false,
    participant: 'dosen@s.whatsapp.net',
    pushName: 'ibu Nurhay Dosen Pembimbing',
    timestampMs: Date.now(),
    text: cleanInvisible(text),
    isForwarded: false,
    isPoll: false,
    isReaction: false,
    isRevoke: false,
    ...extra,
  };
}

// 1. Pembuka list kosong tunggal "1." (contoh asli 15 Des 2026)
runTest('1. 15 Des - Single empty "1." with quota 10', () => {
  const msg = `Assalamualaikum.
Saya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang, diutamakan unt yg minggu lalu belum kebagian bimbingan ya):

1.`;
  const cls = classifyMessage({ info: makeInfo(msg), isAllowedTriggerSender: true, isTestMode: false, activeSession: null, team });
  assert.equal(cls.type, 'OPEN_LIST');
  const res = buildUpdatedListText(cls.parsed, team, rules);
  assert.equal(res.ok, true);
  assert.deepEqual(res.addedMembers, ['Vinito', 'Agus', 'Richa']);
  assert.match(res.outputText, /1\. Vinito\n2\. Agus\n3\. Richa/);
});

// 2. Template bernomor 1..5 (contoh asli 7 Okt 2026)
runTest('2. 7 Okt - Pre-numbered 1..5 with max 5 orang', () => {
  const msg = `Assalamualaikum,

Besok saya buka bimbingan ya, pkl. 7.30 - 8.30 wib (terbatas untuk max. 5 orang). Silahkan tulis nama bagi yang mau bimbingan:
1.
2.
3.
4.
5.

Note: untuk yang lain sementara bisa bimbingan online Jumat pagi.`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.deepEqual(res.addedMembers, ['Vinito', 'Agus', 'Richa']);
  assert.match(res.outputText, /1\. Vinito\n2\. Agus\n3\. Richa\n4\.\n5\./);
  assert.match(res.outputText, /Note: untuk yang lain/);
});

// 3. Race condition sudah terisi 1..3 + sisa 2 slot dari max 5 (partial fill)
runTest('3. Partial fill when only 2 slots left', () => {
  const msg = `Besok saya buka bimbingan ya, pkl. 7.30 - 8.30 wib (terbatas untuk max. 5 orang). Silahkan tulis nama bagi yang mau bimbingan:
1. Bintang
2. Deysen
3. Aldela
4.
5.`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.deepEqual(res.addedMembers, ['Vinito', 'Agus']);
  assert.equal(res.remainingSlotsAfter, 0);
  assert.match(res.outputText, /4\. Vinito\n5\. Agus/);
});

// 4. Salah satu teman sudah ada di list (dedupe alias!) + slot #5 bolong di tengah (15 Des)
runTest('4. Dedupe alias (Agus already listed) + blank middle slot #5', () => {
  const msg = `Assalamualaikum.
Saya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):

1.syifa
2. Nurul
3. Agus Susanto
4. richa
5. \u2060
6. \u2060diana
7. \u2060shinta
8. zaky
9. raihan
10. ryan\\`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.deepEqual(res.alreadyPresent, ['Agus', 'Richa']);
  assert.deepEqual(res.addedMembers, ['Vinito']);
  assert.match(res.outputText, /5\. Vinito/);
});

// 5. Multi-section: Selasa khusus bab 4 harus di-SKIP, pilih Senin (contoh asli 17 Nov / 9:52 AM)
runTest('5. Multi-section - Skip "khusus bab 4 & siap sidang", pick Senin', () => {
  const msg = `Assalamualaikum

Hari Senin dan Selasa insyaAlloh saya buka bimbingan. Silahkan tulis nama:

Senin (maks. 5 orang)
1.

Selasa(khusus yang sdh smp bab 4 dan siap sidang)
1.

Note: unt yg ikut kelas TKI B bisa bimbingan lgs setelah kuliah.`;
  const cls = classifyMessage({ info: makeInfo(msg), isAllowedTriggerSender: true, isTestMode: false, activeSession: null, team });
  assert.equal(cls.type, 'OPEN_LIST');
  const res = buildUpdatedListText(cls.parsed, team, rules);
  assert.equal(res.ok, true);
  assert.match(res.targetSection, /Senin/);
  assert.match(res.outputText, /Senin \(maks\. 5 orang\)\n1\. Vinito\n2\. Agus\n3\. Richa/);
  assert.match(res.outputText, /Selasa\(khusus yang sdh smp bab 4 dan siap sidang\)\n1\./);
});

// 6. Multi-section 7 Des: Selasa khusus yg sdh daftar sidang -> pilih Rabu!
runTest('6. 7 Des - Skip "khusus yg sdh daftar sidang", pick Rabu', () => {
  const msg = `Assalamualaikum.
InsyaAlloh minggu ini saya buka bimbingan ya

Selasa pkl. 08.30 -10.00 (khusus yg sdh daftar sidang):
1.

Rabu pkl. 09.00 -11.00 (kuota maks 10 orang):
1.`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.match(res.targetSection, /Rabu/);
  assert.match(res.outputText, /Rabu pkl\. 09\.00 -11\.00 \(kuota maks 10 orang\):\n1\. Vinito\n2\. Agus\n3\. Richa/);
});

// 7. Multi-section TANPA nomor "1." (contoh asli UTS 30 Okt 2026)
runTest('7. 30 Okt UTS - Multi-day sections without initial "1."', () => {
  const msg = `dalam rangka mempercepat proses penyelesaian TA, selama minggu UTS, saya buka bimbingan tiap hari tapi terbatas 10 orang, mulai pkl 12.30-14.00 wib. silahkan tulis nama (1 orang hanya bisa daftar 1x):

Senin:

Selasa:

Rabu:

Kamis:

RULE: Karena kuota terbatas unt 10 orang, yang tulis nama wajib hadir. Jika tidak maka dpt pinalty bimbingan lagi setelah 3 minggu kedepan.`;
  const cls = classifyMessage({ info: makeInfo(msg), isAllowedTriggerSender: true, isTestMode: false, activeSession: null, team });
  assert.equal(cls.type, 'OPEN_LIST');
  const res = buildUpdatedListText(cls.parsed, team, rules);
  assert.equal(res.ok, true);
  assert.match(res.targetSection, /Kamis/);
  assert.match(res.outputText, /Kamis:\n1\. Vinito\n2\. Agus\n3\. Richa/);
  assert.match(res.outputText, /RULE: Karena kuota terbatas/);
});

// 8. Pola "1. / 2. / dst." (contoh asli 8 Okt 2026)
runTest('8. 8 Okt - Continuation marker "dst."', () => {
  const msg = `Assalamualaikum, ada UPDATE info untuk jadwal bimbingan online ya. Silahkan tulis nama bagi yang mau bimbingan online:
1.
2.
dst.`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.deepEqual(res.addedMembers, ['Vinito', 'Agus', 'Richa']);
  assert.match(res.outputText, /1\. Vinito\n2\. Agus\n3\. Richa/);
});

// 9. Section Kamis sudah FULL, harus pindah ke Jumat yang masih kosong 3 seat (contoh 23 Sep)
runTest('9. 23 Sep - Kamis FULL, auto-pick Jumat with 3 empty seats', () => {
  const msg = `Kamis pkl.11.00 - 13.00 wib
1. Bintang Nazwar
2. Aglifah Alfarabi Basri
3. Akhmadani Bahaillah
4. Angga Dwi Prasetyo
5. Ferdhie Fadhila Ardiansyah
6. Iqbal Alfathi Bagarib
7. Senyiur Putri Hallinda
8. Richa Cinta Sari
9. Natasya Salsabila
10. Dino Alfian Zamri
FULL

Jumat pkl. 10.00 -11.00:
1. Muhammad Bayu Aji B.
2. Muhammad Aulia Rahman
3.
4.
5.`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.match(res.targetSection, /Jumat/);
  // Richa Cinta Sari sudah ada di Kamis (rule 1 orang 1x) -> hanya tambah Vinito & Agus di Jumat!
  assert.deepEqual(res.alreadyPresent, ['Richa']);
  assert.deepEqual(res.addedMembers, ['Vinito', 'Agus']);
  assert.match(res.outputText, /3\. Vinito\n4\. Agus\n5\./);
});

// 10. Trap: Forwarded Pengumuman TA (9 Des 2026) harus DITOLAK
runTest('10. Trap - Forwarded TA announcement rejected', () => {
  const msg = `[Forwarded] Informasi dan Pengumuman Tugas Akhir:
1. Terhitung mulai 1 Desember 2026 pengiriman telaah artikel ilmiah ditiadakan.
2. Mahasiswa membayar kontribusi publikasi.`;
  const cls = classifyMessage({
    info: makeInfo(msg, { isForwarded: true }),
    isAllowedTriggerSender: true,
    isTestMode: false,
    activeSession: null,
    team,
  });
  assert.equal(cls.type, 'IGNORE');
});

// 11. Trap: Daftar instruksi "Nama2 berikut harap segera mengisi samanta" (15 Okt) harus DITOLAK
runTest('11. Trap - Samanta reminder list rejected', () => {
  const msg = `Nama2 berikut dan yg barengan TA nya, harap segera mengisi samanta ya. Targetnya bulan depan sdh harus daftar sidang:

1. Yusron Nasrullah
2. Mahrus Mahbubi`;
  const cls = classifyMessage({ info: makeInfo(msg), isAllowedTriggerSender: true, isTestMode: false, activeSession: null, team });
  assert.equal(cls.type, 'IGNORE');
});

// 12. Trap: Kategori dikecualikan ("Yang belum pernah bimbingan") -> EXCLUDED_CATEGORY
runTest('12. Filter - "belum pernah bimbingan" excluded automatically', () => {
  const msg = `Yang belum pernah bimbingan sama sekali bs tulis nama disini:
1.`;
  const cls = classifyMessage({ info: makeInfo(msg), isAllowedTriggerSender: true, isTestMode: false, activeSession: null, team });
  assert.equal(cls.type, 'OPEN_LIST');
  const res = buildUpdatedListText(cls.parsed, team, rules);
  assert.equal(res.ok, false);
  assert.equal(res.skipReason, 'EXCLUDED_CATEGORY');
});

// 13. Trap: CLOSED message -> CLOSE_SESSION
runTest('13. Close - "Ok ya.. untuk daftar bimbingan minggu ini CLOSED"', () => {
  const msg = `Ok ya.. untuk daftar bimbingan minggu ini CLOSED`;
  const cls = classifyMessage({ info: makeInfo(msg), isAllowedTriggerSender: true, isTestMode: false, activeSession: { status: 'OPEN', headerFingerprint: 'test' }, team });
  assert.equal(cls.type, 'CLOSE_SESSION');
});

// 14. Stop di nomor X -> STOP_AT_NUMBER
runTest('14. Stop at number - "Stop di nomor 9 ya."', () => {
  const msg = `Stop di nomor 9 ya.`;
  const cls = classifyMessage({ info: makeInfo(msg), isAllowedTriggerSender: true, isTestMode: false, activeSession: { status: 'OPEN', headerFingerprint: 'test' }, team });
  assert.equal(cls.type, 'STOP_AT_NUMBER');
  assert.equal(cls.stopAtNumber, 9);
});

// 15. hardCapQuota dari "Stop di nomor 3" mencegah tambah saat sudah 3 orang
runTest('15. hardCapQuota blocks adding past stop limit', () => {
  const msg = `Saya buka bimbingan besok:
1. Syifa
2. Nurul
3. Akbar`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules, { hardCapQuota: 3 });
  assert.equal(res.ok, false);
  assert.equal(res.skipReason, 'FULL_OR_INSUFFICIENT_QUOTA');
});

// 16. TEST mode: satu akun (Agus siuu Bot) kirim update list dari sesi aktif dianggap LIST_UPDATE
runTest('16. TEST mode - Filled reply matching active session counts as LIST_UPDATE', () => {
  const openMsg = `Assalamualaikum.
Saya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):

1.`;
  const openCls = classifyMessage({ info: makeInfo(openMsg), isAllowedTriggerSender: true, isTestMode: true, activeSession: null, team });
  assert.equal(openCls.type, 'OPEN_LIST');

  const updateMsg = `Assalamualaikum.
Saya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):

1. Syifa`;
  const updCls = classifyMessage({
    info: makeInfo(updateMsg, { id: 'msg-2' }),
    isAllowedTriggerSender: true,
    isTestMode: true,
    activeSession: {
      status: 'QUEUED',
      headerFingerprint: openCls.parsed.headerFingerprint,
    },
    team,
  });
  assert.equal(updCls.type, 'LIST_UPDATE');
});

// 17. Semua slot penuh dengan "FULL" dan "Stop"
runTest('17. Full list with Stop marker returns FULL_OR_INSUFFICIENT_QUOTA', () => {
  const msg = `Besok Jumat dibuka bimbingan ya tp terbatas unt 5 orang dulu, silahkan tulis nama:

1. A
2. B
3. C
4. D
5. E
Stop`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, false);
  assert.equal(res.skipReason, 'FULL_OR_INSUFFICIENT_QUOTA');
});

// 18. Duplicate number typo ("3. Aldela", "3.") tidak merusak nama orang lain & hapus duplikat kosong
runTest('18. Handles duplicate number typo from another student', () => {
  const msg = `Besok saya buka bimbingan ya, pkl. 7.30 - 8.30 wib (terbatas untuk max. 5 orang). Silahkan tulis nama bagi yang mau bimbingan:
1. vinito adrian prakoso
2. Deysen
3. Aldela
3.
4.
5.`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.deepEqual(res.alreadyPresent, ['Vinito']);
  assert.deepEqual(res.addedMembers, ['Agus', 'Richa']);
  assert.match(res.outputText, /3\. Aldela\n4\. Agus\n5\. Richa/);
  assert.doesNotMatch(res.outputText, /\n3\.\s*\n/);
});

// 19. afterStop slot tidak dianggap "sudah masuk kuota" (Sep 23: Agus tertulis setelah FULL Kamis)
runTest('19. Name listed after FULL marker is NOT counted as already present', () => {
  const msg = `Kamis pkl.11.00 - 13.00 wib
1. Bintang
2. Aglifah
FULL

11. Agus Susanto

Jumat pkl. 10.00 -11.00:
1. Bayu
2.
3.
4.
5.`;
  const parsed = parseListMessage(msg);
  const res = buildUpdatedListText(parsed, team, rules);
  assert.equal(res.ok, true);
  assert.match(res.targetSection, /Jumat/);
  assert.deepEqual(res.addedMembers, ['Vinito', 'Agus', 'Richa']);
  assert.match(res.outputText, /2\. Vinito\n3\. Agus\n4\. Richa\n5\./);
});

// 20. Simulasi AutoLister race condition (mid-jitter update + post-send overwrite + max 1x koreksi)
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { SessionStore } from '../src/engine/sessionStore.js';
import { AutoLister } from '../src/engine/autoLister.js';

const tmpState = path.join(os.tmpdir(), `bot-wa-test-state-${Date.now()}.json`);
const store = new SessionStore(tmpState);
const sentMessages = [];
const simConfig = {
  dryRun: false,
  team,
  rules: {
    ...rules,
    jitterMs: [40, 50],
    correctJitterMs: [40, 50],
    allowAutoCorrectOverwrite: true,
    maxAutoCorrect: 1,
    postSendWatchSeconds: 5,
    beepsOnAction: false,
  },
};
const lister = new AutoLister({
  config: simConfig,
  sessionStore: store,
  sendText: async (text) => {
    sentMessages.push(text);
    return { key: { id: `sent-${sentMessages.length}` } };
  },
});

const openMsg = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1.`;
store.openSession({ msgId: 'open-1', parsed: parseListMessage(openMsg), timestampMs: Date.now(), senderJid: 'dosen@s.whatsapp.net' });
lister.scheduleAttempt();

// Mahasiswa lain kirim "1. Syifa" 10ms kemudian (di tengah jeda jitter)
await new Promise((r) => setTimeout(r, 10));
const midMsg = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1. Syifa`;
lister.handleIncomingListUpdate({ msgId: 'mhs-1', text: midMsg, parsed: parseListMessage(midMsg), fromSelf: false });

// Tunggu pengiriman pertama selesai
await new Promise((r) => setTimeout(r, 100));
assert.equal(sentMessages.length, 1);
assert.match(sentMessages[0], /1\. Syifa\n2\. Vinito\n3\. Agus\n4\. Richa/);
console.log('PASS  20a. AutoLister mid-jitter race merge (1. Syifa -> 2-4 tim)');

// Mahasiswa lain menimpa (mengirim versi lama tanpa tim kita)
const overwriteMsg = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1. Syifa\n2. Nurul`;
lister.handleIncomingListUpdate({ msgId: 'mhs-2', text: overwriteMsg, parsed: parseListMessage(overwriteMsg), fromSelf: false });

await new Promise((r) => setTimeout(r, 120));
assert.equal(sentMessages.length, 2);
assert.match(sentMessages[1], /1\. Syifa\n2\. Nurul\n3\. Vinito\n4\. Agus\n5\. Richa/);
console.log('PASS  20b. AutoLister overwrite detection + 1x auto-correction');

// Overwrite kedua kali -> harus berhenti karena maxAutoCorrect = 1
const overwriteMsg2 = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1. Syifa\n2. Nurul\n3. Budi`;
lister.handleIncomingListUpdate({ msgId: 'mhs-3', text: overwriteMsg2, parsed: parseListMessage(overwriteMsg2), fromSelf: false });
await new Promise((r) => setTimeout(r, 120));
assert.equal(sentMessages.length, 2);
console.log('PASS  20c. AutoLister respects maxAutoCorrect=1 cap');

lister.cancelPending('TEST_DONE');

// 21. Simulasi read + typing ("mengetik...") -> paused sebelum kirim
const presenceLog = [];
let readCount = 0;
const typingLister = new AutoLister({
  config: {
    dryRun: false,
    team,
    rules: {
      ...rules,
      simulateTyping: true,
      markReadBeforeReply: true,
      readDelayMs: [15, 20],
      jitterMs: [70, 80],
      correctJitterMs: [50, 60],
      postSendWatchSeconds: 1,
      beepsOnAction: false,
    },
  },
  sessionStore: store,
  sendText: async (text) => {
    presenceLog.push('send');
    return { key: { id: 'sent-typing-1' } };
  },
  sendPresence: async (state) => {
    presenceLog.push(state);
  },
  markRead: async () => {
    readCount++;
  },
});

store.openSession({ msgId: 'open-typing', parsed: parseListMessage(openMsg), timestampMs: Date.now(), senderJid: 'dosen@s.whatsapp.net' });
typingLister.scheduleAttempt({ triggerMsgKey: { id: 'open-typing' } });
await new Promise((r) => setTimeout(r, 150));
typingLister.cancelPending('TEST_DONE');

assert.equal(readCount, 1);
assert.equal(presenceLog[0], 'composing');
assert.ok(presenceLog.indexOf('paused') < presenceLog.indexOf('send'));
assert.ok(presenceLog.includes('send'));
console.log('PASS  21. AutoLister simulates markRead + composing -> paused -> send');

// 22. Opsi 2 (Gabungan Pintar): lindungi penghapusan sengaja & optOutMembers
const ownerNotifs = [];
const sentOpt2 = [];
const opt2Lister = new AutoLister({
  config: {
    dryRun: false,
    team,
    rules: {
      ...rules,
      jitterMs: [20, 30],
      correctJitterMs: [20, 30],
      allowAutoCorrectOverwrite: true,
      maxAutoCorrect: 1,
      overwriteWindowSeconds: 30,
      onlyAutoCorrectWhenAllAddedMissing: true,
      postSendWatchSeconds: 10,
      beepsOnAction: false,
    },
  },
  sessionStore: store,
  sendText: async (text) => {
    sentOpt2.push(text);
    return { key: { id: `opt2-${sentOpt2.length}` } };
  },
  onNotifyOwner: async (msg) => {
    ownerNotifs.push(msg);
  },
});

// 22a. Partial removal (Vinito dihapus, Agus & Richa masih ada) -> dianggap hapus sengaja, TIDAK ditambah ulang!
store.openSession({ msgId: 'open-22a', parsed: parseListMessage(openMsg), timestampMs: Date.now(), senderJid: 'dosen@s.whatsapp.net' });
opt2Lister.scheduleAttempt();
await new Promise((r) => setTimeout(r, 70));
assert.equal(sentOpt2.length, 1);

const partialEditMsg = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1. Agus\n2. Richa`;
opt2Lister.handleIncomingListUpdate({
  msgId: 'edit-partial',
  text: partialEditMsg,
  parsed: parseListMessage(partialEditMsg),
  fromSelf: false,
  senderName: 'Mahasiswa Lain',
});
await new Promise((r) => setTimeout(r, 70));
assert.equal(sentOpt2.length, 1); // Tidak boleh kirim ulang!
assert.deepEqual(store.getActiveSession().optOutMembers, ['Vinito']);
console.log('PASS  22a. Opsi 2 blocks auto-readd on partial removal (Vinito removed, Agus & Richa kept)');

// 22b. Lewat batas waktu (> 30 detik) meski semua 3 hilang -> TIDAK ditambah ulang!
store.openSession({ msgId: 'open-22b', parsed: parseListMessage(openMsg), timestampMs: Date.now(), senderJid: 'dosen@s.whatsapp.net' });
opt2Lister.scheduleAttempt();
await new Promise((r) => setTimeout(r, 70));
assert.equal(sentOpt2.length, 2);
store.setStatus('SUBMITTED', { submittedAt: Date.now() - 45_000 }); // simulasi 45 detik lalu

const lateEditMsg = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1. Syifa`;
opt2Lister.handleIncomingListUpdate({
  msgId: 'edit-late',
  text: lateEditMsg,
  parsed: parseListMessage(lateEditMsg),
  fromSelf: false,
  senderName: 'Syifa',
});
await new Promise((r) => setTimeout(r, 70));
assert.equal(sentOpt2.length, 2); // Tidak boleh kirim ulang karena lewat 30 detik!
console.log('PASS  22b. Opsi 2 blocks auto-readd after 30s race window expires');

// 22c & 22d. Trusted editor (mis. owner 280 / Vinito) hapus Vinito di detik ke-1 -> TIDAK ditambah ulang,
//            dan jika kemudian mahasiswa lain menimpa semua sisa (Agus & Richa) dalam <30 dtk,
//            koreksi HANYA mengembalikan Agus & Richa (TIDAK mengembalikan Vinito yang sudah opt-out)!
store.openSession({ msgId: 'open-22c', parsed: parseListMessage(openMsg), timestampMs: Date.now(), senderJid: 'dosen@s.whatsapp.net' });
opt2Lister.scheduleAttempt();
await new Promise((r) => setTimeout(r, 70));
assert.equal(sentOpt2.length, 3);

// Owner (280) hapus Vinito
opt2Lister.handleIncomingListUpdate({
  msgId: 'edit-owner-280',
  text: partialEditMsg,
  parsed: parseListMessage(partialEditMsg),
  fromSelf: false,
  isTrustedEditor: true,
  senderName: 'Agus Siuuuuuu (280)',
});
await new Promise((r) => setTimeout(r, 70));
assert.equal(sentOpt2.length, 3); // Tidak ditambah ulang!
assert.deepEqual(store.getActiveSession().optOutMembers, ['Vinito']);

// Simulasi status masih dalam jendela SUBMITTED lalu mahasiswa lain menimpa (menghapus Agus & Richa serentak)
store.setStatus('SUBMITTED', { submittedAt: Date.now() - 3000 });
opt2Lister.handleIncomingListUpdate({
  msgId: 'race-after-optout',
  text: lateEditMsg,
  parsed: parseListMessage(lateEditMsg),
  fromSelf: false,
  isTrustedEditor: false,
  senderName: 'Syifa',
});
await new Promise((r) => setTimeout(r, 90));
assert.equal(sentOpt2.length, 4);
assert.match(sentOpt2[3], /1\. Syifa\n2\. Agus\n3\. Richa/);
assert.doesNotMatch(sentOpt2[3], /Vinito/);
console.log('PASS  22c-d. Opsi 2 respects trusted editor (280/team) & never re-adds opted-out Vinito during later correction');

opt2Lister.cancelPending('TEST_DONE');

// 23. Isolasi grup & sesi minggu baru di PROD (tidak bentrok dengan sesi TEST / minggu lalu)
const prodOpenSameWording = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1.`;
const prodParsed = parseListMessage(prodOpenSameWording);

// 23a. Sesi lama dari grup TEST berbeda groupJid -> pesan di grup PROD harus OPEN_LIST baru!
const clsDiffGroup = classifyMessage({
  info: makeInfo(prodOpenSameWording, { remoteJid: 'grup-bu-nurhay@g.us' }),
  isAllowedTriggerSender: true,
  isTestMode: false,
  activeSession: {
    groupJid: 'grup-bot-wa-test@g.us',
    status: 'VERIFIED',
    headerFingerprint: prodParsed.headerFingerprint,
  },
  team,
});
assert.equal(clsDiffGroup.type, 'OPEN_LIST');
console.log('PASS  23a. Different groupJid (TEST vs PROD) always starts fresh OPEN_LIST');

// 23b. Minggu berikutnya di grup PROD sama, sesi lama masih VERIFIED (lupa CLOSED), dosen kirim template kosong baru "1." -> OPEN_LIST baru!
const clsNextWeek = classifyMessage({
  info: makeInfo(prodOpenSameWording, { remoteJid: 'grup-bu-nurhay@g.us' }),
  isAllowedTriggerSender: true,
  isTestMode: false,
  activeSession: {
    groupJid: 'grup-bu-nurhay@g.us',
    status: 'VERIFIED',
    headerFingerprint: prodParsed.headerFingerprint,
  },
  team,
});
assert.equal(clsNextWeek.type, 'OPEN_LIST');
console.log('PASS  23b. Fresh empty opening template in PROD opens new session even if last week was not CLOSED');

// 23c. Di minggu yang sama, dosen kirim ulang list yang SUDAH TERISI -> tetap LECTURER_LIST_UPDATE!
const lecturerFilledUpdate = `Assalamualaikum.\nSaya buka bimbingan hr Kamis pkl. 09.00 - 11.00 wib (kuota maks untuk 10 orang):\n\n1. Syifa\n2. Nurul`;
const clsLectUpdate = classifyMessage({
  info: makeInfo(lecturerFilledUpdate, { remoteJid: 'grup-bu-nurhay@g.us' }),
  isAllowedTriggerSender: true,
  isTestMode: false,
  activeSession: {
    groupJid: 'grup-bu-nurhay@g.us',
    status: 'SUBMITTED',
    headerFingerprint: prodParsed.headerFingerprint,
  },
  team,
});
assert.equal(clsLectUpdate.type, 'LECTURER_LIST_UPDATE');
console.log('PASS  23c. Filled lecturer resend still classifies as LECTURER_LIST_UPDATE');

if (fs.existsSync(tmpState)) fs.unlinkSync(tmpState);
passed += 10;

console.log(`\nALL ${passed} TESTS PASSED!`);
