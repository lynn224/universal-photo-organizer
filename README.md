# Universal Photo Organizer v2.5.1 — Render Edition

Aplikasi web pengelompokan dan pengurutan foto FAT & POLE berbasis browser lokal dengan Rust API Gateway stateless di Render untuk Google Gemini.

## Fitur & Optimasi Utama
- **Privasi & Lokal di Browser**: ZIP sumber, ekstraksi foto, preview, cache IndexedDB, koreksi manual, CSV, dan ZIP hasil (`STORE`, byte foto identik 100%) diproses di browser.
- **Tanpa Kompresi / Resize**: Byte foto asli dikirim utuh ke Gemini tanpa penurunan kualitas.
- **Optimasi Penggunaan API Key (Tanpa Mengurangi Akurasi)**:
  - **Pass-1 Cache Sweep**: Seluruh cache-hit di IndexedDB diselesaikan lebih dulu sebelum request jaringan.
  - **Deduplikasi SHA-256 dalam ZIP**: Foto identik dalam satu ZIP hanya memanggil Gemini 1 kali.
  - **Validasi Magic Bytes di Gateway**: File rusak/non-gambar ditolak sebelum membakar kuota Gemini.
  - **Shared Cooldown + Jitter**: Mencegah antrean worker menabrak limit RPM bersamaan saat HTTP 429.
  - **Auto-Stop Kuota Habis**: Berhenti otomatis jika kuota harian habis atau model/key tidak valid.
  - **Multi-Key Rotation Opsional**: Mendukung beberapa key melalui `GEMINI_API_KEYS` (dipisah koma) dengan failover otomatis saat 429.

## Deploy ke Render (Langkah demi Langkah)
1. Ekstrak ZIP ini dan unggah seluruh isi folder `UniversalPhotoOrganizer_Render_v2.5/` ke root repository GitHub Anda (`Dockerfile`, `render.yaml`, `Cargo.toml`, `src/`, `static/` harus di root repo).
2. Di Render Dashboard, pilih **New + → Blueprint** dan hubungkan repository GitHub tersebut.
3. Pada menu **Environment**, atur variabel berikut:
   - `GEMINI_API_KEY`: API key dari Google AI Studio.
   - *(Opsional, untuk rotasi multi-key)* `GEMINI_API_KEYS`: `KEY_1,KEY_2,KEY_3` (jika diisi, gateway akan merotasi dan failover otomatis saat 429).
   - `GEMINI_MODEL`: default `gemini-3.5-flash-lite` (ubah ke model `generateContent` yang tersedia di akun Anda jika diperlukan, misalnya `gemini-2.5-flash-lite`).
   - `MAX_GLOBAL_INFLIGHT`: `4` (berlaku per instance Render).
4. Deploy dan verifikasi endpoint:
   ```bash
   curl -sS "https://NAMA-SERVICE.onrender.com/api/health"
   curl -sS "https://NAMA-SERVICE.onrender.com/api/config"
   ```

## Verifikasi & Pengujian Lokal
```bash
cargo fmt --check
cargo test
cargo build --release
node tests/frontend_unit_test.mjs
```

## Catatan Keamanan & Batasan
- API key hanya berada di Environment Variables Render dan tidak pernah dikirim ke browser atau ditulis ke log.
- Batas global concurrency (`MAX_GLOBAL_INFLIGHT`) bersifat *per-instance* (in-memory).
- Tanpa autentikasi, siapa pun yang memiliki URL dapat memakai kuota Gemini; atur batas kuota di Google AI Studio.
