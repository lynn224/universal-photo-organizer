use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tiny_http::{Header, Method, Response, Server, StatusCode};

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_SESSION_INFLIGHT: usize = 2;
const PROMPT_VERSION: &str = "upo-render-prompt-2";
const NORMALIZER_VERSION: &str = "norm-3";
const RESULT_SCHEMA_VERSION: &str = "schema-2";
const KEY_COOLDOWN_SECS: u64 = 60;

struct LimiterState {
    global_active: usize,
    by_session: HashMap<String, (usize, Instant)>,
}

impl LimiterState {
    fn new() -> Self {
        Self {
            global_active: 0,
            by_session: HashMap::new(),
        }
    }

    fn cleanup_idle(&mut self) {
        let now = Instant::now();
        self.by_session.retain(|_, (count, last)| {
            *count > 0 || now.duration_since(*last) < Duration::from_secs(300)
        });
    }

    fn try_acquire(&mut self, session_id: &str, max_global: usize) -> bool {
        self.cleanup_idle();
        let entry = self
            .by_session
            .entry(session_id.to_string())
            .or_insert((0, Instant::now()));
        if self.global_active >= max_global || entry.0 >= MAX_SESSION_INFLIGHT {
            return false;
        }
        self.global_active += 1;
        entry.0 += 1;
        entry.1 = Instant::now();
        true
    }

    fn release(&mut self, session_id: &str) {
        self.global_active = self.global_active.saturating_sub(1);
        if let Some(entry) = self.by_session.get_mut(session_id) {
            entry.0 = entry.0.saturating_sub(1);
            entry.1 = Instant::now();
            if entry.0 == 0 {
                self.by_session.remove(session_id);
            }
        }
    }
}

struct Permit {
    limiter: Arc<Mutex<LimiterState>>,
    session_id: String,
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.limiter.lock() {
            guard.release(&self.session_id);
        }
    }
}

/// Manages one or more Gemini API keys from ENV (`GEMINI_API_KEYS` or `GEMINI_API_KEY`).
/// Rotates round-robin across healthy keys and temporarily cools down any key that hits 429.
struct ApiKeyPool {
    keys: Vec<String>,
    cooldowns: Mutex<Vec<Option<Instant>>>,
    cursor: Mutex<usize>,
}

impl ApiKeyPool {
    fn new(keys: Vec<String>) -> Self {
        let len = keys.len();
        Self {
            keys,
            cooldowns: Mutex::new(vec![None; len]),
            cursor: Mutex::new(0),
        }
    }

    fn len(&self) -> usize {
        self.keys.len()
    }

    /// Picks the next available key index, preferring keys not in cooldown.
    fn pick(&self, exclude: &[usize]) -> Option<(usize, &str)> {
        let len = self.keys.len();
        if len == 0 {
            return None;
        }
        let now = Instant::now();
        let start = {
            let mut c = self.cursor.lock().unwrap();
            let s = *c % len;
            *c = (*c + 1) % len;
            s
        };
        let mut cd = self.cooldowns.lock().unwrap();

        // Pass 1: find a non-excluded key that is not in cooldown
        for offset in 0..len {
            let idx = (start + offset) % len;
            if exclude.contains(&idx) {
                continue;
            }
            if let Some(until) = cd[idx] {
                if now >= until {
                    cd[idx] = None;
                } else {
                    continue;
                }
            }
            return Some((idx, &self.keys[idx]));
        }

        // Pass 2: if all non-excluded keys are in cooldown, pick the one closest to expiring
        let mut best: Option<(usize, Instant)> = None;
        for offset in 0..len {
            let idx = (start + offset) % len;
            if exclude.contains(&idx) {
                continue;
            }
            let until = cd[idx].unwrap_or(now);
            if best.map(|(_, t)| until < t).unwrap_or(true) {
                best = Some((idx, until));
            }
        }
        best.map(|(idx, _)| (idx, self.keys[idx].as_str()))
    }

    fn mark_cooldown(&self, idx: usize, secs: u64) {
        if let Ok(mut cd) = self.cooldowns.lock() {
            if idx < cd.len() {
                cd[idx] = Some(Instant::now() + Duration::from_secs(secs));
            }
        }
    }
}

