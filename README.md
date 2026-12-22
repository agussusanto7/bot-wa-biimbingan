# Bot WA Auto-List Bimbingan & AI Agent Jadwal UMM (Baileys + Gemini)

Bot real-time berbasis **Node.js + `@whiskeysockets/baileys`** dalam satu koneksi WA untuk:
1. **Auto-List Bimbingan TA** — memantau grup bimbingan dosen dan otomatis melist tim (**Vinito, Agus, Richa**) dengan proteksi anti-race condition & anti-jebakan.
2. **Notifikasi Bimbingan Pribadi** — meneruskan info penting bimbingan & hasil auto-list **eksklusif ke DM pribadi pemilik** (terisolasi penuh dari grup `infoo`).
3. **AI Agent WhatsApp Multi-Model Fallback** — menjawab saat di-`@tag` atau di-reply di grup whitelist (`infoo`, `Agus siuu`), otomatis berpindah model jika lambat/timeout, error server (`5xx`), atau limit kuota (`429`) (`Gemini 3.5/3.1 Flash Lite` → `Gemini 3.8/3.6/3 Flash` → `Gemini 2.5 Flash` → `Gemma 4 31B/26B`).
4. **Manajer & Parser Jadwal UTS/UAS Informatika UMM** — membaca PDF jadwal secara multimodal (mendeteksi **warna kuning = MK Semester 7** + menyimpan **seluruh MK/kelas/ruang** termasuk non-kuning seperti *Pembelajaran Mesin A*), mendeteksi revisi (SHA-256 + diff perubahan), mengirim rangkuman Semester 7 + PDF ke grup `infoo`, serta menjawab pertanyaan ruangan/jam MK apa pun.
5. **Reminder Terisolasi per Chat** — buat pengingat cepat lewat `!ingatkan <waktu> <pesan>`.

## Setup Cepat

### 1. Siapkan `.env` & `config.json`
Salin `.env.example` → `.env` lalu isi `GEMINI_API_KEY`.
Salin `config.example.json` → `config.json` lalu sesuaikan JID grup dan `assistant.ownerDmJid`.

### 2. Jalankan Uji Offline
```bash
npm test
```
Atau jalankan terpisah:
- `npm run test:parser` — 23 test parser & AutoLister bimbingan.
- `npm run test:agent` — test multi-model failover, parser/lookup jadwal UMM, diff revisi, isolasi privasi, dan reminder.

### 3. Ambil JID Grup & Jalankan Bot
```bash
npm run list-groups
npm start
```

## Cara Update Jadwal UTS/UAS Informatika UMM
Karena situs `informatika.umm.ac.id` dilindungi Cloudflare Anti-Bot Challenge, gunakan salah satu jalur aman berikut setiap kali ada PDF baru atau revisi:
1. **Via Chat WA Pribadi**: kirim file PDF jadwal ke chat pribadi Anda sendiri dengan caption `!update-uas` atau `!update-uts` (atau nama file mengandung `Jadwal` + `UTS`/`UAS`).
2. **Via Folder Drop Lokal**: simpan/download PDF ke `data/schedules/inbox/` — bot otomatis mendeteksi dalam 5 detik, mem-parse, menghitung diff revisi, dan mengirim rangkuman MK Semester 7 + PDF ke grup `infoo`.
3. **Via Link Non-Cloudflare** (opsional, mis. Google Drive): kirim `!watch-url <link>` di chat pribadi Anda agar bot memantau perubahan file secara berkala.

## Perintah Utama
- `@tag bot <pertanyaan>` — tanya apa saja ke AI Agent (contoh: `@Agus Pembelajaran Mesin A di ruang mana jam berapa?`)
- `!uas` / `!uts` — tampilkan rangkuman MK Semester 7 (warna kuning) terbaru
- `!ingatkan besok jam 08.00 bawa KTM` — buat pengingat untuk chat tersebut
- `!reminder` / `!reminder hapus 1` — lihat atau batalkan pengingat chat ini
- `!model` — lihat status & cooldown semua model AI fallback
- `!bimbingan` *(khusus DM pribadi)* — cek status sesi bimbingan terakhir
- `!help` — daftar perintah lengkap
