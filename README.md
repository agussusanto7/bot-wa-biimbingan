# Bot WA Monitoring & Auto-List Bimbingan (Baileys)

Bot real-time berbasis **Node.js + `@whiskeysockets/baileys`** untuk memantau grup WA bimbingan dan otomatis melist **Vinito, Agus, Richa** ketika jadwal bimbingan valid dibuka.

## Fitur Utama
- **Tanpa browser (WebSocket langsung)** — super ringan & respon cepat.
- **Anti-race condition** — jeda natural acak (`jitterMs`), re-check snapshot terbaru tepat sebelum kirim, dan pantau post-send (`OVERWRITTEN` alert + opsional auto-koreksi 1x).
- **Anti-jebakan** — menolak `[Forwarded]` pengumuman TA, daftar pengingat Samanta, `CLOSED`, `Stop`, serta mengecualikan sesi khusus (*daftar sidang, bab 4, siap sidang, belum pernah bimbingan, kendala isi samanta, jalur publikasi*).
- **Dukung semua format `chat.md`** — `1.`, `1..5`, `dst.`, multi-section (`Senin/Selasa/Rabu/Kamis/Jumat`), section tanpa nomor `1.`, slot bolong di tengah, karakter tak terlihat (`\u2060`), penanda `FULL`/`Stop`, serta deduplikasi alias nama.
- **Aman untuk testing** — mode `TEST` (grup **Agus siuu**) dan `dryRun: true` default.

## Cara Pakai

### 1. Jalankan uji offline (tanpa konek WA)
```bash
npm run test:parser
```

### 2. Cek daftar grup WA & dapatkan JID
```bash
npm run list-groups
```
Scan QR dengan **WA Utama** (`Perangkat Tertaut -> Tautkan Perangkat`). Salin JID grup **Agus siuu** (dan nanti **Bimbingan TA (B.Nur Hayatin)**) ke `config.json`.

### 3. Testing Dry-Run di grup `Agus siuu`
Pastikan di `config.json`:
```json
"mode": "TEST",
"dryRun": true
```
Jalankan:
```bash
npm start
```
Kirim contoh pengumuman bimbingan lewat **Agus siuu Bot** — draft balasan akan muncul di terminal tanpa mengirim pesan.

### 4. Testing Full Auto Live di grup `Agus siuu`
Ubah `"dryRun": false` di `config.json`, lalu jalankan lagi `npm start`.

### 5. Pindah ke Grup Asli (`PROD`)
1. Isi `groups.PROD.jid` dengan JID grup **Bimbingan TA (B.Nur Hayatin)**.
2. Pastikan `allowedTriggerSenders.PROD.jids` atau `nameIncludes` cocok dengan **ibu Nurhay Dosen Pembimbing**.
3. Ubah `"mode": "PROD"` dan `"dryRun": false`.
4. Jalankan `npm start`.