fn load_api_keys() -> Vec<String> {
    let mut keys = Vec::new();
    if let Ok(multi) = env::var("GEMINI_API_KEYS") {
        for part in multi.split(',') {
            let k = part.trim();
            if !k.is_empty() && !keys.iter().any(|x| x == k) {
                keys.push(k.to_string());
            }
        }
    }
    if let Ok(single) = env::var("GEMINI_API_KEY") {
        let k = single.trim();
        if !k.is_empty() && !keys.iter().any(|x| x == k) {
            keys.push(k.to_string());
        }
    }
    keys
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

fn with_cors(resp: Response<std::io::Cursor<Vec<u8>>>) -> Response<std::io::Cursor<Vec<u8>>> {
    resp.with_header(header("Access-Control-Allow-Methods", "GET, POST, OPTIONS"))
        .with_header(header(
            "Access-Control-Allow-Headers",
            "Content-Type, X-Organizer-Mode, X-Photo-Id, X-Source-Name, X-Client-Session",
        ))
        .with_header(header("X-Content-Type-Options", "nosniff"))
}

fn respond_json(status: u16, body: Value) -> Response<std::io::Cursor<Vec<u8>>> {
    with_cors(
        Response::from_string(body.to_string())
            .with_status_code(StatusCode(status))
            .with_header(header("Content-Type", "application/json; charset=utf-8"))
            .with_header(header("Cache-Control", "no-store")),
    )
}

fn respond_json_retry(
    status: u16,
    retry_after_secs: u64,
    body: Value,
) -> Response<std::io::Cursor<Vec<u8>>> {
    respond_json(status, body).with_header(header("Retry-After", &retry_after_secs.to_string()))
}

fn respond_text(status: u16, body: String, mime: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    with_cors(
        Response::from_string(body)
            .with_status_code(StatusCode(status))
            .with_header(header("Content-Type", mime)),
    )
}

fn mime_ok(m: &str) -> bool {
    matches!(m, "image/jpeg" | "image/png" | "image/webp")
}

/// Verify image magic bytes before spending a Gemini API request on corrupt/non-image data.
fn magic_bytes_ok(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/jpeg" => bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF,
        "image/png" => {
            bytes.len() >= 8
                && bytes[0..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        }
        "image/webp" => {
            bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP"
        }
        _ => false,
    }
}

fn safe_meta(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect::<String>()
}

fn parse_retry_after_secs(message: &str) -> Option<u64> {
    let lower = message.to_ascii_lowercase();
    let idx = lower.find("retry in ")?;
    let rest = &lower[idx + 9..];
    let num_str: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let val = num_str.parse::<f64>().ok()?;
    if val.is_finite() && val > 0.0 {
        Some((val.ceil() as u64).clamp(2, 120))
    } else {
        None
    }
}

fn classify_gemini_error(status: u16, message: &str) -> (&'static str, bool, u64) {
    let lower = message.to_ascii_lowercase();
    if status == 401 || status == 403 || lower.contains("api key") || lower.contains("permission") {
        return ("UPSTREAM_AUTH_ERROR", false, 0);
    }
    if status == 404 || lower.contains("not found") || lower.contains("not supported") {
        return ("MODEL_UNAVAILABLE", false, 0);
    }
    if status == 429 {
        if lower.contains("per minute") || lower.contains("rpm") || lower.contains("retry in") {
            let secs = parse_retry_after_secs(message).unwrap_or(60);
            return ("UPSTREAM_RATE_LIMIT", true, secs);
        }
        if lower.contains("per day") || lower.contains("daily") || lower.contains("billing") {
            return ("QUOTA_EXHAUSTED", false, 0);
        }
        let secs = parse_retry_after_secs(message).unwrap_or(30);
        return ("UPSTREAM_RATE_LIMIT", true, secs);
    }
    if status >= 500 {
        return ("UPSTREAM_SERVER_ERROR", true, 4);
    }
    ("UPSTREAM_BAD_REQUEST", false, 0)
}

fn schema(mode: &str) -> Value {
    if mode == "POLE" {
        json!({
            "type": "OBJECT",
            "properties": {
                "results": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "id": { "type": "STRING" },
                            "code": { "type": "STRING" },
                            "is_ext": { "type": "BOOLEAN" },
                            "pole_type": { "type": "STRING", "enum": ["NORMAL", "EXT", "UNKNOWN"] },
                            "state": { "type": "STRING", "enum": ["POLE", "REVIEW"] },
                            "code_confidence": { "type": "NUMBER" },
                            "state_confidence": { "type": "NUMBER" },
                            "reason": { "type": "STRING" }
                        },
                        "required": [
                            "id", "code", "is_ext", "pole_type", "state",
                            "code_confidence", "state_confidence", "reason"
                        ]
                    }
                }
            },
            "required": ["results"]
        })
    } else {
        json!({
            "type": "OBJECT",
            "properties": {
                "results": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "id": { "type": "STRING" },
                            "code": { "type": "STRING" },
                            "state": { "type": "STRING", "enum": ["TERBUKA", "TERTUTUP", "REVIEW"] },
                            "code_confidence": { "type": "NUMBER" },
                            "state_confidence": { "type": "NUMBER" },
                            "reason": { "type": "STRING" }
                        },
                        "required": [
                            "id", "code", "state",
                            "code_confidence", "state_confidence", "reason"
                        ]
                    }
                }
            },
            "required": ["results"]
        })
    }
}

