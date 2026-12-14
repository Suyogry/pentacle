'use strict';
// Wave 2l: read-only access to the operator's private memory workspace for
// the voice companion. Only documents listed in the workspace catalogs are
// readable, each confined to the root, a regular Markdown file of bounded
// size, with secrets masked before the text reaches the model.
const fs = require('node:fs');
const path = require('node:path');
const { VoiceError } = require('./voice_config');
const { mask } = require('./voice_activity');

const CATALOGS = [['catalog/documents.json', true], ['catalog/archive.json', false]];
const MAX_FILE = 256 * 1024, READ_CHARS = 8000, READ_BYTES = 16 * 1024;
const RESULTS = 8, SUMMARY = 300, SEARCH_CHARS = 6000;
const REFUSED = /(?:^|\/)(?:_artifacts|\.git|\.venv|node_modules)(?:\/|$)/;
const STOP = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'was', 'what', 'my', 'me',
  'i', 'about', 'did', 'do', 'we', 'it', 'that', 'this', 'with', 'from', 'at', 'by']);
const LATEST = '[Latest checkpoint]\n';
const CHECKPOINT = /^(?:#+\s*)?(?:[\w ]+ )?checkpoint\b/i;
const words = text => String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !STOP.has(w));
const clipBytes = (text, max) => Buffer.byteLength(text) <= max ? text
  : Buffer.from(text).subarray(0, max).toString('utf8').replace(/�+$/, '');

class MemoryReader {
  constructor({ root = null } = {}) {
    this.root = root ? path.resolve(root) : null;
    this.cache = new Map(); // catalog path -> { mtime, entries }
  }
  configured() { return !!this.root; }
  realRoot() {
    if (!this.root) throw new VoiceError('voice_memory_unconfigured', 404);
    try { return fs.realpathSync(this.root); } catch { throw new VoiceError('voice_memory_unavailable', 503); }
  }
  // Catalog entries with `active`, re-read when a catalog file changes.
  entries() {
    const root = this.realRoot();
    const out = [];
    for (const [rel, active] of CATALOGS) {
      const file = path.join(root, rel);
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      let cached = this.cache.get(file);
      if (!cached || cached.mtime !== stat.mtimeMs) {
        let list = [];
        try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); list = Array.isArray(data) ? data : []; } catch { list = []; }
        cached = { mtime: stat.mtimeMs, entries: list.filter(e => e && typeof e.id === 'string' && typeof e.path === 'string') };
        this.cache.set(file, cached);
      }
      for (const entry of cached.entries) out.push({ ...entry, active });
    }
    return out;
  }
  // Ranked by words matched, then active before archive, then newest.
  search(query) {
    const terms = [...new Set(words(query))];
    if (!terms.length) return { results: [], note: 'Give one or more keywords.' };
    const scored = [];
    for (const e of this.entries()) {
      const hay = new Set(words([e.id.replace(/_/g, ' '), e.title, e.summary, ...(Array.isArray(e.tags) ? e.tags : [])].join(' ')));
      const score = terms.filter(t => hay.has(t) || [...hay].some(w => w.length > 3 && t.length > 3 && (w.startsWith(t) || t.startsWith(w)))).length;
      if (score) scored.push({ e, score });
    }
    scored.sort((a, b) => b.score - a.score || (b.e.active - a.e.active)
      || String(b.e.updated_at || '').localeCompare(String(a.e.updated_at || '')) || a.e.id.localeCompare(b.e.id));
    const results = [];
    let size = 0;
    for (const { e } of scored.slice(0, RESULTS)) {
      const item = { doc_id: e.id, title: mask(e.title, 300), type: e.type || null, status: e.status || null,
        updated_at: e.updated_at || null, archived: !e.active, summary: mask(e.summary, SUMMARY) };
      size += JSON.stringify(item).length;
      if (size > SEARCH_CHARS) break;
      results.push(item);
    }
    return { results, matches: scored.length };
  }
  // Wave 2m: the most recently updated work items (any status), else the
  // newest documents; and the last checkpoint paragraph of one document.
  recent(count = 5) {
    // Newest first; a missing updated_at sorts last; ties by doc_id.
    const stamp = e => typeof e.updated_at === 'string' ? e.updated_at : '';
    const newest = list => [...list].sort((a, b) => (!stamp(a) - !stamp(b)) || stamp(b).localeCompare(stamp(a)) || a.id.localeCompare(b.id));
    const all = this.entries();
    const work = all.filter(e => /(?:^|\/)work\//.test(e.path) || e.type === 'spec');
    return newest(work.length ? work : all).slice(0, count).map(e => ({ doc_id: e.id, title: mask(e.title, Infinity).slice(0, 120),
      status: e.status || null, updated_at: e.updated_at || null }));
  }
  checkpoint(docId) {
    const text = this.read(docId).text;
    // A cut document already leads with its latest checkpoint.
    if (text.startsWith(LATEST)) return text.slice(LATEST.length).split(/\n\s*\n/)[0].trim().slice(0, 1200);
    const paragraphs = text.split(/\n\s*\n/).filter(p => CHECKPOINT.test(p.trim()));
    return paragraphs.length ? paragraphs.at(-1).trim().slice(0, 1200) : null;
  }
  // One catalogued document, confined to the root.
  read(docId) {
    const root = this.realRoot();
    const entry = this.entries().find(e => e.id === docId);
    if (!entry) throw new VoiceError('voice_memory_document_unavailable', 404);
    const rel = entry.path;
    if (path.isAbsolute(rel) || REFUSED.test(rel) || !rel.endsWith('.md')) throw new VoiceError('voice_memory_document_refused', 403);
    let real;
    try { real = fs.realpathSync(path.join(root, rel)); } catch { throw new VoiceError('voice_memory_document_unavailable', 404); }
    if (!real.startsWith(root + path.sep) || REFUSED.test(path.relative(root, real)) || !real.endsWith('.md')) {
      throw new VoiceError('voice_memory_document_refused', 403);
    }
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_FILE) throw new VoiceError('voice_memory_document_refused', 403);
    const body = fs.readFileSync(real, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
    const total = body.length;
    // Masked over the whole text first, so a secret is never cut below the
    // length its pattern needs.
    const masked = mask(body, Infinity);
    let text = masked;
    if (masked.length > READ_CHARS || Buffer.byteLength(masked) > READ_BYTES) {
      // A work item's latest checkpoint comes first when the file is cut.
      const paragraphs = masked.split(/\n\s*\n/);
      const checkpoint = [...paragraphs].reverse().find(p => CHECKPOINT.test(p.trim()));
      if (checkpoint) text = LATEST + checkpoint.trim() + '\n\n[Document start]\n' + masked;
    }
    const clippedText = clipBytes(text.slice(0, READ_CHARS), READ_BYTES);
    return { doc_id: entry.id, title: mask(entry.title, 300), type: entry.type || null, status: entry.status || null,
      updated_at: entry.updated_at || null, archived: !entry.active, text: clippedText,
      truncated: clippedText.length < text.length, total_chars: total };
  }
}

module.exports = { MemoryReader, READ_CHARS, READ_BYTES, words };
