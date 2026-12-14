'use strict';
// Wave 2p: recorded voice messages through the companion's speech routes.
//
// The daemon's `transcribe_blob` verb posts the uploaded take here first and
// falls back to the managed Whisper backend on any failure. This route is
// loopback-only and token-guarded; it never reaches the browser. Live
// companion calls always come first: a message is refused while a call is live
// or being created, and stops at the next chunk if one starts. Message calls
// never touch the router's shared health, verified set or quota block.
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { privateFile } = require('./voice_config');

const PATH = '/api/voice/v1/internal/message-transcribe';
const RATE = 24000;
const BPS = RATE * 2;
const FRAME = (RATE / 50) * 2;                 // 20 ms
const WINDOW = 55 * BPS, SEARCH = 5 * BPS, SINGLE = 55.5 * BPS;
const MAX_BODY = 16 * 1024 * 1024;
const MAX_PCM = 600 * BPS;                     // 10 minutes
const TYPES = new Set(['audio/mp4', 'audio/wav']);
const REFUSED = ['origin', 'sec-fetch-site', 'tailscale-user-login', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'];
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LIMITS = { bodyMs: 30000, decodeMs: 20000, messageMs: 45000, chunkMs: 20000 };
// MP4 takes often keep their index after the audio, which ffmpeg cannot read
// from a pipe, so the take is written to a private temporary file first.
// The demuxer is pinned by the declared type and only the file protocol is
// allowed, so a crafted take (a playlist, say) cannot make ffmpeg read anything
// but the copy itself.
const ffmpegArgs = (input, type) => ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file',
  '-f', type === 'audio/wav' ? 'wav' : 'mov', '-i', 'file:' + input,
  '-f', 's16le', '-ac', '1', '-ar', String(RATE), 'pipe:1'];

class MessageError extends Error {
  constructor(status, code, reason) { super(code); this.status = status; this.code = code; this.reason = reason; }
}
const fail = (status, code, reason) => { throw new MessageError(status, code, reason); };

function values(req, name) {
  const result = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) result.push(req.rawHeaders[i + 1]);
  return result;
}
function loopbackHost(req) {
  const hosts = values(req, 'host');
  if (hosts.length !== 1) return false;
  const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i.exec(hosts[0]);
  return !!m && LOOPBACK.has(m[1].toLowerCase()) && Number(m[2]) === req.socket?.localPort;
}
function sameSecret(a, b) {
  const digest = value => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

// Cuts PCM16 mono 24 kHz into chunks the speech services accept. Audio of at
// most 55.5 s is one chunk; longer audio is cut in 55 s windows at the start of
// the quietest 20 ms frame in each window's last 5 s (earliest wins ties).
function chunkPcm(pcm) {
  const chunks = [];
  let start = 0;
  while (pcm.length - start > SINGLE) {
    let best = start + WINDOW, level = Infinity;
    for (let f = start + WINDOW - SEARCH; f + FRAME <= start + WINDOW; f += FRAME) {
      let sum = 0;
      for (let i = f; i < f + FRAME; i += 2) sum += Math.abs(pcm.readInt16LE(i));
      if (sum < level) { level = sum; best = f; }
    }
    chunks.push(pcm.subarray(start, best));
    start = best;
  }
  if (pcm.length > start) chunks.push(pcm.subarray(start));
  return chunks;
}

function readBody(req, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0; let done = false;
    const finish = (error, value) => {
      if (done) return; done = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort);
      req.removeListener('data', onData); req.removeListener('end', onEnd); req.removeListener('error', onError);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => { req.destroy(); finish(new MessageError(408, 'voice_request_timeout')); }, timeoutMs);
    const onAbort = () => finish(signal.reason);
    const onData = part => { size += part.length; if (size > MAX_BODY) { req.destroy(); finish(new MessageError(413, 'voice_request_limit')); } else parts.push(part); };
    const onEnd = () => finish(null, Buffer.concat(parts));
    const onError = () => finish(new MessageError(400, 'voice_request_failed'));
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('data', onData); req.once('end', onEnd); req.once('error', onError);
  });
}

