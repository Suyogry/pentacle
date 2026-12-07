#!/usr/bin/env node
'use strict';
// Records the operator reading the accuracy set (Wave 2c packet section 4).
//   node scripts/speech_accuracy_record.js --set test/fixtures/speech_accuracy/set-v1.json --out ~/pentacle-accuracy [--resume]
// Serves one page on 127.0.0.1 behind a random path token. The browser
// records with the production voice client's microphone settings, converts to
// WAV PCM16 mono 24 kHz, and the server saves <id>.wav (0600, dir 0700).
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { readSet, readWav } = require('./speech_accuracy_run');

const MAX_SECONDS = 30;
const MAX_BYTES = 44 + MAX_SECONDS * 48000;
const REPO = path.resolve(__dirname, '..');

// Browser-side encoder, also unit-tested in Node: Float32 samples at
// `rate` -> WAV PCM16 mono 24 kHz (linear interpolation resampling).
function encodeWav(samples, rate) {
  const target = 24000, length = Math.max(0, Math.floor(samples.length * target / rate));
  const buffer = new ArrayBuffer(44 + length * 2), view = new DataView(buffer);
  const text = (at, s) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, target, true); view.setUint32(28, target * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i++) {
    const x = i * rate / target, j = Math.floor(x), f = x - j;
    const a = samples[j] || 0, b = samples[Math.min(j + 1, samples.length - 1)] || 0;
    const v = Math.max(-1, Math.min(1, a + (b - a) * f));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return buffer;
}

function page(set, token, saved) {
  const items = set.items.map(i => ({ id: i.id, prompt: i.prompt, condition: i.condition, saved: saved.has(i.id) }));
  return `<!doctype html><meta charset="utf-8"><title>Pentacle accuracy recording</title>
<style>body{font:18px system-ui;max-width:760px;margin:40px auto;padding:0 16px}#p{font-size:28px;margin:24px 0;min-height:3em}
button{font-size:18px;padding:10px 18px;margin-right:8px}.c{color:#666}.done{color:#080}</style>
<h1>Read each sentence</h1><p class="c">${set.notes ? set.notes.replace(/[<>&]/g, '') : ''}</p>
<div id="n" class="c"></div><div id="cond" class="c"></div><div id="p"></div>
<button id="rec">Record</button><button id="stop" disabled>Stop and save</button><button id="next">Skip</button><span id="s"></span>
<script>
const items = ${JSON.stringify(items)}; const token = ${JSON.stringify(token)};
${encodeWav.toString()}
let i = items.findIndex(x => !x.saved); if (i < 0) i = 0;
let ctx, src, node, chunks = [], stream;
const $ = id => document.getElementById(id);
function show() {
  const it = items[i]; const left = items.filter(x => !x.saved).length;
  $('n').textContent = 'Item ' + (i + 1) + ' of ' + items.length + ' (' + left + ' left)' + (it.saved ? ' - already saved' : '');
  $('cond').textContent = 'Condition: ' + it.condition; $('p').textContent = it.prompt; $('s').textContent = '';
}
$('rec').onclick = async () => {
  stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  ctx = new AudioContext(); src = ctx.createMediaStreamSource(stream); chunks = [];
  node = ctx.createScriptProcessor(4096, 1, 1); node.onaudioprocess = e => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  src.connect(node); node.connect(ctx.destination);
  $('rec').disabled = true; $('stop').disabled = false; $('s').textContent = ' recording...';
};
$('stop').onclick = async () => {
  node.disconnect(); src.disconnect(); stream.getTracks().forEach(t => t.stop());
  const total = chunks.reduce((n, c) => n + c.length, 0), all = new Float32Array(total); let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  const wav = encodeWav(all, ctx.sampleRate); await ctx.close();
  const r = await fetch('/' + token + '/save/' + items[i].id, { method: 'POST', body: wav });
  $('rec').disabled = false; $('stop').disabled = true;
  if (r.ok) { items[i].saved = true; $('s').textContent = ' saved'; const n = items.findIndex(x => !x.saved); if (n >= 0) { i = n; setTimeout(show, 600); } else $('p').textContent = 'All items recorded. You can close this page and stop the recorder.'; }
  else $('s').textContent = ' save failed: ' + await r.text();
};
$('next').onclick = () => { i = (i + 1) % items.length; show(); };
show();
</script>`;
}

function prepareOut(out, resume) {
  const resolved = path.resolve(out);
  if (resolved === REPO || resolved.startsWith(REPO + path.sep)) throw new Error('the output directory must be outside the repository');
  if (fs.existsSync(resolved)) {
    if (fs.readdirSync(resolved).length && !resume) throw new Error('the output directory is not empty; use --resume to continue');
  } else fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  fs.chmodSync(resolved, 0o700);
  return resolved;
}

function createRecorder({ set, out }) {
  const token = crypto.randomBytes(24).toString('hex');
  const ids = new Set(set.items.map(i => i.id));
  const saved = () => new Set(set.items.filter(i => fs.existsSync(path.join(out, i.id + '.wav'))).map(i => i.id));
  const server = http.createServer((req, res) => {
    const parts = req.url.split('/');
    if (parts[1] !== token) { res.writeHead(404).end(); return; }
    if (req.method === 'GET' && parts.length === 2) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(set, token, saved()));
      return;
    }
    if (req.method === 'POST' && parts[2] === 'save' && ids.has(parts[3]) && parts.length === 4) {
      const chunks = []; let size = 0;
      req.on('data', c => { size += c.length; if (size > MAX_BYTES) req.destroy(); else chunks.push(c); });
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (!readWav(body)) { res.writeHead(400).end('not WAV PCM16 mono 24 kHz'); return; }
        fs.writeFileSync(path.join(out, parts[3] + '.wav'), body, { mode: 0o600 });
        res.writeHead(200).end('ok');
      });
      return;
    }
    res.writeHead(404).end();
  });
  return { server, token };
}

function main(argv = process.argv.slice(2)) {
  const opts = { resume: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--resume') opts.resume = true;
    else if (['--set', '--out'].includes(argv[i]) && argv[i + 1]) opts[argv[i].slice(2)] = argv[++i];
    else { console.error('usage: node scripts/speech_accuracy_record.js --set FILE --out DIR [--resume]'); return 2; }
  }
  if (!opts.set || !opts.out) { console.error('usage: node scripts/speech_accuracy_record.js --set FILE --out DIR [--resume]'); return 2; }
  try {
    const set = readSet(opts.set);
    const out = prepareOut(opts.out, opts.resume);
    const { server, token } = createRecorder({ set, out });
    server.listen(0, '127.0.0.1', () => {
      console.log('Open http://127.0.0.1:' + server.address().port + '/' + token + ' in your browser.');
      console.log('Recordings are saved to ' + out + '. Press Ctrl+C when done.');
    });
  } catch (error) { console.error('recorder: ' + error.message); return 2; }
  return 0;
}

if (require.main === module) { const code = main(); if (code) process.exitCode = code; }
module.exports = { encodeWav, createRecorder, prepareOut, MAX_BYTES };
