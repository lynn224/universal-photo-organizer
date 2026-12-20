'use strict';
const $ = id => document.getElementById(id);

let PROMPT_VERSION = 'upo-render-prompt-2';
let NORMALIZER_VERSION = 'norm-3';
let RESULT_SCHEMA_VERSION = 'schema-2';
let MODEL_ID = 'default';
let MAX_SESSION_WORKERS = 2;

const SESSION_ID = sessionStorage.getItem('upo_session') || crypto.randomUUID();
sessionStorage.setItem('upo_session', SESSION_ID);

let photos = [];
let cancelRequested = false;
let quotaExhausted = false;
let activeFilter = 'ALL';
let objectUrls = [];
let upstreamCooldownUntil = 0;
const activeControllers = new Set();

const cacheDb = new Promise((resolve, reject) => {
  try {
    const q = indexedDB.open('upo-local-cache-v2', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('results', { keyPath: 'key' });
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  } catch (e) {
    reject(e);
  }
});

async function cacheGet(key) {
  try {
    const db = await cacheDb;
    return await new Promise((res, rej) => {
      const q = db.transaction('results').objectStore('results').get(key);
      q.onsuccess = () => res(q.result?.value || null);
      q.onerror = () => rej(q.error);
    });
  } catch (_) {
    return null;
  }
}

async function cachePut(key, value) {
  try {
    const db = await cacheDb;
    await new Promise((res, rej) => {
      const q = db.transaction('results', 'readwrite').objectStore('results').put({
        key,
        value,
        savedAt: Date.now()
      });
      q.onsuccess = () => res();
      q.onerror = () => rej(q.error);
    });
  } catch (_) {
    // Fallback aman jika kuota IndexedDB penuh atau diblokir browser
  }
}

async function sha256(blob) {
  const b = await blob.arrayBuffer();
  const h = await crypto.subtle.digest('SHA-256', b);
  return [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, '0')).join('');
}

function setProgress(done, total, label) {
  const pct = (total ? Math.round((done / total) * 100) : 0) + '%';
  $('progress-percent').textContent = pct;
  $('progress-bar').style.width = pct;
  $('st-detail').textContent = `${done} / ${total}`;
  $('st-phase').textContent = label;
}

