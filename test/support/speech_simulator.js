'use strict';
// Standalone simulator of the user's Mac speech service contract
// (_artifacts/mac_service_contract.md): a real HTTPS server with the test CA,
// per-capability readiness and credentials, multipart transcription, streamed
// raw PCM synthesis with seeded random chunk boundaries, canonical errors, an
// exact Host check and Origin refusal. Faults are switched per capability:
//
//   sim.fault.stt = { kind, ...options }   // next requests on that capability
//   sim.health.stt = { kind }              // readiness behaviour
//
// Request faults: status (status + code), first_byte (delayMs), stall
// (afterBytes, delayMs), hang_upload, abort (afterBytes), short_eof
// (bytes), odd_byte, redirect, cors (wildcard CORS), origin_accepted (Origin
// accepted without CORS headers), multipart.
// Health faults: loading, revision, malformed, oversize, missing_field,
// unauthorized, missing_route, status (status + code).
// Lifecycle: await sim.sleep() refuses connections; await sim.wake() recovers.
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { tlsFor, NAMES } = require('./fake_cloud');

// Small deterministic generator for chunk boundaries.
function seeded(seed) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}

function record(capability, sim) {
  const base = { protocol: 'pentacle-speech/1', capability, ready: true, model: sim.models[capability], revision: sim.revision,
    max_concurrent_requests: 1 };
  return capability === 'stt'
    ? { ...base, input_formats: ['wav-pcm16-mono-24000'], max_audio_seconds: 60, last_warmup_ms: 300 }
    : { ...base, voices: [sim.voice], output_formats: ['pcm16le-mono-24000'], streaming_output: true,
      last_warmup_first_byte_ms: 180, last_warmup_real_time_factor: 0.25 };
}

