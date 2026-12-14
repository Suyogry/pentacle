'use strict';
// Wave 2l: read-only memory workspace access, against a synthetic workspace.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MemoryReader } = require('../server/voice_memory');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-memory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  const doc = (id, rel, meta, body) => { write(rel, `---\nid: ${id}\n---\n${body}`); return { id, path: rel, title: meta.title, type: meta.type || 'note',
    status: meta.status || 'stable', summary: meta.summary || '', tags: meta.tags || [], updated_at: meta.updated_at || '2026-12-01' }; };
  return { root, write, doc, catalog: (active, archive = []) => {
    write('catalog/documents.json', JSON.stringify(active)); write('catalog/archive.json', JSON.stringify(archive));
  } };
}

test('Wave 2l: an unconfigured workspace refuses with a clear error', () => {
  const m = new MemoryReader({});
  assert.equal(m.configured(), false);
  assert.throws(() => m.search('car'), /voice_memory_unconfigured/);
  assert.throws(() => m.read('x'), /voice_memory_unconfigured/);
});

test('Wave 2l: search ranks by words matched, active before archive, newest first; bounded', t => {
  const w = workspace(t);
  const a = w.doc('pref_car', 'docs/personal/car.md', { title: 'Car preferences', summary: 'Prefers the blue car for trips.', tags: ['car'], updated_at: '2026-11-01' }, 'Blue.');
  const b = w.doc('decision_car_service', 'docs/decisions/car_service.md', { title: 'Car service decision', summary: 'Service the car in March.', updated_at: '2026-12-01' }, 'March.');
  const c = w.doc('old_car', 'work/completed/old_car/spec.md', { title: 'Old car sale', summary: 'Sold the old car.', status: 'completed', updated_at: '2026-12-05' }, 'Sold.');
  const d = w.doc('garden', 'docs/personal/garden.md', { title: 'Garden', summary: 'Tomatoes.' }, 'Tomatoes.');
  w.catalog([a, b, d], [c]);
  const m = new MemoryReader({ root: w.root });
  const { results, matches } = m.search('what did I decide about the car service');
  assert.equal(matches, 3);
  assert.deepEqual(results.map(r => r.doc_id), ['decision_car_service', 'pref_car', 'old_car']);
  assert.equal(results[2].archived, true);
  assert.deepEqual(m.search('tomatoes').results.map(r => r.doc_id), ['garden']);
  assert.deepEqual(m.search('the of').results, []);
  const many = Array.from({ length: 30 }, (_, i) => w.doc('n' + i, `docs/n${i}.md`, { title: 'Note ' + i, summary: 'shared word ' + 'x'.repeat(280) }, 'b'));
  w.catalog(many);
  const bounded = m.search('shared');
  assert.ok(bounded.results.length <= 8 && JSON.stringify(bounded.results).length <= 6000);
  assert.ok(bounded.results.every(r => r.summary.length <= 300));
});

test('Wave 2l: read returns a catalogued document without frontmatter, masked, with its metadata', t => {
  const w = workspace(t);
  const secret = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
  const body = 'Line one.\n\n' + 'Filler text. '.repeat(400) + '\n\nToken ' + secret + ' at the end.';
  const a = w.doc('pref_x', 'docs/personal/x.md', { title: 'X' }, body);
  w.catalog([a]);
  const r = new MemoryReader({ root: w.root }).read('pref_x');
  assert.ok(r.text.startsWith('Line one.'));
  assert.doesNotMatch(r.text, /^---|id: pref_x/);
  assert.ok(!r.text.includes(secret), 'a secret past 4,000 characters is masked');
  assert.equal(r.title, 'X'); assert.equal(r.updated_at, '2026-12-01'); assert.equal(r.truncated, false);
  assert.equal(r.total_chars, body.length);
});

test('Wave 2l: a long work item puts its latest checkpoint first; text bounded to 8,000 characters and 16 KB', t => {
  const w = workspace(t);
  const body = '# Spec\n\n' + 'Detail paragraph. '.repeat(800) + '\n\nWave 1 checkpoint: old state.\n\nMore. '.repeat(3) + '\n\nWave 9 checkpoint: next is the live check.';
  const s = w.doc('spec_a', 'work/in_progress/a/spec.md', { title: 'A', type: 'work' }, body);
  const wide = w.doc('wide', 'docs/wide.md', { title: 'Wide' }, '確認済み。'.repeat(5000));
  w.catalog([s, wide]);
  const m = new MemoryReader({ root: w.root });
  const r = m.read('spec_a');
  assert.ok(r.text.startsWith('[Latest checkpoint]\nWave 9 checkpoint: next is the live check.'));
  assert.ok(r.text.length <= 8000 && r.truncated === true && r.total_chars === body.length);
  const v = m.read('wide');
  assert.ok(Buffer.byteLength(v.text) <= 16 * 1024 && v.truncated === true && !v.text.endsWith('�'));
});

test('Wave 2l: only catalogued Markdown inside the root is readable', t => {
  const w = workspace(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.md'), 'outside');
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(w.root, 'link.md'));
  w.write('notes/plain.txt', 'text');
  w.write('work/a/_artifacts/raw.md', 'raw');
  w.write('big.md', 'x'.repeat(300 * 1024));
  w.write('uncatalogued.md', 'hidden');
  w.write('soul.md', 'host details');
  const entry = (id, p) => ({ id, path: p, title: id, summary: '' });
  w.catalog([entry('link', 'link.md'), entry('txt', 'notes/plain.txt'), entry('art', 'work/a/_artifacts/raw.md'),
    entry('big', 'big.md'), entry('up', '../escape.md'), entry('abs', '/etc/hosts.md')]);
  const m = new MemoryReader({ root: w.root });
  for (const id of ['link', 'txt', 'art', 'big']) assert.throws(() => m.read(id), /voice_memory_document_refused/, id);
  assert.throws(() => m.read('up'), /voice_memory_document_(refused|unavailable)/);
  assert.throws(() => m.read('abs'), /voice_memory_document_refused/);
  assert.throws(() => m.read('uncatalogued'), /voice_memory_document_unavailable/);
  assert.throws(() => m.read('soul'), /voice_memory_document_unavailable/);
});

test('Wave 2l: catalogs are re-read when they change', t => {
  const w = workspace(t);
  w.catalog([w.doc('a', 'docs/a.md', { title: 'Alpha plan' }, 'A')]);
  const m = new MemoryReader({ root: w.root });
  assert.equal(m.search('alpha').results.length, 1);
  const later = Date.now() / 1000 + 5;
  w.catalog([w.doc('b', 'docs/b.md', { title: 'Beta plan' }, 'B')]);
  fs.utimesSync(path.join(w.root, 'catalog/documents.json'), later, later);
  assert.equal(m.search('alpha').results.length, 0);
  assert.equal(m.search('beta').results.length, 1);
});

test('Wave 2l: a secret straddling the 8,000-character cut is masked, never partly read', t => {
  const w = workspace(t);
  const token = '3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a3f';
  const key = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
  for (const [id, prefix] of [['hex', 'word '.repeat(1593) + 'api '], ['sk', 'word '.repeat(1598)]]) {
    const secret = id === 'hex' ? token : key;
    w.catalog([w.doc(id, `docs/${id}.md`, { title: id }, prefix + secret + ' end.')]);
    const r = new MemoryReader({ root: w.root }).read(id);
    for (let n = 8; n <= secret.length; n++) assert.ok(!r.text.includes(secret.slice(0, n)), id + ': no prefix of ' + n);
  }
});