fn analyze(
    req: &mut tiny_http::Request,
    client: &reqwest::blocking::Client,
    key_pool: &Arc<ApiKeyPool>,
    model: &str,
    limiter: &Arc<Mutex<LimiterState>>,
    max_active: usize,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let mime = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Content-Type"))
        .map(|h| h.value.as_str())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mode = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Organizer-Mode"))
        .map(|h| h.value.as_str())
        .unwrap_or("FAT")
        .trim()
        .to_ascii_uppercase();
    let photo_id = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Photo-Id"))
        .map(|h| safe_meta(h.value.as_str(), 100))
        .unwrap_or_default();
    let source_name = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Source-Name"))
        .map(|h| safe_meta(h.value.as_str(), 180))
        .unwrap_or_else(|| "foto".into());
    let session_id = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Client-Session"))
        .map(|h| safe_meta(h.value.as_str(), 80))
        .unwrap_or_default();

    if !matches!(mode.as_str(), "FAT" | "POLE") {
        return respond_json(
            400,
            json!({"ok": false, "code": "INVALID_MODE", "retryable": false, "error": "Mode harus FAT atau POLE"}),
        );
    }
    if !mime_ok(&mime) {
        return respond_json(
            415,
            json!({"ok": false, "code": "UNSUPPORTED_MEDIA", "retryable": false, "error": "Format gambar harus JPEG, PNG, atau WebP"}),
        );
    }
    if photo_id.is_empty() || session_id.is_empty() {
        return respond_json(
            400,
            json!({"ok": false, "code": "MISSING_HEADERS", "retryable": false, "error": "X-Photo-Id dan X-Client-Session wajib diisi"}),
        );
    }

    // Reject oversized payloads early via Content-Length before allocating RAM or taking a slot
    if let Some(len) = req.body_length() {
        if len == 0 {
            return respond_json(
                400,
                json!({"ok": false, "code": "EMPTY_BODY", "retryable": false, "error": "Data gambar kosong"}),
            );
        }
        if len > MAX_IMAGE_BYTES {
            return respond_json(
                413,
                json!({"ok": false, "code": "PAYLOAD_TOO_LARGE", "retryable": false, "error": "Ukuran foto melebihi batas 20 MiB"}),
            );
        }
    }

    let acquired = limiter
        .lock()
        .map(|mut g| g.try_acquire(&session_id, max_active))
        .unwrap_or(false);
    if !acquired {
        return respond_json_retry(
            429,
            2,
            json!({
                "ok": false,
                "code": "GATEWAY_BUSY",
                "retryable": true,
                "retry_after_seconds": 2,
                "error": "Kapasitas penuh: batas global atau batas 2 request untuk sesi ini tercapai. Coba lagi sebentar."
            }),
        );
    }
    let _permit = Permit {
        limiter: limiter.clone(),
        session_id,
    };

    let mut bytes = Vec::new();
    if let Err(e) = req
        .as_reader()
        .take((MAX_IMAGE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
    {
        return respond_json(
            400,
            json!({"ok": false, "code": "READ_ERROR", "retryable": false, "error": format!("Gagal membaca gambar: {e}")}),
        );
    }
    if bytes.is_empty() {
        return respond_json(
            400,
            json!({"ok": false, "code": "EMPTY_BODY", "retryable": false, "error": "Data gambar kosong"}),
        );
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return respond_json(
            413,
            json!({"ok": false, "code": "PAYLOAD_TOO_LARGE", "retryable": false, "error": "Ukuran foto melebihi batas 20 MiB"}),
        );
    }
    if !magic_bytes_ok(&mime, &bytes) {
        return respond_json(
            415,
            json!({"ok": false, "code": "INVALID_IMAGE_BYTES", "retryable": false, "error": "Header byte gambar tidak cocok dengan Content-Type (file rusak atau bukan gambar valid)"}),
        );
    }

    let instruction = if mode == "POLE" {
        "MODE POLE: baca hanya kode ukuran/tipe pole seperti 7M2, 7M3, 7M4, 9M4. Jika label asli mengandung penanda kata EXT atau EXTENSION di bagian mana pun (termasuk watermark/teks kecil), isi is_ext=true, pole_type='EXT', dan field code WAJIB diawali EXT_, misalnya 'SBGD-5 Ext 7m4' menjadi 'EXT_7M4'. Jika EXT tidak terlihat, isi is_ext=false, pole_type='NORMAL', dan tulis misalnya 7M4. Jika kode tidak jelas isi is_ext=false, pole_type='UNKNOWN', state='REVIEW'. Jangan menilai terbuka/tertutup. Tulis reason singkat (maks 1 kalimat)."
    } else {
        "MODE FAT: identifikasi kode FAT dan klasifikasikan TERBUKA, TERTUTUP, atau REVIEW. Jangan menebak. Jika kode tidak terbaca isi string kosong. Pertahankan kode yang terbaca secara lengkap pada hasil mentah; normalisasi FAT dilakukan di browser. Tulis reason singkat (maks 1 kalimat)."
    };

    let body = json!({
        "contents": [{
            "role": "user",
            "parts": [
                {"text": format!("{}\nPHOTO_ID={} SOURCE_NAME={}", instruction, photo_id, source_name)},
                {"inline_data": {"mime_type": mime, "data": BASE64.encode(&bytes)}}
            ]
        }],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
            "responseSchema": schema(&mode),
            "maxOutputTokens": 512
        }
    });

    // Free raw image bytes immediately after base64 payload is built to minimize RAM footprint
    drop(bytes);

    let endpoint = format!(
        "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent",
        model
    );

    let max_key_tries = key_pool.len().min(3);
    let mut tried_keys = Vec::with_capacity(max_key_tries);
    let mut last_err_resp = None;

    for _ in 0..max_key_tries {
        let Some((key_idx, api_key)) = key_pool.pick(&tried_keys) else {
            break;
        };
        tried_keys.push(key_idx);

        let upstream = match client
            .post(&endpoint)
            .header("x-goog-api-key", api_key)
            .json(&body)
            .send()
        {
            Ok(v) => v,
            Err(e) => {
                return respond_json(
                    502,
                    json!({"ok": false, "code": "UPSTREAM_NETWORK_ERROR", "retryable": true, "error": format!("Tidak dapat menghubungi Gemini: {e}")}),
                )
            }
        };

        let status = upstream.status();
        let raw = match upstream.text() {
            Ok(v) => v,
            Err(e) => {
                return respond_json(
                    502,
                    json!({"ok": false, "code": "UPSTREAM_READ_ERROR", "retryable": true, "error": format!("Gagal membaca respons Gemini: {e}")}),
                )
            }
        };
        let parsed: Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(_) => {
                return respond_json(
                    502,
                    json!({"ok": false, "code": "UPSTREAM_INVALID_JSON", "retryable": true, "error": "Respons Gemini bukan JSON valid"}),
                )
            }
        };

        if !status.is_success() {
            let message = parsed
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("Gemini API menolak permintaan");
            let code = status.as_u16().clamp(400, 599);
            let (err_code, retryable, retry_after) = classify_gemini_error(code, message);

            // If this key hit 429 and we have another key in the pool, cool down and fail over immediately
            if code == 429 {
                key_pool.mark_cooldown(key_idx, retry_after.max(KEY_COOLDOWN_SECS));
                if tried_keys.len() < max_key_tries {
                    last_err_resp = Some((code, err_code, retryable, retry_after, message.to_string()));
                    continue;
                }
            }

            let payload = json!({
                "ok": false,
                "code": err_code,
                "retryable": retryable,
                "retry_after_seconds": retry_after,
                "google_status": code,
                "error": format!("Gemini HTTP {code}: {message}")
            });
            return if retry_after > 0 {
                respond_json_retry(code, retry_after, payload)
            } else {
                respond_json(code, payload)
            };
        }

        let text = parsed
            .pointer("/candidates/0/content/parts")
            .and_then(Value::as_array)
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();

        let result: Value = match serde_json::from_str(text.trim()) {
            Ok(v) => v,
            Err(e) => {
                return respond_json(
                    502,
                    json!({
                        "ok": false,
                        "code": "SCHEMA_MISMATCH",
                        "retryable": true,
                        "error": format!("JSON hasil Gemini tidak sesuai skema: {e}")
                    }),
                )
            }
        };

        let row = result
            .get("results")
            .and_then(Value::as_array)
            .and_then(|a| {
                a.iter()
                    .find(|x| x.get("id").and_then(Value::as_str) == Some(photo_id.as_str()))
                    .or_else(|| if a.len() == 1 { a.first() } else { None })
            });

        return match row {
            Some(v) => respond_json(200, json!({"ok": true, "result": v})),
            None => respond_json(
                502,
                json!({"ok": false, "code": "MISSING_RESULT_ID", "retryable": true, "error": "Respons Gemini tidak memuat ID foto yang diminta"}),
            ),
        };
    }

    if let Some((code, err_code, retryable, retry_after, message)) = last_err_resp {
        let payload = json!({
            "ok": false,
            "code": err_code,
            "retryable": retryable,
            "retry_after_seconds": retry_after,
            "google_status": code,
            "error": format!("Gemini HTTP {code}: {message}")
        });
        return if retry_after > 0 {
            respond_json_retry(code, retry_after, payload)
        } else {
            respond_json(code, payload)
        };
    }

    respond_json(
        500,
        json!({"ok": false, "code": "NO_API_KEY", "retryable": false, "error": "Tidak ada GEMINI_API_KEY yang aktif"}),
    )
}

