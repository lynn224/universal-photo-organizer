# CHANGELOG — Universal Photo Organizer v2.5.1 (Render Edition)

## Perbaikan Audit & Stabilitas
- **HTML (`static/index.html`)**: Menghapus duplikat `<button id="btn-cancel">` agar DOM valid.
- **Backend Concurrency (`src/main.rs`)**: Menyatukan state global dan per-sesi dalam satu `Mutex<LimiterState>` dengan pembersihan otomatis entri idle via RAII `Drop` dan timeout 300 detik.
- **CORS & Routing (`src/main.rs`)**: Menambahkan handler `OPTIONS` preflight, header `Retry-After` pada HTTP 429, serta pemotongan query string pada path routing.
- **Schema Gemini POLE (`src/main.rs` & `static/app.js`)**: Menambahkan field eksplisit `is_ext` (boolean) dan `pole_type` (`NORMAL`/`EXT`/`UNKNOWN`) agar klasifikasi EXT deterministik dan tidak hanya bergantung pada teks `code`.
- **Pembatalan Aktif (`static/app.js`)**: Mengimplementasikan `AbortController` per request aktif sehingga tombol **Batalkan** langsung memutus koneksi HTTP yang sedang berjalan.
- **Cache Key Lengkap (`static/app.js`)**: Menambahkan `NORMALIZER_VERSION` dan `RESULT_SCHEMA_VERSION` ke key IndexedDB (`MODE|SHA256|PROMPT_VERSION|MODEL_ID|NORMALIZER_VERSION|RESULT_SCHEMA_VERSION`).
- **Docker (`Dockerfile`)**: Menambahkan `ca-certificates` pada image runtime `debian:bookworm-slim` agar TLS/HTTPS ke Gemini stabil.

## Optimasi Penggunaan API Key (Tanpa Mengurangi Ketepatan)
1. **Pass-1 Local Cache Sweep (`static/app.js`)**: Memeriksa seluruh foto di IndexedDB sebelum memulai request jaringan. Foto cache-hit langsung selesai dengan 0 panggilan API.
2. **In-Flight SHA-256 Deduplication (`static/app.js`)**: Jika satu arsip ZIP berisi beberapa foto identik (SHA-256 sama), hanya **1** request Gemini yang dikirim; seluruh salinan lainnya langsung memakai hasil yang sama.
3. **Validasi Magic Bytes & Content-Length Sebelum API (`src/main.rs`)**: Menolak payload rusak/bukan gambar asli (cek header JPEG/PNG/WebP) dan ukuran >20 MiB sebelum memanggil Gemini.
4. **Shared Upstream Cooldown + Retry-After + Jitter (`static/app.js` & `src/main.rs`)**: Saat satu worker terkena 429 dari Gemini, semua worker berhenti sejenak sesuai `Retry-After` + jitter agar tidak memicu gelombang 429 berulang.
5. **Auto-Stop pada Kuota Habis / Auth Error (`static/app.js` & `src/main.rs`)**: Mengklasifikasikan error permanen (`QUOTA_EXHAUSTED`, `UPSTREAM_AUTH_ERROR`, `MODEL_UNAVAILABLE`) dengan `retryable: false` sehingga browser langsung menghentikan request tersisa tanpa membuang percobaan.
6. **Multi-Key Pool & Automatic Failover Opsional (`src/main.rs`)**: Mendukung `GEMINI_API_KEYS` (dipisahkan koma di Render ENV) di samping `GEMINI_API_KEY`. Melakukan rotasi round-robin dan memindahkan key yang terkena 429 ke cooldown 60 detik sambil langsung mencoba key sehat berikutnya.
7. **Efisiensi Output Token (`src/main.rs`)**: Menetapkan `maxOutputTokens: 512` dan instruksi `reason` ringkas (maks 1 kalimat) tanpa mengubah kualitas identifikasi visual atau resolusi foto.