// Field values of a multipart/form-data body (enough for this contract).
function multipart(body, type) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/.exec(type || '');
  if (!match) return null;
  const boundary = Buffer.from('--' + (match[1] || match[2]));
  const fields = {};
  let at = body.indexOf(boundary);
  while (at >= 0) {
    const start = at + boundary.length;
    if (body.subarray(start, start + 2).toString() === '--') break;
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd < 0) return null;
    const headers = body.subarray(start, headerEnd).toString('latin1');
    const next = body.indexOf(boundary, headerEnd);
    if (next < 0) return null;
    const value = body.subarray(headerEnd + 4, next - 2);
    const name = /name="([^"]+)"/.exec(headers)?.[1];
    if (name) fields[name] = /filename=/.test(headers) ? value : value.toString('utf8');
    at = next;
  }
  return fields;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function speechSimulator(t, { name = 'mac.test', seed = 7, tokens = { stt: 'mac-stt-token-' + 's'.repeat(24), tts: 'mac-tts-token-' + 't'.repeat(24) },
  models = { stt: 'local-stt', tts: 'local-tts' }, revision = 'rev-1', voice = 'default',
  transcript = () => 'simulated transcript', speech = (input, index) => Buffer.alloc(9600, 50 + (index % 50)) } = {}) {
  const tls = tlsFor(t);
  const random = seeded(seed);
  const sim = { tokens, models, revision, voice, transcript, speech, requests: [], health: {}, fault: {},
    tts: [], active: 0, aborted: 0, port: null, host: null };
  const sockets = new Set();
  const error = (res, status, code) => { res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message: 'simulated' } })); };
  const handler = async (req, res) => {
    const url = new URL(req.url, 'https://' + sim.host);
    const capability = url.pathname === '/health/ready/stt' || url.pathname === '/v1/audio/transcriptions' ? 'stt'
      : url.pathname === '/health/ready/tts' || url.pathname === '/v1/audio/speech' ? 'tts' : null;
    const entry = { method: req.method, path: url.pathname, capability, host: req.headers.host, auth: req.headers.authorization || null };
    sim.requests.push(entry);
    const fault = capability && !url.pathname.startsWith('/health') ? sim.fault[capability] : null;
    if (fault?.kind === 'hang_upload') { req.on('close', () => sim.aborted++); return; }
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    // Exact Host (the approved name and port) and no browser Origin.
    if (req.headers.host !== sim.host) return error(res, 421, 'invalid_request_error');
    if (req.headers.origin !== undefined && !['cors', 'origin_accepted'].includes(fault?.kind)) return error(res, 403, 'permission_denied');
    if (!capability) return error(res, 404, 'not_found');
    if (req.headers.authorization !== 'Bearer ' + sim.tokens[capability]) return error(res, 401, 'authentication_error');
    if (url.pathname.startsWith('/health/')) {
      if (req.method !== 'GET') return error(res, 405, 'invalid_request_error');
      const h = sim.health[capability] || {};
      if (h.kind === 'missing_route') return error(res, 404, 'not_found');
      if (h.kind === 'unauthorized') return error(res, 401, 'authentication_error');
      if (h.kind === 'status') return error(res, h.status, h.code);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (h.kind === 'loading') return res.end(JSON.stringify({ protocol: 'pentacle-speech/1', capability, ready: false, reason: 'model_loading' }));
      if (h.kind === 'malformed') return res.end('{"protocol":"pentacle-speech/1",');
      const value = record(capability, sim);
      if (h.kind === 'revision') value.revision = 'rev-changed';
      if (h.kind === 'missing_field') delete value.max_concurrent_requests;
      if (h.kind === 'oversize') value.padding = 'x'.repeat(17 * 1024);
      return res.end(JSON.stringify(value));
    }
    if (req.method !== 'POST') return error(res, 405, 'invalid_request_error');
    if (fault?.kind === 'status') return error(res, fault.status, fault.code);
    if (fault?.kind === 'redirect') { res.writeHead(307, { location: 'https://example.test/elsewhere' }); return res.end(); }
    if (fault?.kind === 'first_byte') await sleep(fault.delayMs);
    if (res.destroyed) return;
    sim.active++;
    try {
      if (capability === 'stt') {
        const fields = multipart(body, req.headers['content-type']);
        if (fault?.kind === 'multipart' || !fields || fields.model !== sim.models.stt || fields.response_format !== 'json'
            || !Buffer.isBuffer(fields.file)) return error(res, 400, 'invalid_request_error');
        const wav = fields.file;
        if (wav.subarray(0, 4).toString() !== 'RIFF' || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 24000
            || wav.readUInt16LE(34) !== 16) return error(res, 415, 'unsupported_format');
        const pcm = wav.subarray(44);
        const text = await sim.transcript(pcm, entry);
        res.writeHead(200, { 'content-type': 'application/json', ...(fault?.kind === 'cors' ? { 'access-control-allow-origin': '*' } : {}) });
        return res.end(JSON.stringify({ text }));
      }
      let input;
      try { input = JSON.parse(body); } catch { return error(res, 400, 'invalid_request_error'); }
      if (!input || input.model !== sim.models.tts || input.voice !== sim.voice || input.response_format !== 'pcm'
          || typeof input.input !== 'string' || !input.input || input.input.length > 1600) return error(res, 400, 'invalid_request_error');
      const index = sim.tts.length; sim.tts.push(input.input); entry.input = input.input;
      let audio = sim.speech(input.input, index);
      if (fault?.kind === 'odd_byte') audio = Buffer.concat([audio, Buffer.from([1])]);
      if (fault?.kind === 'short_eof') audio = audio.subarray(0, fault.bytes);
      res.writeHead(200, { 'content-type': 'audio/pcm', ...(fault?.kind === 'cors' ? { 'access-control-allow-origin': '*' } : {}) });
      let sent = 0;
      while (sent < audio.length) {
        if (res.destroyed) { sim.aborted++; return; }
        const size = Math.max(1, Math.floor(random() * 2400));
        const piece = audio.subarray(sent, sent + size);
        res.write(piece); sent += piece.length;
        if (fault?.kind === 'abort' && sent >= fault.afterBytes) { res.destroy(); return; }
        if (fault?.kind === 'stall' && sent >= fault.afterBytes) { await sleep(fault.delayMs); fault.kind = 'stalled'; }
        await sleep(1);
      }
      res.end();
    } finally { sim.active--; }
  };
  let server = null;
  const listen = port => new Promise((resolve, reject) => {
    server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => { handler(req, res).catch(() => res.destroy()); });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
  const close = () => new Promise(r => { if (!server) return r(); for (const s of sockets) s.destroy(); server.close(() => r()); server = null; });
  // Each capability's token in its own private file, as the operator would.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-sim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  sim.tokenFile = {};
  for (const c of ['stt', 'tts']) {
    sim.tokenFile[c] = path.join(dir, c + '.token');
    fs.writeFileSync(sim.tokenFile[c], sim.tokens[c], { mode: 0o600 });
  }
  sim.port = await listen(0);
  sim.host = name + ':' + sim.port;
  sim.origin = 'https://' + sim.host;
  sim.sleep = close;                    // Mac asleep: connections refused
  sim.wake = () => listen(sim.port);    // recovery on the same address
  t.after(close);
  // A local profile object for this service, as the loader would produce.
  sim.profile = (capability, change = {}) => ({ id: 'mac-' + capability, capability, route: 'local', protocol: 'openai-http',
    origin: sim.origin, host: name, base: sim.origin + '/v1', model: sim.models[capability],
    voice: capability === 'tts' ? sim.voice : null, dialect: 'contract', credentialFile: sim.tokenFile[capability],
    credentialIdentity: 'sim:' + capability, enrolled: ['127.0.0.1'], ca: null, expectedRevision: sim.revision,
    receiptFile: null, ...change });
  sim.reset = () => { sim.fault = {}; sim.health = {}; };
  return sim;
}

module.exports = { speechSimulator, multipart, seeded, NAMES, requestId: () => crypto.randomUUID() };