fn main() {
    let port = env::var("PORT").unwrap_or_else(|_| "10000".into());
    let bind = format!("0.0.0.0:{port}");
    let server = Server::http(&bind).unwrap_or_else(|e| panic!("Tidak dapat bind {bind}: {e}"));
    let keys = load_api_keys();
    if keys.is_empty() {
        panic!("GEMINI_API_KEY atau GEMINI_API_KEYS belum diatur pada Environment Render");
    }
    let key_pool = Arc::new(ApiKeyPool::new(keys));
    let model = env::var("GEMINI_MODEL").unwrap_or_else(|_| "gemini-3.5-flash-lite".into());
    let max_active = env::var("MAX_GLOBAL_INFLIGHT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4usize)
        .clamp(1, 12);

    let limiter = Arc::new(Mutex::new(LimiterState::new()));
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(150))
        .pool_idle_timeout(Duration::from_secs(30))
        .build()
        .expect("HTTP client");

    println!(
        "UPO Render gateway listening on {bind}; model={model}; global_concurrency={max_active} (per-instance); api_keys_configured={}",
        key_pool.len()
    );

    for mut req in server.incoming_requests() {
        let client = client.clone();
        let key_pool = key_pool.clone();
        let model = model.clone();
        let limiter = limiter.clone();
        std::thread::spawn(move || {
            let path = req.url().split('?').next().unwrap_or("/").to_string();
            let method = req.method().clone();
            let response = if method == Method::Options {
                with_cors(Response::from_string("").with_status_code(StatusCode(204)))
            } else if method == Method::Get && path == "/api/health" {
                let active = limiter.lock().map(|g| g.global_active).unwrap_or(0);
                respond_json(
                    200,
                    json!({
                        "ok": true,
                        "service": "upo-gemini-gateway",
                        "model": model,
                        "max_global_inflight": max_active,
                        "max_session_inflight": MAX_SESSION_INFLIGHT,
                        "active": active
                    }),
                )
            } else if method == Method::Get && path == "/api/config" {
                respond_json(
                    200,
                    json!({
                        "ok": true,
                        "model": model,
                        "prompt_version": PROMPT_VERSION,
                        "normalizer_version": NORMALIZER_VERSION,
                        "result_schema_version": RESULT_SCHEMA_VERSION,
                        "max_image_bytes": MAX_IMAGE_BYTES,
                        "max_global_inflight": max_active,
                        "max_session_inflight": MAX_SESSION_INFLIGHT
                    }),
                )
            } else if method == Method::Post && path == "/api/analyze" {
                analyze(&mut req, &client, &key_pool, &model, &limiter, max_active)
            } else if method == Method::Get
                && (path == "/" || path == "/index.html" || path == "/app.js" || path == "/style.css")
            {
                let file = match path.as_str() {
                    "/" | "/index.html" => "static/index.html",
                    "/app.js" => "static/app.js",
                    _ => "static/style.css",
                };
                match std::fs::read_to_string(file) {
                    Ok(body) => {
                        let mime = if file.ends_with(".js") {
                            "application/javascript; charset=utf-8"
                        } else if file.ends_with(".css") {
                            "text/css; charset=utf-8"
                        } else {
                            "text/html; charset=utf-8"
                        };
                        respond_text(200, body, mime)
                    }
                    Err(_) => respond_text(404, "File tidak ditemukan".into(), "text/plain"),
                }
            } else {
                respond_json(404, json!({"ok": false, "error": "Endpoint tidak ditemukan"}))
            };
            let _ = req.respond(response);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mime_and_magic_bytes() {
        assert!(mime_ok("image/jpeg"));
        assert!(mime_ok("image/png"));
        assert!(mime_ok("image/webp"));
        assert!(!mime_ok("application/zip"));

        assert!(magic_bytes_ok("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(!magic_bytes_ok("image/jpeg", b"not a jpeg"));
        assert!(magic_bytes_ok(
            "image/png",
            &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]
        ));
        assert!(magic_bytes_ok("image/webp", b"RIFF1234WEBP"));
        assert!(!magic_bytes_ok("image/webp", b"RIFF1234AVI "));
    }

    #[test]
    fn test_safe_meta_strips_control() {
        assert_eq!(safe_meta("abc\ndef\r\t123", 20), "abcdef123");
    }

    #[test]
    fn test_limiter_per_session_and_global() {
        let mut st = LimiterState::new();
        assert!(st.try_acquire("s1", 4));
        assert!(st.try_acquire("s1", 4));
        assert!(!st.try_acquire("s1", 4)); // max 2 per session
        assert!(st.try_acquire("s2", 4));
        assert!(st.try_acquire("s2", 4));
        assert!(!st.try_acquire("s3", 4)); // max 4 global
        st.release("s1");
        assert!(st.try_acquire("s3", 4));
        st.release("s1");
        st.release("s2");
        st.release("s2");
        st.release("s3");
        assert_eq!(st.global_active, 0);
        assert!(st.by_session.is_empty());
    }

    #[test]
    fn test_api_key_pool_rotation_and_cooldown() {
        let pool = ApiKeyPool::new(vec!["k1".into(), "k2".into()]);
        let (i1, k1) = pool.pick(&[]).unwrap();
        let (i2, k2) = pool.pick(&[]).unwrap();
        assert_ne!(i1, i2);
        assert_ne!(k1, k2);
        pool.mark_cooldown(0, 60);
        let (i3, k3) = pool.pick(&[]).unwrap();
        assert_eq!(i3, 1);
        assert_eq!(k3, "k2");
    }

    #[test]
    fn test_classify_gemini_error() {
        assert_eq!(
            classify_gemini_error(429, "Quota exceeded for quota metric per day"),
            ("QUOTA_EXHAUSTED", false, 0)
        );
        assert_eq!(
            classify_gemini_error(429, "Resource has been exhausted (e.g. check quota)."),
            ("UPSTREAM_RATE_LIMIT", true, 30)
        );
        assert_eq!(
            classify_gemini_error(429, "Quota exceeded per minute. Please retry in 57.034677087s."),
            ("UPSTREAM_RATE_LIMIT", true, 58)
        );
        assert_eq!(
            classify_gemini_error(403, "API key not valid"),
            ("UPSTREAM_AUTH_ERROR", false, 0)
        );
    }
}
