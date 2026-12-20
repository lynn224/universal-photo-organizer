import assert from 'node:assert/strict';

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

// FAT tests
assert.equal(normalizeFat('FAT A04'), 'FAT_A04');
assert.equal(normalizeFat('TLTH-1.036 FAT A06'), 'FAT_A06');
assert.equal(normalizeFat('KNRN01-1 FAT A10'), 'FAT_A10');
assert.equal(normalizeFat('A09'), 'FAT_A09');
assert.equal(normalizeFat(''), '');

// POLE & EXT tests
assert.equal(normalizePole('7m4'), '7M4');
assert.equal(normalizePole('SBGD-5 Ext 7m4'), 'EXT_7M4');
assert.equal(normalizePole('7m4 Ext'), 'EXT_7M4');
assert.equal(normalizePole('EXTENSION-7m4'), 'EXT_7M4');
assert.equal(normalizePole('Pole 9m4'), '9M4');
assert.equal(normalizePole('7M4', 'Terdapat stiker EXT di tiang', false, 'NORMAL'), 'EXT_7M4');
assert.equal(normalizePole('7M4', '', true, 'EXT'), 'EXT_7M4');
assert.equal(normalizePole('EXT_9M4', 'EXT_9M4', false, ''), 'EXT_9M4');

// Negative/negated EXT reason tests
assert.equal(normalizePole("9m4", "Label tertulis SBGD-5 9m4 tanpa keterangan EXT.", false, "NORMAL"), "9M4");
assert.equal(normalizePole("9m4", "Watermark terbaca 9m4 tanpa indikasi ext.", false, ""), "9M4");
assert.equal(normalizePole("9m4", "Tidak ada tanda EXT pada tiang.", false, "NORMAL"), "9M4");
console.log("ALL FRONTEND UNIT TESTS PASSED");