async function decode(body, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  try {
    fs.chmodSync(dir, 0o700);
    const input = path.join(dir, 'take');
    fs.writeFileSync(input, body, { mode: 0o600, flag: 'wx' });
    return await decodeFile(input, options);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function decodeFile(input, { spawn, ffmpeg, type, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0; let done = false;
    let child;
    const kill = () => { try { child?.kill('SIGKILL'); } catch { /* already gone */ } };
    const finish = (error, value) => {
      if (done) return; done = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value);
    };
    const decodeFailed = () => new MessageError(422, 'voice_message_decode_failed');
    const timer = setTimeout(() => { kill(); finish(decodeFailed()); }, timeoutMs);
    const onAbort = () => { kill(); finish(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      child = spawn(ffmpeg, ffmpegArgs(input, type), { stdio: ['ignore', 'pipe', 'ignore'], shell: false, windowsHide: true });
    } catch { finish(decodeFailed()); return; }
    child.on('error', () => finish(decodeFailed()));
    child.stdout.on('data', part => {
      if (done) return;
      size += part.length;
      if (size > MAX_PCM + 1) { kill(); finish(new MessageError(413, 'voice_message_too_long')); return; }
      parts.push(part);
    });
    child.on('close', code => {
      if (code !== 0) { finish(decodeFailed()); return; }
      let pcm = Buffer.concat(parts);
      if (pcm.length % 2) pcm = pcm.subarray(0, pcm.length - 1);
      if (!pcm.length) { finish(decodeFailed()); return; }
      finish(null, pcm);
    });
  });
}

// A crash mid-decode can leave a temporary copy behind; remove stale ones.
const PREFIX = 'pentacle-voice-message-';
const STALE_MS = 10 * 60 * 1000;
function sweepStale(dir = os.tmpdir(), now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    const full = path.join(dir, name);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isDirectory() && (!process.getuid || stat.uid === process.getuid()) && now - stat.mtimeMs > STALE_MS) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch { /* gone or not ours */ }
  }
}

function createMessageTranscriber({ speech, live = () => false, tokenFile, ffmpeg = 'ffmpeg', spawn = childProcess.spawn, limits = {} }) {
  const L = { ...LIMITS, ...limits };
  sweepStale();
  let busy = false;
  const json = (res, status, value) => {
    if (res.destroyed || res.headersSent) return;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff' }).end(JSON.stringify(value));
  };
  async function run(req, stop, type) {
    const body = await readBody(req, { timeoutMs: L.bodyMs, signal: stop.signal });
    const pcm = await decode(body, { spawn, ffmpeg, type, timeoutMs: L.decodeMs, signal: stop.signal });
    const group = {};
    const texts = [];
    let route = null;
    for (const chunk of chunkPcm(pcm)) {
      if (stop.signal.aborted) throw stop.signal.reason;
      if (live()) fail(503, 'voice_message_busy');
      let result;
      try {
        result = await speech.transcribeMessage(chunk, { group, signal: stop.signal, timeoutMs: L.chunkMs });
      } catch (error) {
        if (stop.signal.aborted) throw stop.signal.reason;
        route = error?.route || route;
        if (error?.code === 'voice_speech_empty_transcript') continue;
        fail(502, 'voice_message_stt_failed', typeof error?.code === 'string' ? error.code : 'voice_speech_failed');
      }
      route = result.route;
      const text = String(result.text || '').trim();
      if (text) texts.push(text);
    }
    return { text: texts.join(' '), duration_s: Math.round((pcm.length / BPS) * 100) / 100, route,
      model: route ? 'speech-route:' + route : 'speech-route' };
  }
  return {
    async handle(req, res) {
      const stop = new AbortController();
      const disconnected = () => { if (!res.writableEnded) stop.abort(new MessageError(499, 'voice_client_closed')); };
      res.once('close', disconnected);
      let deadline = null;
      let claimed = false;
      try {
        if (req.method !== 'POST') fail(405, 'voice_method_not_allowed');
        if (REFUSED.some(name => values(req, name).length) || !loopbackHost(req)) fail(403, 'voice_internal_refused');
        const auth = values(req, 'authorization');
        let expected = null;
        try { expected = privateFile(tokenFile); } catch { expected = null; }
        if (!expected || auth.length !== 1 || !auth[0].startsWith('Bearer ') || !sameSecret(auth[0].slice(7), expected)) {
          fail(401, 'voice_authentication_required');
        }
        const type = (values(req, 'content-type')[0] || '').split(';')[0].trim().toLowerCase();
        if (values(req, 'content-type').length !== 1 || !TYPES.has(type)) fail(415, 'voice_audio_type_unsupported');
        if (Number(values(req, 'content-length')[0] || 0) > MAX_BODY) fail(413, 'voice_request_limit');
        if (live() || busy) fail(503, 'voice_message_busy');
        if (!speech.eligible('stt')) fail(503, 'voice_message_unavailable');
        busy = true; claimed = true;
        deadline = setTimeout(() => stop.abort(new MessageError(504, 'voice_message_deadline')), L.messageMs);
        json(res, 200, await run(req, stop, type));
      } catch (error) {
        const e = error instanceof MessageError ? error : new MessageError(500, 'voice_internal_error');
        if (e.status === 499) return;
        json(res, e.status, e.reason ? { error: e.code, reason: e.reason } : { error: e.code });
      } finally {
        clearTimeout(deadline);
        if (claimed) busy = false;
        res.removeListener('close', disconnected);
        if (!res.writableEnded && !req.complete) req.resume();
      }
    },
  };
}

module.exports = { createMessageTranscriber, chunkPcm, ffmpegArgs, sweepStale, PATH };