function cleanName(s) {
  return (s || 'foto').split('/').pop().replace(/[\\:*?"<>|]/g, '_').slice(0, 180) || 'foto';
}

function normalizeFat(raw) {
  const s = String(raw || '').toUpperCase().replace(/[.]/g, ' ').replace(/\s+/g, ' ').trim();
  let m = s.match(/FAT\s*[-_ ]?\s*([A-Z0-9]+(?:[-_][A-Z0-9]+)*)/);
  if (m) return 'FAT_' + m[1].replace(/-/g, '_');
  m = s.match(/\b([A-Z]\d{1,4})\b/);
  return m ? 'FAT_' + m[1] : '';
}

function hasPositiveExt(text) {
  let s = String(text || "").toUpperCase();
  s = s.replace(/\b(?:TANPA|TIDAK\s+ADA|TIDAK\s+TERDAPAT|TIDAK\s+TERLIHAT|BUKAN|NON|NO|WITHOUT)(?:\s+[A-Z0-9_-]+){0,3}\s+(?:EXT(?:ENSION)?)(?:\b|_|-)/g, " ");
  return /\bEXT(?:ENSION)?\b|^EXT[_ -]|[^A-Z]EXT[_ -]/.test(s);
}

function normalizePole(raw, reason = "", isExtFlag = false, poleType = "") {
  const rawUpper = String(raw || "").toUpperCase();
  const typeUpper = String(poleType || "").toUpperCase();
  const explicitExt = Boolean(isExtFlag) || typeUpper === "EXT" || hasPositiveExt(rawUpper);
  const ext = explicitExt || hasPositiveExt(reason);
  const all = (rawUpper + " " + String(reason || "") + " " + typeUpper).toUpperCase();
  let m = rawUpper.match(/(?:^|[^A-Z0-9])(?:EXT(?:ENSION)?[_ -]*)?(\d{1,2})\s*M\s*(\d{1,2})(?:$|[^A-Z0-9])/);
  if (!m) m = all.match(/\b(\d{1,2})\s*M\s*(\d{1,2})\b/);
  if (!m) return "";
  return (ext ? "EXT_" : "") + m[1] + "M" + m[2];
}

function safeStatus(raw, mode) {
  const s = String(raw || '').toUpperCase();
  if (mode === 'POLE') return s === 'POLE' ? 'POLE' : 'REVIEW';
  return ['TERBUKA', 'TERTUTUP'].includes(s) ? s : 'REVIEW';
}

function escapeCsv(v) {
  return '"' + String(v ?? '').replace(/"/g, '""') + '"';
}

function cacheKeyFor(p) {
  return [p.mode, p.sha256, PROMPT_VERSION, MODEL_ID, NORMALIZER_VERSION, RESULT_SCHEMA_VERSION].join('|');
}

function sleep(ms) {
  return new Promise(res => setTimeout(res, ms));
}

async function waitForCooldown() {
  while (!cancelRequested && !quotaExhausted) {
    const remaining = upstreamCooldownUntil - Date.now();
    if (remaining <= 0) return;
    const secs = Math.ceil(remaining / 1000);
    $("ai-message").textContent = `Limit per menit Gemini tercapai. Melanjutkan otomatis dalam ${secs} detik…`;
    await sleep(Math.min(remaining, 1000));
  }
}

async function importZip(file) {
  cancelRequested = false;
  quotaExhausted = false;
  upstreamCooldownUntil = 0;
  photos = [];
  objectUrls.forEach(URL.revokeObjectURL);
  objectUrls = [];
  $('btn-pick').disabled = true;
  $('mode-picker').disabled = true;
  $('btn-cancel').classList.remove('hidden');
  $('picked-name').textContent = `Membaca ${file.name} · ${(file.size / 1048576).toFixed(1)} MB`;
  $('st-msg').textContent = 'Mengekstrak ZIP di browser…';
  $('app-state').textContent = 'Mengekstrak';

  if (!window.JSZip) throw Error('JSZip gagal dimuat. Periksa koneksi lalu muat ulang.');
  const zip = await JSZip.loadAsync(file);
  const files = Object.values(zip.files).filter(
    f =>
      !f.dir &&
      /\.(jpe?g|png|webp)$/i.test(f.name) &&
      !f.name.split('/').some(p => p.startsWith('__MACOSX'))
  );
  if (files.some(f => (f._data?.uncompressedSize || 0) > 20 * 1024 * 1024)) {
    throw Error('Ada foto melebihi batas 20 MiB. Foto asli tidak akan dikompresi; keluarkan foto tersebut atau gunakan arsip terpisah.');
  }
  const estimated = files.reduce((n, f) => n + (f._data?.uncompressedSize || 0), 0);
  if (estimated > 1024 * 1024 * 1024) {
    throw Error('Ukuran ekstraksi ZIP diperkirakan melebihi 1 GiB. Pecah arsip menjadi beberapa ZIP agar browser stabil.');
  }
  if (!files.length) throw Error('Tidak ditemukan foto JPEG, PNG, atau WebP di dalam ZIP.');
  if (files.length > 3000) throw Error('Maksimal 3.000 foto per ZIP untuk menjaga penggunaan memori browser.');

  const mode = $('mode-picker').value;
  for (let i = 0; i < files.length; i++) {
    if (cancelRequested) throw Error('Impor dibatalkan.');
    const f = files[i];
    const blob = await f.async('blob');
    const name = cleanName(f.name);
    const mime = /\.png$/i.test(name) ? 'image/png' : /\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg';
    const normalized = new Blob([blob], { type: mime });
    const hash = await sha256(normalized);
    const id = `p${String(i + 1).padStart(5, '0')}_${hash.slice(0, 12)}`;
    const url = URL.createObjectURL(normalized);
    objectUrls.push(url);
    photos.push({
      id,
      name,
      blob: normalized,
      mime,
      sha256: hash,
      url,
      mode,
      code: '',
      status: 'REVIEW',
      confidence: 0,
      code_confidence: 0,
      state_confidence: 0,
      reason: 'Belum dianalisis',
      status_source: 'review'
    });
    setProgress(i + 1, files.length, 'Ekstraksi lokal');
  }
  $('picked-name').textContent = `${file.name} · ${photos.length} foto · arsip tidak diunggah`;
  $('st-msg').textContent = 'Ekstraksi selesai. Memeriksa cache lokal…';
  $('app-state').textContent = 'Memeriksa cache';
  await analyzeAll();
}

async function fetchAnalysisFromApi(p) {
  let attempt = 0;
  while (attempt < 5) {
    if (cancelRequested) throw Error('Dibatalkan');
    if (quotaExhausted) throw Error('Kuota API Gemini habis / tidak tersedia');
    await waitForCooldown();
    if (cancelRequested) throw Error('Dibatalkan');
    if (quotaExhausted) throw Error('Kuota API Gemini habis / tidak tersedia');

    attempt++;
    const controller = new AbortController();
    activeControllers.add(controller);
    try {
      const r = await fetch('/api/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': p.mime,
          'X-Organizer-Mode': p.mode,
          'X-Photo-Id': p.id,
          'X-Source-Name': encodeURIComponent(p.name),
          'X-Client-Session': SESSION_ID
        },
        body: p.blob,
        signal: controller.signal
      });
      let d = {};
      try {
        d = await r.json();
      } catch (_) {}

      if (r.ok && d.ok && d.result) { upstreamCooldownUntil = Math.max(upstreamCooldownUntil, Date.now() + 1800 + Math.floor(Math.random() * 1700));
        return d.result;
      }

      const msg = d.error || `HTTP ${r.status}`;
      const errCode = d.code || '';

      // Stop wasting API calls immediately on permanent quota/auth/model errors
      if (['QUOTA_EXHAUSTED', 'UPSTREAM_AUTH_ERROR', 'MODEL_UNAVAILABLE'].includes(errCode)) {
        quotaExhausted = true;
        throw Error(msg);
      }

      const isRetryable =
        d.retryable !== false && (r.status === 429 || r.status >= 500);
      if (isRetryable && attempt < 5) {
        const ra = Number(r.headers.get('Retry-After')) || Number(d.retry_after_seconds) || 0;
        const base = ra > 0 ? ra * 1000 : 1500 * 2 ** (attempt - 1);
        const jitter = Math.floor(Math.random() * 650);
        const waitMs = Math.min(125000, base + jitter);
        // Share cooldown across all workers on upstream Gemini rate limit
        if (errCode === 'UPSTREAM_RATE_LIMIT' || r.status === 429) {
          upstreamCooldownUntil = Math.max(upstreamCooldownUntil, Date.now() + waitMs);
        }
        await waitForCooldown();
        continue;
      }
      throw Error(msg);
    } finally {
      activeControllers.delete(controller);
    }
  }
  throw Error('Percobaan analisis habis');
}

function applyResult(p, r) {
  const raw = r.code || '';
  p.code =
    p.mode === 'FAT'
      ? normalizeFat(raw)
      : normalizePole(raw, r.reason || '', r.is_ext, r.pole_type || '');
  p.status = safeStatus(r.state, p.mode);
  p.code_confidence = Number(r.code_confidence) || 0;
  p.state_confidence = Number(r.state_confidence) || 0;
  p.confidence = Math.min(p.code_confidence, p.state_confidence);
  p.reason = r.reason || '';
  p.status_source = r.status_source === 'manual' ? 'manual' : 'gemini';
  if (!p.code || p.status === 'REVIEW' || p.confidence < 0.7) p.status = 'REVIEW';
}

async function analyzeAll() {
  let done = 0;
  let ok = 0;
  let cached = 0;
  let deduped = 0;
  const errors = [];

  // PASS 1: Fast local IndexedDB cache check across all photos (0 API calls)
  const uniqueMissGroups = new Map(); // cacheKey -> { leader, duplicates[] }
  for (const p of photos) {
    if (cancelRequested) break;
    const key = cacheKeyFor(p);
    const hit = await cacheGet(key);
    if (hit) {
      applyResult(p, hit);
      cached++;
      done++;
    } else if (uniqueMissGroups.has(key)) {
      // Exact duplicate photo in the same ZIP: reuse leader's API call
      uniqueMissGroups.get(key).duplicates.push(p);
    } else {
      uniqueMissGroups.set(key, { key, leader: p, duplicates: [] });
    }
  }

  setProgress(done, photos.length, 'Analisis Gemini');
  $('ai-progress-bar').style.width = (photos.length ? Math.round((done / photos.length) * 100) : 0) + '%';
  $('ai-message').textContent = `Cache lokal: ${cached} hit · Perlu API: ${uniqueMissGroups.size} foto unik`;
  renderSummary();

  // PASS 2: Send only unique cache-miss photos via bounded worker pool
  const queue = Array.from(uniqueMissGroups.values());
  const workerCount = Math.min(MAX_SESSION_WORKERS, Math.max(1, queue.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (queue.length && !cancelRequested && !quotaExhausted) {
      const group = queue.shift();
      const { key, leader, duplicates } = group;
      $('current-file').textContent = `Menganalisis: ${leader.name}`;
      try {
        const result = await fetchAnalysisFromApi(leader);
        applyResult(leader, result);
        await cachePut(key, result);
        ok++;
        done++;
        for (const dup of duplicates) {
          applyResult(dup, result);
          deduped++;
          done++;
        }
      } catch (e) {
        const errMsg = e.name === 'AbortError' ? 'Dibatalkan' : e.message;
        leader.status = 'REVIEW';
        leader.reason = errMsg;
        errors.push(`${leader.name}: ${errMsg}`);
        done++;
        for (const dup of duplicates) {
          dup.status = 'REVIEW';
          dup.reason = errMsg;
          done++;
        }
      }
      setProgress(done, photos.length, 'Analisis Gemini');
      $('ai-progress-bar').style.width = Math.round((done / photos.length) * 100) + '%';
      $('ai-message').textContent =
        `Selesai ${done}/${photos.length} · API ${ok} · cache ${cached}` +
        (deduped ? ` · duplikat hemat ${deduped}` : '') +
        ` · review/error ${errors.length}`;
      renderSummary();
    }
  });

  await Promise.all(workers);

  // Mark remaining unprocessed items if stopped early due to quota exhaustion
  if (quotaExhausted) {
    for (const group of queue) {
      for (const item of [group.leader, ...group.duplicates]) {
        item.status = 'REVIEW';
        item.reason = 'Dihentikan otomatis: kuota/akses API Gemini habis';
      }
    }
  }

  $('current-file').textContent = '';
  $('app-state').textContent = cancelRequested
    ? 'Dibatalkan'
    : quotaExhausted
      ? 'Kuota API habis'
      : 'Analisis selesai';
  $('st-msg').textContent = cancelRequested
    ? 'Analisis dihentikan. Hasil yang sudah selesai tetap tersedia.'
    : quotaExhausted
      ? 'Analisis dihentikan otomatis agar tidak membuang request saat kuota/key Gemini bermasalah.'
      : 'Analisis selesai. Periksa foto berstatus REVIEW sebelum ekspor.';
  $('ai-message').textContent += errors.length ? `\n${errors.slice(0, 5).join('\n')}` : '';
  $('btn-pick').disabled = false;
  $('mode-picker').disabled = false;
  $('btn-cancel').classList.add('hidden');
  renderSummary();
}

function sortedPhotos() {
  const mode = $('mode-picker').value;
  return [...photos].sort((a, b) => {
    const ra = a.status === 'REVIEW' || !a.code ? 1 : 0;
    const rb = b.status === 'REVIEW' || !b.code ? 1 : 0;
    if (ra !== rb) return ra - rb;
    const ca = a.code || '~';
    const cb = b.code || '~';
    const c = ca.localeCompare(cb, undefined, { numeric: true });
    if (c) return c;
    if (mode === 'FAT') {
      const rank = s => (s === 'TERBUKA' ? 0 : s === 'TERTUTUP' ? 1 : 2);
      return rank(a.status) - rank(b.status);
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });
}

function renderSummary() {
  const mode = $('mode-picker').value;
  const total = photos.length;
  const review = photos.filter(p => p.status === 'REVIEW').length;
  $('count-total').textContent = total;
  $('count-review').textContent = review;
  $('label-open').textContent = mode === 'POLE' ? 'Pole biasa' : 'Terbuka';
  $('label-closed').textContent = mode === 'POLE' ? 'Pole EXT' : 'Tertutup';
  $('count-open').textContent =
    mode === 'POLE'
      ? photos.filter(p => p.code && !p.code.startsWith('EXT_') && p.status !== 'REVIEW').length
      : photos.filter(p => p.status === 'TERBUKA').length;
  $('count-closed').textContent =
    mode === 'POLE'
      ? photos.filter(p => p.code.startsWith('EXT_') && p.status !== 'REVIEW').length
      : photos.filter(p => p.status === 'TERTUTUP').length;
  $('result-count').textContent = `${total} foto · cache tersimpan di browser`;
  const counts = {};
  photos
    .filter(p => p.code && p.status !== 'REVIEW')
    .forEach(p => (counts[p.code] = (counts[p.code] || 0) + 1));
  $('group-summary').textContent = Object.keys(counts).length
    ? 'Kelompok: ' +
      Object.entries(counts)
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
        .map(([c, n]) => `${c} (${n})`)
        .join(' · ')
    : '';
  $('btn-rebuild').disabled = !photos.length;
  document.querySelectorAll('.filter').forEach(b => {
    b.hidden =
      mode === 'POLE'
        ? ['TERBUKA', 'TERTUTUP'].includes(b.dataset.filter)
        : b.dataset.filter === 'POLE';
  });
  renderRows();
}

function renderRows() {
  const grid = $('preview-grid');
  grid.replaceChildren();
  const rows = sortedPhotos().filter(p => activeFilter === 'ALL' || p.status === activeFilter);
  if (!rows.length) {
    const e = document.createElement('div');
    e.className = 'empty-state';
    e.textContent = 'Tidak ada foto untuk ditampilkan.';
    grid.append(e);
    return;
  }
  for (const p of rows) {
    const card = document.createElement('article');
    card.className = 'photo-card';
    const img = document.createElement('img');
    img.className = 'photo-thumb';
    img.loading = 'lazy';
    img.src = p.url;
    img.alt = p.name;
    img.onclick = () => {
      $('dialog-title').textContent = p.name;
      $('dialog-image').src = p.url;
      $('photo-dialog').showModal();
    };
    card.append(img);
    const info = document.createElement('div');
    info.className = 'photo-info';
    const name = document.createElement('div');
    name.className = 'photo-target';
    name.textContent = p.name;
    info.append(name);
    const cl = document.createElement('label');
    cl.className = 'field-label';
    cl.textContent = 'Kode';
    const code = document.createElement('input');
    code.className = 'field';
    code.value = p.code;
    code.placeholder = p.mode === 'FAT' ? 'FAT_A01' : '7M4 / EXT_7M4';
    cl.append(code);
    info.append(cl);
    const sl = document.createElement('label');
    sl.className = 'field-label';
    sl.textContent = p.mode === 'FAT' ? 'Status' : 'Klasifikasi';
    const state = document.createElement('select');
    state.className = 'field';
    (p.mode === 'FAT' ? ['TERBUKA', 'TERTUTUP', 'REVIEW'] : ['POLE', 'REVIEW']).forEach(v => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = v;
      state.append(o);
    });
    state.value = p.status;
    sl.append(state);
    info.append(sl);
    const reason = document.createElement('div');
    reason.className = 'muted';
    reason.textContent = p.reason || '';
    info.append(reason);
    const save = document.createElement('button');
    save.className = 'button quiet save-card';
    save.textContent = 'Simpan koreksi';
    save.onclick = async () => {
      p.code =
        p.mode === 'FAT' ? normalizeFat(code.value) : normalizePole(code.value, code.value, false, '');
      p.status = state.value;
      p.status_source = 'manual';
      p.reason = 'Dikoreksi manual';
      p.code_confidence = 1;
      p.state_confidence = 1;
      p.confidence = 1;
      const savedEntry = {
        id: p.id,
        code: p.code,
        state: p.status,
        is_ext: p.code.startsWith('EXT_'),
        pole_type: p.code.startsWith('EXT_') ? 'EXT' : (p.mode === 'POLE' ? 'NORMAL' : undefined),
        code_confidence: 1,
        state_confidence: 1,
        reason: 'Dikoreksi manual',
        status_source: 'manual'
      };
      await cachePut(cacheKeyFor(p), savedEntry);
      renderSummary();
    };
    info.append(save);
    card.append(info);
    grid.append(card);
  }
}

async function exportZip() {
  const btn = $('btn-rebuild');
  btn.disabled = true;
  $('export-message').textContent = 'Menyusun ZIP di browser…';
  try {
    const out = new JSZip();
    const mode = $('mode-picker').value;
    const rows = sortedPhotos();
    const base = ($('zip-custom-name').value.trim() || 'Hasil_Pengurutan').replace(/[^a-zA-Z0-9_-]/g, '_');
    let index = 0;
    const used = new Set();
    const csv = [['No', 'Nama Asli', 'Kode', 'Status', 'Confidence', 'Alasan', 'SHA256']];
    for (const p of rows) {
      index++;
      const review = p.status === 'REVIEW' || !p.code;
      let folder = '';
      let label = p.code || 'TANPA_KODE';
      const status = p.status;
      if (mode === 'FAT') {
        folder = review ? '03_REVIEW' : '';
        label = p.code || 'REVIEW';
      } else {
        folder = review ? '03_REVIEW' : `POLE/${p.code}`;
        label = p.code || 'REVIEW';
      }
      const suffix = mode === 'FAT' ? `_${status}` : '';
      const ext = (p.name.match(/\.[^.]+$/) || ['.jpg'])[0].toLowerCase();
      let target = `${String(index).padStart(4, '0')}_${label}${suffix}${ext}`;
      let path = (folder ? folder + '/' : '') + target;
      let n = 1;
      while (used.has(path)) {
        target = `${String(index).padStart(4, '0')}_${label}${suffix}_${n++}${ext}`;
        path = (folder ? folder + '/' : '') + target;
      }
      used.add(path);
      out.file(path, p.blob, { binary: true, compression: 'STORE' });
      csv.push([index, p.name, p.code, status, p.confidence, p.reason, p.sha256]);
    }
    const csvText = '\uFEFF' + csv.map(row => row.map(escapeCsv).join(',')).join('\r\n');
    out.file('_laporan/laporan_pengurutan.csv', csvText);
    $('export-message').textContent = 'Membuat arsip ZIP…';
    const blob = await out.generateAsync({ type: 'blob', compression: 'STORE' }, meta => {
      $('export-message').textContent = `Membuat ZIP: ${Math.round(meta.percent)}%`;
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${base}.zip`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    $('export-message').textContent = `Selesai: ${base}.zip · ${(blob.size / 1048576).toFixed(1)} MB. File dibuat dan diunduh dari browser.`;
  } catch (e) {
    $('export-message').textContent = 'Gagal membuat ZIP: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

$('btn-pick').onclick = () => $('zip-picker').click();
$('zip-picker').onchange = async e => {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    await importZip(f);
  } catch (err) {
    $('st-msg').textContent = err.message;
    $('app-state').textContent = 'Gagal';
    $('btn-pick').disabled = false;
    $('mode-picker').disabled = false;
  } finally {
    $('btn-cancel').classList.add('hidden');
    e.target.value = '';
  }
};
$('btn-cancel').onclick = () => {
  cancelRequested = true;
  activeControllers.forEach(c => c.abort());
  activeControllers.clear();
  $('ai-message').textContent = 'Membatalkan request aktif…';
};
$('btn-rebuild').onclick = exportZip;
$('dialog-close').onclick = () => $('photo-dialog').close();
document.querySelectorAll('.filter').forEach(b =>
  (b.onclick = () => {
    activeFilter = b.dataset.filter;
    document.querySelectorAll('.filter').forEach(x => x.classList.toggle('active', x === b));
    renderRows();
  })
);

(async () => {
  try {
    const r = await fetch('/api/config');
    const c = await r.json();
    MODEL_ID = c.model || 'default';
    if (c.prompt_version) PROMPT_VERSION = c.prompt_version;
    if (c.normalizer_version) NORMALIZER_VERSION = c.normalizer_version;
    if (c.result_schema_version) RESULT_SCHEMA_VERSION = c.result_schema_version;
    if (c.max_session_inflight) MAX_SESSION_WORKERS = Math.min(2, Number(c.max_session_inflight) || 2);
    $('ai-state').textContent = `Gemini ${MODEL_ID} · maksimum global ${c.max_global_inflight} request`;
    $('ai-message').textContent = 'Siap. Setiap browser memiliki sesi dan cache lokal terpisah.';
  } catch (e) {
    $('ai-state').textContent = 'Gateway tidak tersedia';
    $('ai-message').textContent = 'Tidak dapat menghubungi layanan analisis.';
  }
})();
