import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GeminiRouter } from '../src/ai/geminiRouter.js';
import {
  ScheduleManager,
  classMatchesCell,
  computeScheduleDiff,
  formatSemester7Summary,
} from '../src/services/scheduleManager.js';
import {
  ReminderStore,
  parseIndonesianReminder,
} from '../src/services/reminderStore.js';
import { WaAgent } from '../src/ai/waAgent.js';
import { GroupMemory } from '../src/services/groupMemory.js';
import { UsageLogger } from '../src/utils/usageLogger.js';
import { TitipStore } from '../src/services/titipStore.js';
import { AutoLister } from '../src/engine/autoLister.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import { extractMessageInfo, sanitizeQuotedForSend } from '../src/wa/messageUtils.js';
import { parseListMessage } from '../src/engine/listParser.js';

let passed = 0;

async function runTest(name, fn) {
  await fn();
  passed++;
  console.log(`PASS  ${name}`);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-wa-agent-test-'));

try {
  // === 1. Multi-Model Failover (timeout, 429 RPM/RPD, 503, Gemma folding) ===
  await runTest('1. GeminiRouter fails over on timeout, 429 limit, and 503 error to Gemma', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });

      if (url.includes('gemini-3.5-flash-lite')) {
        // Simulasi server lambat -> tunggu sampai di-abort timeout
        return new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (url.includes('gemini-3.1-flash-lite')) {
        return {
          ok: false,
          status: 429,
          text: async () => JSON.stringify({ error: { message: 'Quota exceeded for metric requestsPerDay' } }),
        };
      }
      if (url.includes('gemini-3.8-flash')) {
        return {
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ error: { message: 'Service Unavailable' } }),
        };
      }
      if (url.includes('gemma-4-31b-it')) {
        // Pastikan systemInstruction sudah dilipat ke contents untuk model Gemma
        assert.equal(body.systemInstruction, undefined);
        assert.match(body.contents[0].parts[0].text, /\[INSTRUKSI SISTEM\]/);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Halo dari Gemma fallback!' }] } }],
            }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const router = new GeminiRouter({
      apiKey: 'test-key',
      chatModels: [
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3.8-flash',
        'gemma-4-31b-it',
      ],
      chatTimeoutMs: 40,
      fetchImpl: mockFetch,
    });

    const res = await router.generate({
      task: 'chat',
      systemInstruction: 'Kamu asisten UMM.',
      prompt: 'Halo',
    });

    assert.equal(res.modelId, 'gemma-4-31b-it');
    assert.equal(res.text, 'Halo dari Gemma fallback!');
    assert.equal(res.attemptedCount, 4);

    const statusMap = new Map(router.getStatusSummary().map((s) => [s.modelId, s]));
    assert.equal(statusMap.get('gemini-3.5-flash-lite').cooldownReason, 'TIMEOUT');
    assert.equal(statusMap.get('gemini-3.1-flash-lite').cooldownReason, 'QUOTA_DAILY');
    assert.equal(statusMap.get('gemini-3.8-flash').cooldownReason, 'SERVER_503');
    assert.equal(statusMap.get('gemma-4-31b-it').available, true);

    // Request kedua harus langsung memakai gemma-4-31b-it tanpa mengulang model yang sedang cooldown
    const res2 = await router.generate({
      task: 'chat',
      systemInstruction: 'Kamu asisten UMM.',
      prompt: 'Tes lagi',
    });
    assert.equal(res2.modelId, 'gemma-4-31b-it');
    assert.equal(res2.attemptedCount, 1);
  });

  // === 2. Pencocokan kode kelas UMM ===
  await runTest('2. classMatchesCell handles UMM class formats (A,B / AB / A1 / A/C,B,D / C/G 1)', () => {
    assert.equal(classMatchesCell('A', 'A, B'), true);
    assert.equal(classMatchesCell('B', 'A, B'), true);
    assert.equal(classMatchesCell('C', 'A, B'), false);
    assert.equal(classMatchesCell('A', 'AB'), true);
    assert.equal(classMatchesCell('E', 'EF'), true);
    assert.equal(classMatchesCell('I', 'GHI'), true);
    assert.equal(classMatchesCell('A', 'A1'), true);
    assert.equal(classMatchesCell('A1', 'A1'), true);
    assert.equal(classMatchesCell('A', 'A/C,B,D'), true);
    assert.equal(classMatchesCell('C1', 'C/G 1'), true);
    assert.equal(classMatchesCell('K', 'I, J'), false);
  });

  // === 3. ScheduleManager: PDF ingest, dedupe hash, diff revisi, warna kuning Smt 7, & lookup semua MK ===
  const sampleV1 = {
    title: 'Jadwal UAS Ganjil 2026/2027 Prodi Informatika UMM',
    type: 'UAS',
    semester: 'Ganjil',
    academicYear: '2026/2027',
    entries: [
      {
        date: '11/2/2026',
        day: 'Senin',
        time: '10:20 - 11:20',
        session: '3',
        course: 'Penjaminan Kualitas Perangkat Lunak',
        color: 'kuning',
        semesterLevel: 'semester_7',
        isSemester7: true,
        rooms: [
          { room: '401 GKB 2', classes: 'A1' },
          { room: '308B GKB 2', classes: 'B1' },
        ],
      },
      {
        date: '11/3/2026',
        day: 'Selasa',
        time: '09:10 - 10:10',
        session: '2',
        course: 'Etika Profesi',
        color: 'kuning',
        semesterLevel: 'semester_7',
        isSemester7: true,
        rooms: [
          { room: '612 GKB 3', classes: 'A/C,B,D' },
          { room: '611 GKB 3', classes: 'EF' },
        ],
      },
      {
        date: '11/5/2026',
        day: 'Kamis',
        time: '09:10 - 10:10',
        session: '2',
        course: 'Pembelajaran Mesin',
        color: 'putih',
        semesterLevel: 'umum',
        isSemester7: false,
        rooms: [
          { room: '308B GKB 2', classes: 'A, B' },
          { room: 'R.Sidang FT GKB 3', classes: 'C, D' },
        ],
      },
    ],
  };

  const sampleV2 = {
    ...sampleV1,
    entries: [
      sampleV1.entries[0],
      {
        ...sampleV1.entries[1],
        time: '10:20 - 11:20',
        session: '3',
      },
      {
        ...sampleV1.entries[2],
        rooms: [
          { room: '601 GKB 4', classes: 'A, B' },
          { room: 'R.Sidang FT GKB 3', classes: 'C, D' },
        ],
      },
    ],
  };

  let parseCallCount = 0;
  const mockScheduleRouter = {
    isConfigured: () => true,
    generate: async () => {
      parseCallCount++;
      return {
        text: JSON.stringify(parseCallCount === 1 ? sampleV1 : sampleV2),
        modelId: 'gemini-3.8-flash',
        latencyMs: 120,
      };
    },
  };

  const broadcastLog = [];
  const scheduleMgr = new ScheduleManager({
    geminiRouter: mockScheduleRouter,
    baseDir: path.join(tmpRoot, 'schedules'),
    onScheduleUpdated: async (payload) => {
      broadcastLog.push(payload);
    },
  });

  await runTest('3. ScheduleManager ingests PDF v1, filters yellow Smt 7 summary, & deduplicates identical PDF', async () => {
    const pdfV1 = Buffer.from('%PDF-1.4 mock-schedule-v1');
    const r1 = await scheduleMgr.ingestPdfBuffer({
      buffer: pdfV1,
      fileName: 'Jadwal-UAS-2026_2027.pdf',
      sourceLabel: 'test',
    });

    assert.equal(r1.changed, true);
    assert.equal(r1.schedule.version, 1);
    assert.equal(r1.schedule.entries.length, 3);
    assert.equal(broadcastLog.length, 1);
    // Rangkuman otomatis fokus warna kuning (Semester 7)
    assert.match(r1.summaryText, /Penjaminan Kualitas Perangkat Lunak/);
    assert.match(r1.summaryText, /Etika Profesi/);
    assert.doesNotMatch(r1.summaryText, /• \*Pembelajaran Mesin\*/);

    // Kirim PDF identik lagi -> harus duplicate (0 panggilan AI tambahan)
    const rDup = await scheduleMgr.ingestPdfBuffer({
      buffer: pdfV1,
      fileName: 'Jadwal-UAS-2026_2027.pdf',
      sourceLabel: 'test',
    });
    assert.equal(rDup.duplicate, true);
    assert.equal(parseCallCount, 1);
  });

  await runTest('4. ScheduleManager detects revision diff + inbox folder auto-scan', async () => {
    // Drop PDF v2 ke folder inbox
    const inboxPdf = path.join(tmpRoot, 'schedules', 'inbox', 'Jadwal-UAS-2026_2027-rev2.pdf');
    fs.writeFileSync(inboxPdf, Buffer.from('%PDF-1.4 mock-schedule-v2-revised'));

    const results = await scheduleMgr.scanInboxOnce();
    assert.equal(results.length, 1);
    assert.equal(results[0].schedule.version, 2);
    assert.equal(results[0].diff.hasChanges, true);
    assert.equal(results[0].diff.changed.length, 2);
    assert.match(results[0].summaryText, /REVISI/);
    assert.match(results[0].summaryText, /PERUBAHAN DARI VERSI SEBELUMNYA/);
    assert.match(results[0].summaryText, /Pembelajaran Mesin/);
    assert.match(results[0].summaryText, /601 GKB 4/);
    // File inbox sudah dipindahkan ke inbox/processed/
    assert.equal(fs.existsSync(inboxPdf), false);
  });

  await runTest('5. ScheduleManager accurately looks up non-yellow course (Pembelajaran Mesin A) & aliases (pkpl, etprof)', () => {
    const q1 = scheduleMgr.searchCourses('pembelajaran mesin A itu di ruangan mana dan jam berapa?');
    assert.equal(q1.requestedClass, 'A');
    assert.ok(q1.matches.length >= 1);
    assert.equal(q1.matches[0].entry.course, 'Pembelajaran Mesin');
    assert.equal(q1.matches[0].matchingRooms[0].room, '601 GKB 4');

    const q2 = scheduleMgr.searchCourses('etprof kelas E jam berapa?');
    assert.equal(q2.requestedClass, 'E');
    assert.equal(q2.matches[0].entry.course, 'Etika Profesi');
    assert.equal(q2.matches[0].matchingRooms[0].room, '611 GKB 3');

    const q3 = scheduleMgr.searchCourses('pkpl B1 ruang mana');
    assert.equal(q3.requestedClass, 'B1');
    assert.equal(q3.matches[0].entry.course, 'Penjaminan Kualitas Perangkat Lunak');
    assert.equal(q3.matches[0].matchingRooms[0].room, '308B GKB 2');
  });

  // === 4. ReminderStore: parser waktu & isolasi targetJid ===
  await runTest('6. ReminderStore parses Indonesian dates/times and isolates targets', async () => {
    const baseMs = Date.parse('2026-12-22T10:00:00+07:00');
    const p1 = parseIndonesianReminder('15 menit lagi cek web', baseMs);
    assert.equal(p1.remindAtMs, baseMs + 15 * 60_000);
    assert.equal(p1.message, 'cek web');

    const p2 = parseIndonesianReminder('besok jam 08.00 bawa KTM', baseMs);
    assert.equal(p2.remindAtMs, Date.parse('2026-12-23T08:00:00+07:00'));
    assert.equal(p2.message, 'bawa KTM');

    const fired = [];
    const remStore = new ReminderStore({
      filePath: path.join(tmpRoot, 'reminders.json'),
      onDue: async (item) => fired.push(item),
    });

    remStore.addReminder({
      targetJid: '6280000000001@s.whatsapp.net',
      scope: 'owner_dm',
      message: 'Bimbingan pribadi Bu Nurhay',
      remindAtMs: baseMs + 1000,
    });
    remStore.addReminder({
      targetJid: 'infoo@g.us',
      scope: 'group',
      message: 'UAS Semester 7',
      remindAtMs: baseMs + 5000,
    });

    assert.equal(remStore.listPendingForTarget('infoo@g.us').length, 1);
    assert.equal(remStore.listPendingForTarget('infoo@g.us')[0].message, 'UAS Semester 7');
    assert.equal(remStore.listPendingForTarget('6280000000001@s.whatsapp.net').length, 1);

    await remStore.checkDueNow(baseMs + 2000);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].targetJid, '6280000000001@s.whatsapp.net');
  });

  // === 5. WaAgent: Dual-Owner (Bot + Utama), Isolasi Privasi Bimbingan, Blokir Grup Dosen, & Anti-Loop ===
  await runTest('7. WaAgent enforces dual-owner parity, privacy isolation, blocks Bimbingan TA & stranger DMs', async () => {
    const sentReplies = [];
    const capturedPrompts = [];
    const sentIds = new Set();

    const sessionStore = new SessionStore(path.join(tmpRoot, 'bimbingan-state.json'));
    sessionStore.openSession({
      msgId: 'open-1',
      parsed: parseListMessage('Saya buka bimbingan Kamis:\n1.'),
      timestampMs: Date.now(),
      senderJid: 'dosen@s.whatsapp.net',
    });
    sessionStore.setStatus('SUBMITTED', { targetSection: 'Kamis', addedMembers: ['Vinito', 'Agus', 'Richa'] });

    const remStore = new ReminderStore({ filePath: path.join(tmpRoot, 'agent-rem.json') });
    const mockAgentRouter = {
      isConfigured: () => true,
      getStatusSummary: () => [{ modelId: 'gemini-3.5-flash-lite', available: true, cooldownRemainingSec: 0, cooldownReason: null, ok: 1, fail: 0 }],
      generate: async (req) => {
        capturedPrompts.push(req);
        return {
          text: 'Pembelajaran Mesin kelas A ada di ruang 601 GKB 4, Kamis 11/5/2026 jam 09:10-10:10 WIB.',
          modelId: 'gemini-3.5-flash-lite',
          latencyMs: 80,
        };
      },
    };

    const agent = new WaAgent({
      config: {
        assistant: {
          enabled: true,
          dryRun: false,
          ownerDmJid: '6280000000001@s.whatsapp.net',
          allowNaturalChatInOwnerDm: true,
          replyCooldownSeconds: 0,
          showModelFooter: false,
          signatureFooter: {
            enabled: true,
            prefix: '🤖 Bot by',
            mentionJid: '6280000000001@s.whatsapp.net',
          },
        },
      },
      geminiRouter: mockAgentRouter,
      scheduleManager: scheduleMgr,
      reminderStore: remStore,
      sessionStore,
      sendMessage: async (jid, text, _quoted, mentions = []) => {
        const id = `bot-sent-${sentReplies.length + 1}`;
        sentIds.add(id);
        sentReplies.push({ jid, text, id, mentions });
        return { key: { id } };
      },
      isSentByBot: (id) => sentIds.has(id),
    });

    // Bot ditautkan ke nomor dummy 0002, nomor utama owner adalah dummy 0001
    agent.configureIdentity({
      botJids: ['6280000000002@s.whatsapp.net', '100000000000002@lid'],
      ownerDmJid: '6280000000001@s.whatsapp.net',
      ownerJids: ['6280000000001@s.whatsapp.net', '6280000000002@s.whatsapp.net'],
      infoGroupJid: 'infoo@g.us',
      allowedGroupJids: ['infoo@g.us', 'bimbingan-prod@g.us'], // sengaja coba masukkan grup dosen -> harus tetap terblokir!
      blockedGroupJids: ['bimbingan-prod@g.us'],
    });

    // (a) Pesan @tag ke bot di grup Bimbingan TA (dosen) -> WAJIB diabaikan total!
    const handledBlocked = await agent.handleMessage({
      id: 'msg-dosen-1',
      remoteJid: 'bimbingan-prod@g.us',
      fromMe: false,
      participant: 'teman@s.whatsapp.net',
      pushName: 'Teman',
      text: '@6280000000002 pembelajaran mesin A ruang mana?',
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.equal(handledBlocked, false);
    assert.equal(sentReplies.length, 0);

    // (b) DM dari orang asing -> WAJIB diabaikan!
    const handledStrangerDm = await agent.handleMessage({
      id: 'msg-stranger-1',
      remoteJid: '6281111111111@s.whatsapp.net',
      fromMe: false,
      participant: '6281111111111@s.whatsapp.net',
      pushName: 'Orang Asing',
      text: '!bimbingan',
      mentionedJids: [],
    });
    assert.equal(handledStrangerDm, false);
    assert.equal(sentReplies.length, 0);

    // (c) Teman @tag bot via LID di grup infoo -> dijawab akurat TANPA bocoran bimbingan!
    const handledInfoo = await agent.handleMessage({
      id: 'msg-infoo-1',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'teman@s.whatsapp.net',
      pushName: 'Budi',
      text: '@6280000000002 pembelajaran mesin A di ruang mana jam berapa?',
      mentionedJids: ['100000000000002@lid'],
    });
    assert.equal(handledInfoo, true);
    assert.equal(sentReplies.length, 1);
    assert.equal(sentReplies[0].jid, 'infoo@g.us');
    assert.match(sentReplies[0].text, /601 GKB 4/);
    assert.doesNotMatch(sentReplies[0].text, /gemini-3\.5-flash-lite/);
    assert.match(sentReplies[0].text, /_🤖 Bot by @6280000000001_/);
    assert.deepEqual(sentReplies[0].mentions, ['6280000000001@s.whatsapp.net']);
    assert.doesNotMatch(capturedPrompts[0].systemInstruction, /DATA PRIBADI BIMBINGAN TA/);
    assert.doesNotMatch(capturedPrompts[0].systemInstruction, /Vinito/);

    // (d) !bimbingan di grup infoo -> tidak bocor (tanpa tag diabaikan; dengan tag ditolak)
    assert.equal(
      await agent.handleMessage({
        id: 'msg-infoo-2a',
        remoteJid: 'infoo@g.us',
        fromMe: false,
        participant: 'teman@s.whatsapp.net',
        pushName: 'Budi',
        text: '!bimbingan',
        mentionedJids: [],
      }),
      false
    );
    await agent.handleMessage({
      id: 'msg-infoo-2b',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'teman@s.whatsapp.net',
      pushName: 'Budi',
      text: '@6280000000002 !bimbingan',
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.match(sentReplies[1].text, /bersifat pribadi/i);

    // (e) Self-chat nomor bot: catatan biasa -> TIDAK diganggu!
    const handledSelfNote = await agent.handleMessage({
      id: 'msg-bot-note',
      remoteJid: '6280000000002@s.whatsapp.net',
      fromMe: true,
      participant: '6280000000002@s.whatsapp.net',
      pushName: 'BotAccount',
      text: 'Catatan pribadi biasa tanpa prefix',
      mentionedJids: [],
    });
    assert.equal(handledSelfNote, false);

    // (f) Self-chat nomor bot dengan !bimbingan -> BERHASIL!
    await agent.handleMessage({
      id: 'msg-bot-bimb',
      remoteJid: '6280000000002@s.whatsapp.net',
      fromMe: true,
      participant: '6280000000002@s.whatsapp.net',
      pushName: 'BotAccount',
      text: '!bimbingan',
      mentionedJids: [],
    });
    assert.match(sentReplies[2].text, /Status Sesi Bimbingan Terakhir/);
    assert.match(sentReplies[2].text, /Vinito, Agus, Richa/);

    // (g) Nomor utama owner chat pribadi ke bot (via format asli Baileys 6.7.24: remoteJid @lid + senderPn!) ->
    //     1) Fitur !bimbingan SAMA PENUH dengan self-chat bot!
    await agent.handleMessage({
      id: 'msg-owner-bimb',
      remoteJid: '100000000000001@lid',
      remoteJidAlt: '6280000000001@s.whatsapp.net',
      senderPn: '6280000000001@s.whatsapp.net',
      senderLid: '100000000000001@lid',
      fromMe: false,
      participant: '100000000000001@lid',
      participantAlt: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '!bimbingan',
      mentionedJids: [],
    });
    assert.equal(sentReplies[3].jid, '100000000000001@lid');
    assert.match(sentReplies[3].text, /Status Sesi Bimbingan Terakhir/);
    assert.match(sentReplies[3].text, /Vinito, Agus, Richa/);

    //     2) Owner chat bebas natural TANPA prefix '!bot' -> langsung dijawab AI dengan akses konteks penuh!
    await agent.handleMessage({
      id: 'msg-owner-natural',
      remoteJid: '100000000000001@lid',
      fromMe: false,
      participant: '100000000000001@lid',
      pushName: 'Owner',
      text: 'pembelajaran mesin A di ruang mana dan jam berapa?',
      mentionedJids: [],
    });
    assert.equal(sentReplies[4].jid, '100000000000001@lid');
    assert.match(sentReplies[4].text, /601 GKB 4/);
    // Di DM pribadi owner, konteks bimbingan pribadi ikut tersedia bila ditanya
    assert.match(capturedPrompts[1].systemInstruction, /DATA PRIBADI BIMBINGAN TA/);

    // (h) Pesan yang dikirim bot sendiri -> diabaikan anti-loop!
    const handledSelfLoop = await agent.handleMessage({
      id: sentReplies[0].id,
      remoteJid: 'infoo@g.us',
      fromMe: true,
      participant: '6280000000002@s.whatsapp.net',
      text: '!uas',
      mentionedJids: [],
    });
    assert.equal(handledSelfLoop, false);
  });

  // === 6. GroupMemory: impor markdown, pencarian arsip, & simpan chat baru ===
  await runTest('8. GroupMemory imports chat.md, searches relevant infoo context, and appends live messages', () => {
    const gm = new GroupMemory({ baseDir: path.join(tmpRoot, 'group-memory') });
    const sampleMd = `## December 3, 2026
[5:41 PM] **Raffi It 2:** ono sing ngerti a TU/ruang dosen infor buka e jam piro
[6:03 PM] **novita Baru It:** jam 6.45 biasanya sudah dibuka sama yang bersih tapi orang TU baru dateng jam 7
[6:07 PM] **Raffi It 2:** [Sticker]
## September 13, 2026
[12:12 PM] **You:** Daftar Grup WA Mata Kuliah: https://docs.google.com/spreadsheets/d/TEST123`;

    const count = gm.importFromMarkdown(sampleMd, { ownerDisplayName: 'Agus' });
    assert.equal(count, 3); // Sticker diabaikan

    const hitsTu = gm.searchArchive('TU infor buka jam berapa rek?');
    assert.ok(hitsTu.some((h) => h.text.includes('6.45')));

    const hitsSheet = gm.searchArchive('link spreadsheet grup matkul mana');
    assert.ok(hitsSheet.some((h) => h.text.includes('docs.google.com/spreadsheets')));

    const appended = gm.appendLiveMessage({ sender: 'Boby', text: 'besok presentasi ML jam 9 di GKB 2' });
    assert.equal(appended, true);
    const hitsLive = gm.searchArchive('presentasi ML GKB 2');
    assert.ok(hitsLive.some((h) => h.sender === 'Boby'));
  });

  // === 7. Menu !help / /help berkategori, saran !help saat @tag, & perintah cepat (!cari, !hari, !pdf, !tu, !link, !ultah, !arsip, !rangkum) ===
  await runTest('9. WaAgent supports categorized !help / /help, @tag help suggestion, and rich commands', async () => {
    const replies = [];
    const sentDocs = [];
    const gm = new GroupMemory({ baseDir: path.join(tmpRoot, 'gm-cmd-test') });
    gm.saveProfile({
      groupName: 'infoo',
      campusFacts: [
        'Portal Absen & InfoKHS: https://infokhs.umm.ac.id/',
        'Jadwal UMM: https://informatika.umm.ac.id/jadwal-kuliah/',
      ],
      birthdays: [{ name: 'Akbar', date: '12 Desember' }],
    });
    gm.importFromMarkdown(
      `## December 3, 2026\n[6:03 PM] **Novita:** jam 6.45 dibuka petugas, orang TU datang jam 7`,
      { ownerDisplayName: 'Agus' }
    );

    const usageLogFile = path.join(tmpRoot, 'log.txt');
    const usageLogger = new UsageLogger(usageLogFile);

    const agent = new WaAgent({
      config: {
        assistant: {
          enabled: true,
          dryRun: false,
          ownerDmJid: '6280000000001@s.whatsapp.net',
          suggestHelpOnMention: true,
          replyCooldownSeconds: 0,
          showModelFooter: false,
        },
      },
      geminiRouter: {
        isConfigured: () => true,
        getStatusSummary: () => [],
        generate: async () => ({ text: 'Rangkuman singkat obrolan grup.', modelId: 'gemini-3.5-flash-lite', latencyMs: 50 }),
      },
      scheduleManager: scheduleMgr,
      reminderStore: new ReminderStore({ filePath: path.join(tmpRoot, 'rem-cmd.json') }),
      groupMemory: gm,
      usageLogger,
      resolveChatName: (jid) => (jid === 'infoo@g.us' ? 'infoo' : ''),
      resolveSenderPhone: () => '6281234567890@s.whatsapp.net',
      sendMessage: async (jid, text) => {
        replies.push({ jid, text });
        return { key: { id: `r-${replies.length}` } };
      },
      sendDocument: async (jid, doc) => {
        sentDocs.push({ jid, doc });
        return { key: { id: `d-${sentDocs.length}` } };
      },
      isSentByBot: () => false,
    });

    agent.configureIdentity({
      botJids: ['6280000000002@s.whatsapp.net'],
      ownerDmJid: '6280000000001@s.whatsapp.net',
      ownerJids: ['6280000000001@s.whatsapp.net', '6280000000002@s.whatsapp.net'],
      infoGroupJid: 'infoo@g.us',
      allowedGroupJids: ['infoo@g.us'],
      blockedGroupJids: [],
    });

    // (a) @tag kosong / sapaan -> langsung arahkan ke !help
    await agent.handleMessage({
      id: 'm1',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'boby@s.whatsapp.net',
      pushName: 'Boby',
      text: '@6280000000002 halo',
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.match(replies.at(-1).text, /!help/);

    // (b) /help di grup infoo -> tampilkan kategori lengkap TANPA blok Khusus Owner!
    await agent.handleMessage({
      id: 'm2',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'boby@s.whatsapp.net',
      pushName: 'Boby',
      text: '/help',
      mentionedJids: [],
    });
    assert.match(replies.at(-1).text, /\*Jadwal UTS & UAS UMM\*/);
    assert.match(replies.at(-1).text, /\*Info Kuliah & Arsip Grup\*/);
    assert.doesNotMatch(replies.at(-1).text, /Khusus Owner/);

    // (c) !help di owner DM -> menampilkan blok Khusus Owner
    await agent.handleMessage({
      id: 'm3',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: false,
      participant: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '!help',
      mentionedJids: [],
    });
    assert.match(replies.at(-1).text, /Khusus Owner/);

    // (d) !cari Pembelajaran Mesin A
    await agent.handleMessage({
      id: 'm4',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'boby@s.whatsapp.net',
      pushName: 'Boby',
      text: '!cari Pembelajaran Mesin A',
      mentionedJids: [],
    });
    assert.match(replies.at(-1).text, /Pembelajaran Mesin/);
    assert.match(replies.at(-1).text, /601 GKB 4/);

    // (e) !hari kamis
    await agent.handleMessage({
      id: 'm5',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'boby@s.whatsapp.net',
      pushName: 'Boby',
      text: '!hari kamis',
      mentionedJids: [],
    });
    assert.match(replies.at(-1).text, /Kamis/);
    assert.match(replies.at(-1).text, /Pembelajaran Mesin/);

    // (f) !pdf -> kirim ulang file PDF tersimpan
    await agent.handleMessage({
      id: 'm6',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'boby@s.whatsapp.net',
      pushName: 'Boby',
      text: '!pdf',
      mentionedJids: [],
    });
    assert.equal(sentDocs.length, 1);
    assert.equal(sentDocs[0].doc.mimetype, 'application/pdf');

    // (g) !tu, !link, !ultah, !arsip, !rangkum
    for (const [idx, cmdText, expectedRe] of [
      ['m7', '!tu', /06\.45 WIB/],
      ['m8', '!link', /infokhs\.umm\.ac\.id/],
      ['m9', '!ultah', /Akbar.*12 Desember/],
      ['m10', '!arsip TU', /6\.45/],
      ['m11', '!rangkum', /Rangkuman/],
    ]) {
      await agent.handleMessage({
        id: idx,
        remoteJid: 'infoo@g.us',
        fromMe: false,
        participant: 'boby@s.whatsapp.net',
        pushName: 'Boby',
        text: cmdText,
        mentionedJids: [],
      });
      assert.match(replies.at(-1).text, expectedRe);
    }

    // (h) Verifikasi jejak digital tersimpan di log.txt & perintah !log hanya untuk owner!
    assert.equal(fs.existsSync(usageLogFile), true);
    const logContent = fs.readFileSync(usageLogFile, 'utf-8');
    assert.match(logContent, /Chat\s*:\s*infoo/);
    assert.match(logContent, /User\s*:\s*Boby \| Nomor: 6281234567890/);
    assert.match(logContent, /Aksi\s*:\s*CMD:!cari/);

    // !log di grup infoo (di-tag) -> ditolak demi privasi
    await agent.handleMessage({
      id: 'm12',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'boby@s.whatsapp.net',
      pushName: 'Boby',
      text: '@6280000000002 !log',
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.match(replies.at(-1).text, /bersifat pribadi/i);

    // !log di DM owner -> tampilkan jejak pemakai bot terakhir!
    await agent.handleMessage({
      id: 'm13',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: false,
      participant: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '!log 3',
      mentionedJids: [],
    });
    assert.match(replies.at(-1).text, /Jejak Pemakai Bot Terakhir/);
    assert.match(replies.at(-1).text, /Boby/);
  });

  // === 8. Vision pada gambar yang di-reply, !aktifkan-grup dinamis, & isolasi memori grup non-infoo ===
  await runTest('10. WaAgent sees quoted images (Vision), supports !aktifkan-grup, and isolates non-infoo groups', async () => {
    const replies = [];
    const aiRequests = [];
    const dynamicOps = [];
    const gm = new GroupMemory({ baseDir: path.join(tmpRoot, 'gm-vis-test') });
    gm.saveProfile({
      groupName: 'infoo',
      description: 'RAHASIA_GRUP_INFOO_ONLY',
      members: [{ name: 'Boby', nicknames: ['Bob'], note: 'anak infoo' }],
    });

    const agent = new WaAgent({
      config: {
        assistant: {
          enabled: true,
          dryRun: false,
          ownerDmJid: '6280000000001@s.whatsapp.net',
          replyCooldownSeconds: 0,
          showModelFooter: false,
        },
      },
      geminiRouter: {
        isConfigured: () => true,
        getStatusSummary: () => [],
        generate: async (req) => {
          aiRequests.push(req);
          return { text: 'Kelihatan jelas gambarnya!', modelId: 'gemini-3.5-flash-lite', latencyMs: 60 };
        },
      },
      scheduleManager: scheduleMgr,
      reminderStore: new ReminderStore({ filePath: path.join(tmpRoot, 'rem-vis.json') }),
      groupMemory: gm,
      onDynamicGroupChange: (op, jid) => dynamicOps.push({ op, jid }),
      downloadMedia: async () => Buffer.from('fake-jpeg-bytes'),
      sendMessage: async (jid, text) => {
        replies.push({ jid, text });
        return { key: { id: `v-${replies.length}` } };
      },
      isSentByBot: () => false,
    });

    agent.configureIdentity({
      botJids: ['6280000000002@s.whatsapp.net'],
      ownerDmJid: '6280000000001@s.whatsapp.net',
      ownerJids: ['6280000000001@s.whatsapp.net', '6280000000002@s.whatsapp.net'],
      infoGroupJid: 'infoo@g.us',
      allowedGroupJids: ['infoo@g.us'],
      blockedGroupJids: ['bimbingan-prod@g.us'],
    });

    // (a) !aktifkan-grup di grup Bimbingan TA (blocked) -> WAJIB ditolak!
    const blockedEnable = await agent.handleMessage({
      id: 'v-block',
      remoteJid: 'bimbingan-prod@g.us',
      fromMe: false,
      participant: '6280000000001@s.whatsapp.net',
      text: '!aktifkan-grup',
      mentionedJids: [],
    });
    assert.equal(blockedEnable, false);
    assert.equal(dynamicOps.length, 0);

    // (b) !aktifkan-grup oleh owner di grup baru "ronaldo-goat@g.us" -> berhasil diaktifkan!
    await agent.handleMessage({
      id: 'v-enable',
      remoteJid: 'ronaldo-goat@g.us',
      fromMe: false,
      participant: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '!aktifkan-grup',
      mentionedJids: [],
    });
    assert.equal(dynamicOps.length, 1);
    assert.equal(dynamicOps[0].jid, 'ronaldo-goat@g.us');

    // (c) Reply pesan bergambar + teks orang lain sambil @tag bot -> gambar diunduh (inlineData) & memori infoo TIDAK bocor ke Ronaldo Goat!
    await agent.handleMessage({
      id: 'v-img',
      remoteJid: 'ronaldo-goat@g.us',
      fromMe: false,
      participant: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '@6280000000002 ini gambar apa rek?',
      quotedText: 'caption foto dari Valen',
      hasQuotedImage: true,
      quotedImageMimeType: 'image/jpeg',
      quotedRawMsg: { key: { id: 'q1', remoteJid: 'ronaldo-goat@g.us' }, message: { imageMessage: {} } },
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.equal(aiRequests.length, 1);
    const parts = aiRequests[0].contents[0].parts;
    assert.equal(parts.length, 2);
    assert.equal(parts[1].inlineData.mimeType, 'image/jpeg');
    assert.match(parts[0].text, /caption foto dari Valen/);
    assert.doesNotMatch(aiRequests[0].systemInstruction, /RAHASIA_GRUP_INFOO_ONLY/);

    // (d) Reply stiker WA orang lain sambil @tag bot -> stiker WebP diunduh & dikirim ke Vision!
    await agent.handleMessage({
      id: 'v-sticker',
      remoteJid: 'ronaldo-goat@g.us',
      fromMe: false,
      participant: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '@6280000000002 stiker opo iki rek?',
      hasQuotedSticker: true,
      quotedStickerMimeType: 'image/webp',
      quotedRawMsg: { key: { id: 'q2', remoteJid: 'ronaldo-goat@g.us' }, message: { stickerMessage: {} } },
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.equal(aiRequests.length, 2);
    assert.equal(aiRequests[1].contents[0].parts[1].inlineData.mimeType, 'image/webp');
    assert.match(aiRequests[1].contents[0].parts[0].text, /STIKER WA/);

    // (e) Chat biasa (tidak tag bot & tidak reply bot) -> WAJIB DIAM!
    const casualIgnored = await agent.handleMessage({
      id: 'v-casual',
      remoteJid: 'ronaldo-goat@g.us',
      fromMe: false,
      participant: 'bayu@s.whatsapp.net',
      pushName: 'Bayu',
      text: 'ngelamak',
      mentionedJids: [],
    });
    assert.equal(casualIgnored, false);

    // (f) Reply pesan bot TAPI isinya men-tag orang lain (@Tito, bukan bot) -> WAJIB DIAM!
    const replyTagOtherIgnored = await agent.handleMessage({
      id: 'v-reply-other',
      remoteJid: 'ronaldo-goat@g.us',
      fromMe: false,
      participant: 'bayu@s.whatsapp.net',
      pushName: 'Bayu',
      text: '@tito123',
      quotedId: 'v-1',
      quotedParticipant: '6280000000002@s.whatsapp.net',
      mentionedJids: ['tito123@s.whatsapp.net'],
    });
    assert.equal(replyTagOtherIgnored, false);

    // (g) Pertanyaan biasa & perbandingan melibatkan nama Agus -> tetap NETRAL & OBJEKTIF (tidak glaze Agus!)
    await agent.handleMessage({
      id: 'v-no-agus',
      remoteJid: 'ronaldo-goat@g.us',
      fromMe: false,
      participant: 'dimas@s.whatsapp.net',
      pushName: 'Dimas',
      text: '@6280000000002 pintar mana Reed Richards atau Agus?',
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.match(aiRequests.at(-1).systemInstruction, /ATURAN NETRAL & JUJUR/);
    assert.doesNotMatch(aiRequests.at(-1).systemInstruction, /ATURAN TENTANG PENCIPTA BOT/);

    // (h) Pertanyaan menanyakan pembuat bot -> BARU aktifkan mode puji pencipta bot!
    await agent.handleMessage({
      id: 'v-ask-owner',
      remoteJid: 'ronaldo-goat@g.us',
      fromMe: false,
      participant: 'bayu@s.whatsapp.net',
      pushName: 'Bayu',
      text: '@6280000000002 siapa yang menciptakan chatbot ini?',
      mentionedJids: ['6280000000002@s.whatsapp.net'],
    });
    assert.match(aiRequests.at(-1).systemInstruction, /ATURAN TENTANG PENCIPTA BOT/);

    // (i) User me-reply pesan bot HANYA dengan STIKER polos (tanpa teks!) -> extractMessageInfo baca contextInfo stiker & bot balas melihat stikernya!
    const rawStickerReply = {
      key: {
        id: 'v-sticker-reply-raw',
        remoteJid: 'ronaldo-goat@g.us',
        fromMe: false,
        participant: 'raffi@s.whatsapp.net',
      },
      pushName: 'Raffi',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: {
        stickerMessage: {
          mimetype: 'image/webp',
          isAnimated: false,
          contextInfo: {
            stanzaId: 'v-1',
            participant: '6280000000002@s.whatsapp.net',
            quotedMessage: { conversation: 'burung kesayangan langsung dibawa-bawa' },
          },
        },
      },
    };
    const extractedSticker = extractMessageInfo(rawStickerReply);
    assert.equal(extractedSticker.hasSticker, true);
    assert.equal(extractedSticker.quotedId, 'v-1');
    assert.match(extractedSticker.quotedText, /burung kesayangan/);

    const countBefore = aiRequests.length;
    const handledStickerReply = await agent.handleMessage(extractedSticker);
    assert.equal(handledStickerReply, true);
    assert.equal(aiRequests.length, countBefore + 1);
    assert.equal(aiRequests.at(-1).contents[0].parts[1].inlineData.mimeType, 'image/webp');
    assert.match(aiRequests.at(-1).contents[0].parts[0].text, /stiker ini \(tanpa teks\)/i);

    // (j) sanitizeQuotedForSend membersihkan field berat imageMessage (scansSidecar/annotations/contextInfo)
    const rawImgQuote = {
      key: { remoteJid: 'ronaldo-goat@g.us', id: 'IMG-1', participant: 'dimas@lid', fromMe: false },
      message: {
        imageMessage: {
          caption: 'Jangan macam-macam',
          mimetype: 'image/jpeg',
          jpegThumbnail: Buffer.from([1, 2, 3]),
          scansSidecar: Buffer.from([9, 9]),
          midQualityFileSha256: Buffer.from([8, 8]),
          interactiveAnnotations: [{ x: 1 }],
          contextInfo: { stanzaId: 'OLD-1' },
        },
      },
    };
    const cleaned = sanitizeQuotedForSend(rawImgQuote);
    assert.equal(cleaned.key.id, 'IMG-1');
    assert.equal(cleaned.message.imageMessage.caption, 'Jangan macam-macam');
    assert.equal(cleaned.message.imageMessage.mimetype, 'image/jpeg');
    assert.ok(Buffer.isBuffer(cleaned.message.imageMessage.jpegThumbnail));
    assert.equal(cleaned.message.imageMessage.scansSidecar, undefined);
    assert.equal(cleaned.message.imageMessage.midQualityFileSha256, undefined);
    assert.equal(cleaned.message.imageMessage.interactiveAnnotations, undefined);
    assert.equal(cleaned.message.imageMessage.contextInfo, undefined);
    // Pastikan objek asli tidak ikut termutasi
    assert.ok(rawImgQuote.message.imageMessage.contextInfo);
  });

  // === 11. Multimodal Video (visual + teks + audio) & Voice Note / Audio WA ===
  await runTest('11. WaAgent handles direct/quoted video (GIF/PTV) & audio/VN, respects size limit & ignores casual chat', async () => {
    const aiRequests = [];
    let downloadCalls = 0;

    const mockRouter = {
      isConfigured: () => true,
      getStatusSummary: () => [],
      generate: async (req) => {
        aiRequests.push(req);
        return { text: 'Mantap videonya/VN-nya!', modelId: 'gemini-3.5-flash-lite', latencyMs: 75, attemptedCount: 1 };
      },
    };

    const agent = new WaAgent({
      config: {
        assistant: { enabled: true, dryRun: false, replyCooldownSeconds: 0, showModelFooter: false },
      },
      geminiRouter: mockRouter,
      scheduleManager: scheduleMgr,
      reminderStore: new ReminderStore({ filePath: path.join(tmpRoot, 'media-rem.json') }),
      sendMessage: async () => ({ key: { id: 'm-bot-1' } }),
      sendPresence: async () => {},
      downloadMedia: async () => {
        downloadCalls++;
        return Buffer.from('FAKE_MEDIA_BYTES');
      },
      isSentByBot: (id) => id === 'm-bot-1',
    });

    agent.configureIdentity({
      botJids: ['6280000000002@s.whatsapp.net'],
      ownerDmJid: '6280000000001@s.whatsapp.net',
      ownerJids: ['6280000000001@s.whatsapp.net', '6280000000002@s.whatsapp.net'],
      allowedGroupJids: ['test-media@g.us'],
      blockedGroupJids: [],
    });

    // (a) User reply bot dengan video/stiker video (tanpa caption, seperti video bersuara bertuliskan "BILANG")
    const rawVideoReply = {
      key: { id: 'm-vid-1', remoteJid: 'test-media@g.us', fromMe: false, participant: '6280000000001@s.whatsapp.net' },
      pushName: 'Owner',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: {
        videoMessage: {
          mimetype: 'video/mp4',
          seconds: 4,
          fileLength: 450_000,
          contextInfo: {
            stanzaId: 'm-bot-1',
            participant: '6280000000002@s.whatsapp.net',
            quotedMessage: { conversation: 'Gas lunasin dulu lah' },
          },
        },
      },
    };
    const infoVid = extractMessageInfo(rawVideoReply);
    assert.equal(infoVid.hasVideo, true);
    assert.equal(infoVid.videoFileLength, 450_000);
    assert.equal(infoVid.quotedId, 'm-bot-1');

    const okVid = await agent.handleMessage(infoVid);
    assert.equal(okVid, true);
    assert.equal(aiRequests.length, 1);
    assert.equal(aiRequests[0].timeoutMs, 35_000);
    assert.equal(aiRequests[0].contents[0].parts[1].inlineData.mimeType, 'video/mp4');
    assert.match(aiRequests[0].contents[0].parts[0].text, /VIDEO/i);

    // (b) User reply bot dengan Voice Note (audio/ogg; codecs=opus -> normalisasi ke audio/ogg)
    const rawAudioReply = {
      key: { id: 'm-aud-1', remoteJid: 'test-media@g.us', fromMe: false, participant: '6280000000001@s.whatsapp.net' },
      pushName: 'Owner',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: {
        audioMessage: {
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true,
          seconds: 6,
          fileLength: 32_000,
          contextInfo: {
            stanzaId: 'm-bot-1',
            participant: '6280000000002@s.whatsapp.net',
          },
        },
      },
    };
    const infoAud = extractMessageInfo(rawAudioReply);
    assert.equal(infoAud.hasAudio, true);
    assert.equal(infoAud.audioIsPtt, true);
    const okAud = await agent.handleMessage(infoAud);
    assert.equal(okAud, true);
    assert.equal(aiRequests.length, 2);
    assert.equal(aiRequests[1].timeoutMs, 35_000);
    assert.equal(aiRequests[1].contents[0].parts[1].inlineData.mimeType, 'audio/ogg');

    // (c) User @tag bot sambil me-reply video/VN orang lain -> quotedRawMsg diunduh & dikirim ke Gemini
    const rawTagQuotedPtv = {
      key: { id: 'm-qptv-1', remoteJid: 'test-media@g.us', fromMe: false, participant: 'budi@s.whatsapp.net' },
      pushName: 'Budi',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: {
        extendedTextMessage: {
          text: '@6280000000002 dia ngomong apa di video ini?',
          contextInfo: {
            stanzaId: 'other-ptv-1',
            participant: 'andi@s.whatsapp.net',
            mentionedJid: ['6280000000002@s.whatsapp.net'],
            quotedMessage: {
              ptvMessage: { mimetype: 'video/mp4', seconds: 5, fileLength: 300_000 },
            },
          },
        },
      },
    };
    const infoQPtv = extractMessageInfo(rawTagQuotedPtv);
    assert.equal(infoQPtv.hasQuotedVideo, true);
    const okQPtv = await agent.handleMessage(infoQPtv);
    assert.equal(okQPtv, true);
    assert.equal(aiRequests.length, 3);
    assert.equal(aiRequests[2].contents[0].parts[1].inlineData.mimeType, 'video/mp4');

    // (d) Video kegedean (>12 MB) -> TIDAK diunduh, beri catatan batas ukuran
    const dlBefore = downloadCalls;
    const rawHugeVid = {
      key: { id: 'm-huge-1', remoteJid: 'test-media@g.us', fromMe: false, participant: '6280000000001@s.whatsapp.net' },
      pushName: 'Owner',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: {
        videoMessage: {
          mimetype: 'video/mp4',
          fileLength: 25 * 1024 * 1024,
          contextInfo: { stanzaId: 'm-bot-1', participant: '6280000000002@s.whatsapp.net' },
        },
      },
    };
    const okHuge = await agent.handleMessage(extractMessageInfo(rawHugeVid));
    assert.equal(okHuge, true);
    assert.equal(downloadCalls, dlBefore);
    assert.equal(aiRequests[3].contents[0].parts.length, 1);
    assert.match(aiRequests[3].contents[0].parts[0].text, /melebihi batas 12 MB/);

    // (e) Video/VN biasa di grup (tanpa @tag & tanpa reply bot) -> WAJIB DIAM!
    const rawCasualVid = {
      key: { id: 'm-cas-1', remoteJid: 'test-media@g.us', fromMe: false, participant: 'budi@s.whatsapp.net' },
      pushName: 'Budi',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { videoMessage: { mimetype: 'video/mp4', seconds: 3 } },
    };
    assert.equal(await agent.handleMessage(extractMessageInfo(rawCasualVid)), false);

    // (f) sanitizeQuotedForSend membersihkan ptvMessage & audioMessage tanpa mutasi objek asli
    const cleanedAud = sanitizeQuotedForSend(rawAudioReply);
    assert.equal(cleanedAud.message.audioMessage.ptt, true);
    assert.equal(cleanedAud.message.audioMessage.contextInfo, undefined);
    assert.ok(rawAudioReply.message.audioMessage.contextInfo);

    // (g) Baileys 7.3+ audioStickerMessage (stiker bermusik!) -> unwrap visual + unduh trek audio & fallback ke audio bila visual animasi ditolak!
    const rawSoundSticker = {
      key: { id: 'm-snd-stkr', remoteJid: 'test-media@g.us', fromMe: false, participant: '6280000000001@s.whatsapp.net' },
      pushName: 'Owner',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: {
        audioStickerMessage: {
          message: {
            stickerMessage: {
              mimetype: 'image/webp',
              isAnimated: true,
              audioMessage: {
                mimetype: 'audio/ogg; codecs=opus',
                seconds: 4,
              },
              contextInfo: {
                stanzaId: 'm-bot-1',
                participant: '6280000000002@s.whatsapp.net',
                quotedMessage: { conversation: 'two thumbs down' },
              },
            },
          },
        },
      },
    };
    const infoSndStkr = extractMessageInfo(rawSoundSticker);
    assert.equal(infoSndStkr.hasSticker, true);
    assert.equal(infoSndStkr.hasStickerAudio, true);
    assert.equal(infoSndStkr.quotedId, 'm-bot-1');
    assert.ok(infoSndStkr.stickerAudioRawMsg?.message?.audioMessage);

    // Simulasikan visual WebP animasi ditolak Gemini -> WAJIB fallback mengirim trek audio (audio/ogg) saja!
    let soundAttempt = 0;
    const origGen = mockRouter.generate;
    mockRouter.generate = async (req) => {
      soundAttempt++;
      aiRequests.push(req);
      if (soundAttempt === 1) {
        throw new Error('400 animated webp unsupported');
      }
      return { text: 'Wkwk denger suaranya langsung ngakak!', modelId: 'gemini-3.5-flash-lite', latencyMs: 80, attemptedCount: 1 };
    };
    const okSnd = await agent.handleMessage(infoSndStkr);
    mockRouter.generate = origGen;

    assert.equal(okSnd, true);
    // Attempt 1 bawa 3 parts: text + image/webp + audio/ogg
    assert.equal(aiRequests.at(-2).contents[0].parts.length, 3);
    assert.equal(aiRequests.at(-2).contents[0].parts[1].inlineData.mimeType, 'image/webp');
    assert.equal(aiRequests.at(-2).contents[0].parts[2].inlineData.mimeType, 'audio/ogg');
    // Attempt 2 (fallback) bawa 2 parts: text + audio/ogg saja!
    assert.equal(aiRequests.at(-1).contents[0].parts.length, 2);
    assert.equal(aiRequests.at(-1).contents[0].parts[1].inlineData.mimeType, 'audio/ogg');

    // sanitizeQuotedForSend membuang audioMessage & contextInfo dari sound sticker quote
    const cleanedSndQuote = sanitizeQuotedForSend(rawSoundSticker);
    assert.equal(cleanedSndQuote.message.stickerMessage.isAnimated, true);
    assert.equal(cleanedSndQuote.message.stickerMessage.audioMessage, undefined);
    assert.equal(cleanedSndQuote.message.stickerMessage.contextInfo, undefined);
  });

  // === 12. Opsi A (Mode Aman Akun Utama): matikan @tag & reply grup, tetap balas !help/!bot/!cari ===
  await runTest('12. Option A (safe primary-account mode) ignores @mentions & replies in groups, responds only to explicit commands', async () => {
    const replies = [];
    const safeAgent = new WaAgent({
      config: {
        assistant: {
          enabled: true,
          dryRun: false,
          replyCooldownSeconds: 0,
          showModelFooter: false,
          respondToMentionsInGroups: false,
          respondToRepliesInGroups: false,
        },
      },
      geminiRouter: {
        isConfigured: () => true,
        getStatusSummary: () => [],
        generate: async () => ({ text: 'Jawaban dari !bot', modelId: 'gemini-3.5-flash-lite', latencyMs: 50, attemptedCount: 1 }),
      },
      scheduleManager: scheduleMgr,
      reminderStore: new ReminderStore({ filePath: path.join(tmpRoot, 'safe-rem.json') }),
      sendMessage: async (jid, text) => {
        replies.push({ jid, text });
        return { key: { id: `safe-${replies.length}` } };
      },
      sendPresence: async () => {},
      isSentByBot: (id) => id.startsWith('safe-'),
    });

    safeAgent.configureIdentity({
      botJids: ['6280000000001@s.whatsapp.net'],
      ownerDmJid: '6280000000001@s.whatsapp.net',
      ownerJids: ['6280000000001@s.whatsapp.net'],
      allowedGroupJids: ['infoo@g.us'],
      blockedGroupJids: [],
    });

    // @tag akun utama di grup -> WAJIB DIAM!
    const tagHandled = await safeAgent.handleMessage({
      id: 's-1',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'budi@s.whatsapp.net',
      pushName: 'Budi',
      text: '@6280000000001 gus jadi ngopi ga?',
      mentionedJids: ['6280000000001@s.whatsapp.net'],
    });
    assert.equal(tagHandled, false);

    // Reply chat akun utama di grup -> WAJIB DIAM!
    const replyHandled = await safeAgent.handleMessage({
      id: 's-2',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'budi@s.whatsapp.net',
      pushName: 'Budi',
      text: 'oke siap gus',
      quotedId: 'manual-msg-1',
      quotedParticipant: '6280000000001@s.whatsapp.net',
      mentionedJids: [],
    });
    assert.equal(replyHandled, false);

    // Perintah eksplisit !help & !bot -> TETAP JALAN!
    const helpHandled = await safeAgent.handleMessage({
      id: 's-3',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'budi@s.whatsapp.net',
      pushName: 'Budi',
      text: '!help',
      mentionedJids: [],
    });
    assert.equal(helpHandled, true);
    assert.doesNotMatch(replies[0].text, /`@tag bot`/);

    const botHandled = await safeAgent.handleMessage({
      id: 's-4',
      remoteJid: 'infoo@g.us',
      fromMe: false,
      participant: 'budi@s.whatsapp.net',
      pushName: 'Budi',
      text: '!bot jelaskan apa itu TCP',
      mentionedJids: [],
    });
    assert.equal(botHandled, true);
    assert.equal(replies.length, 2);

    // Dual-pipeline !bimbingan di Self-Chat menampilkan status PROD & TEST secara terpisah
    const prodStore = new SessionStore(path.join(tmpRoot, 'dual-prod.json'));
    const testStore = new SessionStore(path.join(tmpRoot, 'dual-test.json'));
    testStore.openSession({
      msgId: 'test-open-1',
      parsed: parseListMessage('Bimbingan Kamis:\n1.'),
      timestampMs: Date.now(),
      senderJid: 'tester@s.whatsapp.net',
      groupJid: 'bot-wa@g.us',
      mode: 'TEST',
    });
    testStore.setStatus('SUBMITTED', { targetSection: 'utama', addedMembers: ['Vinito', 'Agus', 'Richa'] });
    safeAgent.sessionStore = prodStore;
    safeAgent.testSessionStore = testStore;

    const bimbSelf = await safeAgent.handleMessage({
      id: 's-5',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: true,
      participant: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '!bimbingan',
      mentionedJids: [],
    });
    assert.equal(bimbSelf, true);
    assert.match(replies[2].text, /\[PROD — Bu Nurhay\]/);
    assert.match(replies[2].text, /Belum ada sesi aktif/);
    assert.match(replies[2].text, /\[TEST — bot wa\]/);
    assert.match(replies[2].text, /SUBMITTED/);

    // !status di Self-Chat menampilkan status hidup bot + uptime
    const statusSelf = await safeAgent.handleMessage({
      id: 's-6',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: true,
      participant: '6280000000001@s.whatsapp.net',
      pushName: 'Owner',
      text: '!status',
      mentionedJids: [],
    });
    assert.equal(statusSelf, true);
    assert.match(replies[3].text, /Bot WA Aktif & Siap Siaga/);
    assert.match(replies[3].text, /Uptime:/);
  });

  // === 13. Cara 3: !titip <Nama> -> Owner !acc / !tolak / !batal / !tim + Anti-Spam + Auto-Reset 1x Pakai ===
  await runTest('13. TitipStore + WaAgent approval workflow (!titip/!acc/!tolak/!batal/!tim), anti-spam & PROD 1x auto-reset', async () => {
    const coreTeam = [
      { display: 'Vinito', aliases: ['vinito'] },
      { display: 'Agus', aliases: ['agus'] },
      { display: 'Richa', aliases: ['richa'] },
    ];
    const titipStore = new TitipStore({
      filePath: path.join(tmpRoot, 'titip.json'),
      requestCooldownMs: 60_000,
    });
    const sentMsgs = [];
    const ownerNotifs = [];

    const titipAgent = new WaAgent({
      config: {
        team: coreTeam,
        assistant: {
          enabled: true,
          dryRun: false,
          replyCooldownSeconds: 0,
          showModelFooter: false,
          respondToMentionsInGroups: false,
          respondToRepliesInGroups: false,
        },
      },
      geminiRouter: { isConfigured: () => false, getStatusSummary: () => [] },
      scheduleManager: scheduleMgr,
      reminderStore: new ReminderStore({ filePath: path.join(tmpRoot, 'titip-rem.json') }),
      titipStore,
      onNotifyOwner: async (msg) => ownerNotifs.push(msg),
      sendMessage: async (jid, text) => {
        sentMsgs.push({ jid, text });
        return { key: { id: `tm-${sentMsgs.length}` } };
      },
      sendPresence: async () => {},
      isSentByBot: (id) => id.startsWith('tm-'),
    });

    titipAgent.configureIdentity({
      botJids: ['6280000000001@s.whatsapp.net'],
      ownerDmJid: '6280000000001@s.whatsapp.net',
      ownerJids: ['6280000000001@s.whatsapp.net'],
      allowedGroupJids: ['infoo@g.us'],
      blockedGroupJids: [],
    });

    // (a) Orang random kirim DM biasa, !help, atau !batal (padahal tidak punya titipan) -> WAJIB DIAM!
    assert.equal(
      await titipAgent.handleMessage({
        id: 't-rand-1',
        remoteJid: '6289999999999@s.whatsapp.net',
        fromMe: false,
        pushName: 'Random',
        text: 'halo gus',
      }),
      false
    );
    assert.equal(
      await titipAgent.handleMessage({
        id: 't-rand-2',
        remoteJid: '6289999999999@s.whatsapp.net',
        fromMe: false,
        pushName: 'Random',
        text: '!batal',
      }),
      false
    );
    assert.equal(sentMsgs.length, 0);
    assert.equal(ownerNotifs.length, 0);

    // (b) Teman (Ilham) kirim !titip ilham -> masuk PENDING (belum masuk tim!), notif ke Owner
    const reqOk = await titipAgent.handleMessage({
      id: 't-ilham-1',
      remoteJid: '5550001@lid',
      senderPn: '628111222333@s.whatsapp.net',
      fromMe: false,
      pushName: 'Ilham S',
      text: '!titip ilham',
    });
    assert.equal(reqOk, true);
    assert.equal(titipStore.getPending().length, 1);
    assert.equal(titipStore.getApproved().length, 0);
    assert.equal(titipStore.getMergedTeam(coreTeam).length, 3);
    assert.equal(ownerNotifs.length, 1);
    assert.match(ownerNotifs[0], /Permintaan Titip Bimbingan Masuk/);
    assert.match(ownerNotifs[0], /!acc/);

    // (c) Anti-spam: Ilham langsung spam !titip lagi dalam 60 detik -> DIAM (0 notif baru ke owner!)
    const msgBeforeSpam = sentMsgs.length;
    await titipAgent.handleMessage({
      id: 't-ilham-spam',
      remoteJid: '5550001@lid',
      senderPn: '628111222333@s.whatsapp.net',
      fromMe: false,
      pushName: 'Ilham S',
      text: '!titip ilham lagi',
    });
    assert.equal(sentMsgs.length, msgBeforeSpam);
    assert.equal(ownerNotifs.length, 1);

    // (d) Owner cek !tim & ketik !acc di Pesan ke Diri Sendiri -> Ilham disetujui & diberi notif balik!
    await titipAgent.handleMessage({
      id: 't-owner-tim',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: true,
      pushName: 'Owner',
      text: '!tim',
    });
    assert.match(sentMsgs.at(-1).text, /Menunggu ACC Kamu \(1\)/);

    await titipAgent.handleMessage({
      id: 't-owner-acc',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: true,
      pushName: 'Owner',
      text: '!acc',
    });
    assert.equal(titipStore.getPending().length, 0);
    assert.equal(titipStore.getApproved().length, 1);
    // Urutan tim: Tim Inti selalu di depan (Vinito, Agus, Richa), baru Ilham!
    assert.deepEqual(
      titipStore.getMergedTeam(coreTeam).map((m) => m.display),
      ['Vinito', 'Agus', 'Richa', 'Ilham']
    );
    // Ilham menerima konfirmasi ACC di DM-nya
    assert.ok(sentMsgs.some((m) => m.jid === '5550001@lid' && /sudah di-ACC Agus/.test(m.text)));

    // (e) Teman kedua (Dina) !titip Dina -> Owner !tolak -> ditolak & tidak masuk daftar
    await titipAgent.handleMessage({
      id: 't-dina-1',
      remoteJid: '5550002@lid',
      fromMe: false,
      pushName: 'Dina',
      text: '!titip Dina',
    });
    await titipAgent.handleMessage({
      id: 't-owner-tolak',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: true,
      pushName: 'Owner',
      text: '!tolak',
    });
    assert.equal(titipStore.getPending().length, 0);
    assert.deepEqual(
      titipStore.getMergedTeam(coreTeam).map((m) => m.display),
      ['Vinito', 'Agus', 'Richa', 'Ilham']
    );
    assert.ok(sentMsgs.some((m) => m.jid === '5550002@lid' && /belum bisa di-ACC/.test(m.text)));

    // (f) Ilham sendiri ketik !batal di DM -> batal sendiri, lalu Owner tambahkan langsung pakai !titip Ilham
    await titipAgent.handleMessage({
      id: 't-ilham-batal',
      remoteJid: '5550001@lid',
      senderPn: '628111222333@s.whatsapp.net',
      fromMe: false,
      pushName: 'Ilham S',
      text: '!batal',
    });
    assert.equal(titipStore.getApproved().length, 0);

    await titipAgent.handleMessage({
      id: 't-owner-direct',
      remoteJid: '6280000000001@s.whatsapp.net',
      fromMe: true,
      pushName: 'Owner',
      text: '!titip ilham',
    });
    assert.equal(titipStore.getApproved().length, 1);

    // (g) AutoLister PROD memasukkan 4 nama (Vinito, Agus, Richa, Ilham), lalu auto-reset 1x pakai setelah terverifikasi!
    const prodSessionStore = new SessionStore(path.join(tmpRoot, 'prod-titip-state.json'));
    const sentGroupLists = [];
    const prodLister = new AutoLister({
      config: {
        dryRun: false,
        team: coreTeam,
        rules: {
          jitterMs: [10, 15],
          postSendWatchSeconds: 0.05,
          simulateTyping: false,
          beepsOnAction: false,
          preferredDays: ['kamis'],
        },
      },
      sessionStore: prodSessionStore,
      getTeam: () => titipStore.getMergedTeam(coreTeam),
      sendText: async (text) => {
        sentGroupLists.push(text);
        return { key: { id: 'prod-list-1' } };
      },
      onSessionVerified: (sess) => {
        titipStore.consumeApprovedAfterProdSubmit(sess?.addedMembers || []);
      },
    });
    prodSessionStore.openSession({
      msgId: 'bu-nur-1',
      parsed: parseListMessage('Assalamualaikum.\nSaya buka bimbingan hr Kamis (kuota maks 10 orang):\n\n1.'),
      timestampMs: Date.now(),
      senderJid: 'dosen@lid',
      groupJid: 'prod@g.us',
      mode: 'PROD',
    });
    prodLister.scheduleAttempt({ isCorrection: false });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && prodSessionStore.getActiveSession()?.status !== 'VERIFIED') {
      await new Promise((r) => setTimeout(r, 40));
    }

    assert.equal(sentGroupLists.length, 1);
    assert.match(sentGroupLists[0], /1\. Vinito/);
    assert.match(sentGroupLists[0], /4\. Ilham/);
    // Setelah sesi terverifikasi -> Ilham otomatis di-reset (1x pakai!), Tim Inti tetap aman!
    assert.equal(titipStore.getApproved().length, 0);
    assert.deepEqual(
      titipStore.getMergedTeam(coreTeam).map((m) => m.display),
      ['Vinito', 'Agus', 'Richa']
    );
  });

  console.log(`\nALL ${passed} AGENT & SCHEDULE TESTS PASSED!`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
