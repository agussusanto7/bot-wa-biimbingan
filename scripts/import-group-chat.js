import fs from 'node:fs';
import path from 'node:path';
import { GroupMemory } from '../src/services/groupMemory.js';

const inputPath = process.argv[2];
const profileJsonPath = process.argv[3] || '';

if (!inputPath) {
  console.error('Cara pakai: npm run import:infoo -- "path/ke/chat.md" [opsional/profile.json]');
  process.exit(1);
}

if (!fs.existsSync(inputPath)) {
  console.error(`File ekspor chat tidak ditemukan: ${inputPath}`);
  process.exit(1);
}

const raw = fs.readFileSync(inputPath, 'utf-8');
const memory = new GroupMemory();
const importedCount = memory.importFromMarkdown(raw, { ownerDisplayName: 'Agus' });

if (profileJsonPath && fs.existsSync(profileJsonPath)) {
  const customProfile = JSON.parse(fs.readFileSync(profileJsonPath, 'utf-8'));
  memory.saveProfile(customProfile);
  console.log(`Profil grup diperbarui dari ${profileJsonPath}`);
} else if (!memory.profile) {
  memory.saveProfile({
    groupName: 'infoo',
    updatedAt: new Date().toISOString(),
    description: 'Grup circle mahasiswa Informatika UMM Semester 7 untuk info kuliah, jadwal, dan tugas.',
    vibe: 'Santai, akrab, natural, dan informatif untuk format WhatsApp.',
    members: [],
    campusFacts: [
      'Jadwal UTS/UAS resmi Informatika UMM: https://informatika.umm.ac.id/jadwal-kuliah/ (MK Semester 7 ditandai warna KUNING).',
    ],
    birthdays: [],
  });
  console.log(`Profil default dibuat di ${path.relative(process.cwd(), memory.profilePath)}`);
}

console.log(`Berhasil mengimpor ${importedCount} pesan ke ${path.relative(process.cwd(), memory.archivePath)}`);
