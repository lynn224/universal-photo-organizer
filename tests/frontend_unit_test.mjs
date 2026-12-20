import assert from 'node:assert/strict';

function normalizeFat(raw) {
  const s = String(raw || '').toUpperCase().replace(/[.]/g, ' ').replace(/\s+/g, ' ').trim();
  let m = s.match(/FAT\s*[-_ ]?\s*([A-Z0-9]+(?:[-_][A-Z0-9]+)*)/);
  if (m) return 'FAT_' + m[1].replace(/-/g, '_');
  m = s.match(/\b([A-Z]\d{1,4})\b/);
  return m ? 'FAT_' + m[1] : '';
}

function normalizePole(raw, reason = '', isExtFlag = false, poleType = '') {
  const all = (String(raw || '') + ' ' + String(reason || '') + ' ' + String(poleType || '')).toUpperCase();
  const ext =
    Boolean(isExtFlag) ||
    String(poleType || '').toUpperCase() === 'EXT' ||
    /\bEXT(?:ENSION)?\b|^EXT[_ -]|[^A-Z]EXT[_ -]/.test(all);
  let m = String(raw || '')
    .toUpperCase()
    .match(/(?:^|[^A-Z0-9])(?:EXT(?:ENSION)?[_ -]*)?(\d{1,2})\s*M\s*(\d{1,2})(?:$|[^A-Z0-9])/);
  if (!m) m = all.match(/\b(\d{1,2})\s*M\s*(\d{1,2})\b/);
  if (!m) return '';
  return (ext ? 'EXT_' : '') + m[1] + 'M' + m[2];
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

console.log('ALL FRONTEND UNIT TESTS PASSED');
