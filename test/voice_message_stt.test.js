'use strict';
// Wave 2p: recorded voice messages are transcribed through the companion's
// speech routes. The daemon calls a loopback-only, token-guarded route; the
// route decodes with ffmpeg, cuts the audio into chunks the speech services
// accept and transcribes them in order under one route snapshot.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createMessageTranscriber, chunkPcm, ffmpegArgs, sweepStale } = require('../server/voice_message_stt');
const { createVoiceRoutes } = require('../server/voice_routes');
const { createAuth } = require('../server');
const { Router } = require('../server/speech/router');
const { SpeechError } = require('../server/speech/contract');

const RATE = 24000, BPS = RATE * 2;
const ROUTE = '/api/voice/v1/internal/message-transcribe';

function privateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-message-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function tokenFile(t, value = 'a'.repeat(48)) {
  const file = path.join(privateDir(t), 'message.token');
  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
  return file;
}
// PCM: `tone` seconds of a loud square wave, silence where asked.
function pcm(seconds, quiet = []) {
  const samples = Math.round(seconds * RATE);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const s = i / RATE;
    const silent = quiet.some(([a, b]) => s >= a && s < b);
    buf.writeInt16LE(silent ? 0 : (i % 40 < 20 ? 8000 : -8000), i * 2);
  }
  return buf;
}
// A spawn stub: records the call and plays a scripted ffmpeg.
function fakeSpawn({ output = pcm(2), code = 0, hang = false, chunkBytes = 1 << 20 } = {}) {
  const calls = [];
  const spawn = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    const input = args[args.indexOf('-i') + 1].replace(/^file:/, '');
    const stat = fs.statSync(input);
    calls.push({ file, args, opts, child, input, body: fs.readFileSync(input), mode: stat.mode & 0o777, dirMode: fs.statSync(path.dirname(input)).mode & 0o777 });
    child.killed = false;
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null, 'SIGKILL')); return true; };
    if (!hang) setImmediate(() => {
      for (let i = 0; i < output.length && !child.killed; i += chunkBytes) child.stdout.write(output.subarray(i, i + chunkBytes));
      if (!child.killed) { child.stdout.end(); child.stdout.once('end', () => child.emit('close', code, null)); child.stdout.resume(); }
    });
    return child;
  };
  return { spawn, calls };
}
function fakeSpeech(script = () => 'hello', { route = 'local', eligible = true } = {}) {
  const calls = [];
  return { calls, eligible: () => eligible,
    async transcribeMessage(audio, options) { calls.push({ audio, options }); return { text: await script(calls.length - 1, audio, options), route }; } };
}
async function serve(t, handler) {
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}
function post(port, { headers = {}, body = Buffer.from('m4a-bytes'), token, pathname = ROUTE } = {}) {
  return new Promise((resolve, reject) => {
    const h = { 'content-type': 'audio/mp4', 'content-length': body.length, ...headers };
    if (token !== undefined) h.authorization = 'Bearer ' + token;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: h }, res => {
      const parts = []; res.on('data', d => parts.push(d));
      res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(parts).toString()); } catch {} resolve({ status: res.statusCode, json }); });
    });
    req.on('error', reject); req.end(body);
  });
}
async function route(t, opts = {}) {
  const token = opts.token || 'a'.repeat(48);
  const file = opts.tokenFile || tokenFile(t, token);
  const speech = opts.speech || fakeSpeech();
  const ffmpeg = opts.ffmpeg || fakeSpawn();
  const live = opts.live || (() => false);
  const transcriber = createMessageTranscriber({ speech, live, tokenFile: file, ffmpeg: '/usr/bin/ffmpeg', spawn: ffmpeg.spawn, limits: opts.limits });
  const port = await serve(t, (req, res) => transcriber.handle(req, res));
  return { port, token, file, speech, ffmpeg };
}

// ---- P1: isolation and authentication --------------------------------------
test('Wave 2p P1: the route refuses proxy-borne, browser and wrong-host requests and needs the token', async t => {
  const { port, token } = await route(t);
  for (const [name, headers] of [['origin', { origin: 'https://example.test' }], ['sec-fetch-site', { 'sec-fetch-site': 'same-origin' }],
    ['tailscale login', { 'tailscale-user-login': 'someone@example.test' }], ['forwarded', { 'x-forwarded-for': '203.0.113.9' }],
    ['forwarded host', { 'x-forwarded-host': 'machine.example.test' }], ['forwarded proto', { 'x-forwarded-proto': 'https' }],
    ['wrong port', { host: '127.0.0.1:1' }],
    ['host', { host: 'machine.example.test' }]]) {
    const r = await post(port, { headers, token });
    assert.equal(r.status, 403, name); assert.equal(r.json.error, 'voice_internal_refused', name);
  }
  assert.equal((await post(port, {})).status, 401);
  assert.equal((await post(port, { token: 'b'.repeat(48) })).json.error, 'voice_authentication_required');
  assert.equal((await post(port, { headers: { authorization: ['Bearer ' + token, 'Bearer ' + token] } })).status, 401, 'two authorizations');
  const wrongType = await post(port, { token, headers: { 'content-type': 'text/plain' } });
  assert.equal(wrongType.status, 415); assert.equal(wrongType.json.error, 'voice_audio_type_unsupported');
  const ok = await post(port, { token });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.text, 'hello');
});

test('Wave 2p P1: a rotated token works at once; an unsafe or missing token file refuses', async t => {
  const { port, token, file } = await route(t);
  assert.equal((await post(port, { token })).status, 200);
  fs.writeFileSync(file, 'c'.repeat(48), { mode: 0o600 });
  assert.equal((await post(port, { token })).status, 401);
  assert.equal((await post(port, { token: 'c'.repeat(48) })).status, 200);
  fs.chmodSync(file, 0o644);
  assert.equal((await post(port, { token: 'c'.repeat(48) })).status, 401, 'unsafe file');
  fs.rmSync(file);
  assert.equal((await post(port, { token: 'c'.repeat(48) })).status, 401, 'missing file');
});

test('Wave 2p P1: an over-limit body is refused with 413', async t => {
  const { port, token } = await route(t);
  const r = await post(port, { token, headers: { 'content-length': String(16 * 1024 * 1024 + 1) }, body: Buffer.alloc(0) }).catch(() => ({ status: 413, json: { error: 'voice_request_limit' } }));
  assert.equal(r.status, 413);
});

test('Wave 2p P1: the voice routes serve the internal path before public auth, and 404 it without a token file', async t => {
  const auth = createAuth('fixture-web-secret');
  const speech = fakeSpeech();
  const service = { speech, live: new Map(), creating: new Map(), closed: false, status: () => ({}), close: async () => {} };
  const ffmpeg = fakeSpawn();
  const file = tokenFile(t);
  const on = createVoiceRoutes({ auth, chat: {}, service, spawn: ffmpeg.spawn,
    config: { enabled: true, authority: 'voice.example.test', origin: 'https://voice.example.test', messageTokenFile: file, ffmpeg: '/usr/bin/ffmpeg' } });
  const onPort = await serve(t, (req, res) => on.handle(req, res));
  const r = await post(onPort, { token: 'a'.repeat(48) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  service.live.set('call', {});
  assert.equal((await post(onPort, { token: 'a'.repeat(48) })).json.error, 'voice_message_busy', 'a live call wins');
  service.live.clear(); service.creating.set('call', {});
  assert.equal((await post(onPort, { token: 'a'.repeat(48) })).json.error, 'voice_message_busy', 'a call being created wins');
  service.creating.clear();
  const off = createVoiceRoutes({ auth, chat: {}, service, spawn: ffmpeg.spawn,
    config: { enabled: true, authority: 'voice.example.test', origin: 'https://voice.example.test', messageTokenFile: null } });
  const offPort = await serve(t, (req, res) => off.handle(req, res));
  const r404 = await post(offPort, { token: 'a'.repeat(48) });
  assert.equal(r404.status, 404); assert.equal(r404.json.error, 'voice_route_not_found');
});

// ---- P2: decoding ------------------------------------------------------------
test('Wave 2p P2: ffmpeg reads a private temporary copy of the take, without a shell, and the copy is removed', async t => {
  const { port, token, ffmpeg } = await route(t);
  const body = Buffer.from('fake-m4a-payload');
  assert.equal((await post(port, { token, body })).status, 200);
  const call = ffmpeg.calls[0];
  assert.equal(call.file, '/usr/bin/ffmpeg');
  assert.ok(path.isAbsolute(call.input));
  assert.deepEqual(call.args, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
    '-i', 'file:' + call.input, '-f', 's16le', '-ac', '1', '-ar', '24000', 'pipe:1']);
  assert.deepEqual(ffmpegArgs(call.input, 'audio/mp4'), call.args);
  assert.equal((await post(port, { token, body, headers: { 'content-type': 'audio/wav' } })).status, 200);
  assert.deepEqual(ffmpeg.calls[1].args.slice(4, 8), ['-protocol_whitelist', 'file', '-f', 'wav'], 'the demuxer follows the declared type');
  assert.equal(call.opts?.shell, false);
  assert.equal(call.opts?.stdio?.[0], 'ignore');
  assert.deepEqual(call.body, body);
  assert.equal(call.mode, 0o600); assert.equal(call.dirMode, 0o700);
  assert.equal(fs.existsSync(path.dirname(call.input)), false, 'removed after decode');
  for (const [name, f] of [['failure', fakeSpawn({ code: 1 })], ['timeout', fakeSpawn({ hang: true })]]) {
    const r = await route(t, { ffmpeg: f, limits: { decodeMs: 50 } });
    await post(r.port, { token: r.token });
    assert.equal(fs.existsSync(path.dirname(f.calls[0].input)), false, name + ': removed');
  }
});

test('Wave 2p P2: decode failure, no output, timeout and over-long audio', async t => {
  for (const [name, ffmpeg, status, error, limits] of [
    ['exit', fakeSpawn({ code: 1 }), 422, 'voice_message_decode_failed'],
    ['empty', fakeSpawn({ output: Buffer.alloc(0) }), 422, 'voice_message_decode_failed'],
    ['timeout', fakeSpawn({ hang: true }), 422, 'voice_message_decode_failed', { decodeMs: 50 }],
    ['too long', fakeSpawn({ output: Buffer.alloc(600 * BPS + 4800) }), 413, 'voice_message_too_long'],
  ]) {
    const { port, token, speech } = await route(t, { ffmpeg, limits });
    const r = await post(port, { token });
    assert.equal(r.status, status, name); assert.equal(r.json.error, error, name);
    assert.equal(speech.calls.length, 0, name + ': nothing transcribed');
    if (name === 'too long' || name === 'timeout') assert.ok(ffmpeg.calls[0].child.killed, name + ': ffmpeg killed');
  }
});

test('Wave 2p P2: an odd trailing byte is dropped', async t => {
  const ffmpeg = fakeSpawn({ output: Buffer.concat([pcm(1), Buffer.from([7])]) });
  const { port, token, speech } = await route(t, { ffmpeg });
  const r = await post(port, { token });
  assert.equal(r.status, 200);
  assert.equal(speech.calls[0].audio.length, BPS);
  assert.equal(r.json.duration_s, 1);
});

// ---- P3: chunking --------------------------------------------------------------
test('Wave 2p P3: the chunker cuts at the quietest frame in the last 5 s of each window', () => {
  const audio = pcm(70, [[52, 52.02]]);
  const chunks = chunkPcm(audio);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 52 * BPS);
  assert.equal(chunks[0].length + chunks[1].length, audio.length);
  const loud = pcm(130);
  const parts = chunkPcm(loud);
  assert.ok(parts.every(c => c.length <= 55.5 * BPS && (c.length >= 50 * BPS || c === parts.at(-1))));
  // A remainder under 0.5 s after a cut joins the last chunk.
  const merged = chunkPcm(pcm(110.3, [[54.98, 55]]));
  assert.equal(merged.length, 2); assert.ok(merged[1].length <= 55.5 * BPS); assert.equal(merged[0].length, Math.round(54.98 * RATE) * 2);
  assert.equal(Buffer.concat(merged).length, pcm(110.3).length);
  // Ties pick the earliest quiet frame.
  assert.equal(chunkPcm(pcm(70, [[51, 51.02], [53, 53.02]]))[0].length, 51 * BPS);
  assert.equal(Buffer.concat(parts).length, loud.length);
  // A quiet frame before the last 5 s is never used.
  const early = chunkPcm(pcm(70, [[30, 30.02]]));
  assert.ok(early[0].length >= 50 * BPS);
});

test('Wave 2p P3: a final piece under 0.5 s is merged and short audio is one chunk', () => {
  const short = chunkPcm(pcm(20));
  assert.equal(short.length, 1);
  const tail = chunkPcm(pcm(55.3));
  assert.equal(tail.length, 1, 'audio up to 55.5 s is one chunk');
  const two = chunkPcm(pcm(56));
  assert.equal(two.length, 2);
  assert.ok(two[1].length >= 0.5 * BPS);
});

// ---- P4: transcription -----------------------------------------------------------
test('Wave 2p P4: chunks go in order under one group with message limits and are joined', async t => {
  const ffmpeg = fakeSpawn({ output: pcm(70, [[52, 52.02]]) });
  const speech = fakeSpeech(i => [' First part. ', 'Second part.'][i]);
  const { port, token } = await route(t, { ffmpeg, speech });
  const r = await post(port, { token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { text: 'First part. Second part.', duration_s: 70, route: 'local', model: 'speech-route:local' });
  assert.equal(speech.calls.length, 2);
  assert.equal(speech.calls[0].options.group, speech.calls[1].options.group);
  assert.equal(speech.calls[0].options.timeoutMs, 20000);
  assert.ok(speech.calls[0].options.signal, 'a signal bounds each chunk');
  assert.equal(speech.calls[0].audio.length, 52 * BPS);
});

test('Wave 2p P4: an empty chunk adds nothing; all empty gives empty text; a failure fails the message', async t => {
  const empty = () => { throw new SpeechError('empty', 'voice_speech_empty_transcript'); };
  let s = fakeSpeech(i => i === 0 ? empty() : 'tail');
  let r = await post((await route(t, { ffmpeg: fakeSpawn({ output: pcm(70, [[52, 52.02]]) }), speech: s })).port, { token: 'a'.repeat(48) });
  assert.equal(r.status, 200); assert.equal(r.json.text, 'tail');
  s = fakeSpeech(empty);
  r = await post((await route(t, { speech: s })).port, { token: 'a'.repeat(48) });
  assert.equal(r.status, 200); assert.equal(r.json.text, '');
  s = fakeSpeech(i => { if (i === 1) throw new SpeechError('unavailable', 'voice_speech_stt_unavailable'); return 'head'; });
  r = await post((await route(t, { ffmpeg: fakeSpawn({ output: pcm(70, [[52, 52.02]]) }), speech: s })).port, { token: 'a'.repeat(48) });
  assert.equal(r.status, 502); assert.deepEqual(r.json, { error: 'voice_message_stt_failed', reason: 'voice_speech_stt_unavailable' });
});

test('Wave 2p P4: the message deadline applies and a concurrent message is busy', async t => {
  let release;
  const hang = fakeSpeech((i, audio, { signal }) => new Promise((resolve, reject) => {
    release = () => resolve('late');
    signal?.addEventListener('abort', () => reject(new SpeechError('transport', 'voice_speech_cancelled')));
  }));
  const { port, token } = await route(t, { speech: hang, limits: { messageMs: 300 } });
  const first = post(port, { token });
  await new Promise(resolve => setTimeout(resolve, 100));
  const second = await post(port, { token });
  assert.equal(second.status, 503); assert.equal(second.json.error, 'voice_message_busy');
  const r = await first;
  assert.equal(r.status, 504); assert.equal(r.json.error, 'voice_message_deadline');
  release?.();
  assert.equal((await post(port, { token })).status, 504, 'the slot is free again after the deadline');
});

test('Wave 2p P5: a live call before or during a message makes it busy', async t => {
  let isLive = true;
  const ffmpeg = fakeSpawn({ output: pcm(70, [[52, 52.02]]) });
  const speech = fakeSpeech(() => { isLive = true; return 'part'; });
  const { port, token } = await route(t, { ffmpeg, speech, live: () => isLive });
  const before = await post(port, { token });
  assert.equal(before.status, 503); assert.equal(before.json.error, 'voice_message_busy');
  assert.equal(ffmpeg.calls.length, 0, 'not decoded');
  isLive = false;
  const during = await post(port, { token });
  assert.equal(during.status, 503); assert.equal(during.json.error, 'voice_message_busy');
  assert.equal(speech.calls.length, 1, 'stopped at the next chunk');
});

test('Wave 2p P5: no usable STT route is unavailable', async t => {
  const { port, token, ffmpeg } = await route(t, { speech: fakeSpeech(undefined, { eligible: false }) });
  const r = await post(port, { token });
  assert.equal(r.status, 503); assert.equal(r.json.error, 'voice_message_unavailable');
  assert.equal(ffmpeg.calls.length, 0);
});

// ---- P6: router isolation -------------------------------------------------------
function routerFixture({ localFails = false } = {}) {
  const seen = [];
  const adapter = profile => ({ transcribe: async (audio, { timeoutMs }) => {
    seen.push([profile.route, timeoutMs]);
    if (profile.route === 'local' && localFails) { const e = new SpeechError('transport'); e.fallback = true; throw e; }
    return profile.route + '-text'; } });
  const loaded = { policy: { stt: 'local-first', tts: 'cloud-only' }, profiles: [
    { id: 'l', capability: 'stt', route: 'local' }, { id: 'c', capability: 'stt', route: 'cloud' }] };
  const requests = [];
  let ready = true;
  const health = new Map([['l', { ready: () => ready, request: cls => requests.push(cls), view: () => ({}) }]]);
  const router = new Router({ loaded, health, adapter });
  return { router, seen, requests, setReady: v => { ready = v; } };
}

test('Wave 2p P6: message transcription picks the route once per message and never falls back', async () => {
  const f = routerFixture();
  const group = {};
  assert.deepEqual(await f.router.transcribeMessage(pcm(1), { group, timeoutMs: 20000 }), { text: 'local-text', route: 'local' });
  f.setReady(false);
  assert.deepEqual(await f.router.transcribeMessage(pcm(1), { group, timeoutMs: 20000 }), { text: 'local-text', route: 'local' }, 'snapshot kept');
  assert.deepEqual(await f.router.transcribeMessage(pcm(1), { group: {}, timeoutMs: 20000 }), { text: 'cloud-text', route: 'cloud' });
  assert.deepEqual(f.seen, [['local', 20000], ['local', 20000], ['cloud', 20000]]);
  assert.deepEqual(f.requests, [], 'a successful message records no health');
  assert.equal(f.router.verified.size, 0, 'a successful message verifies nothing');
  const failing = routerFixture({ localFails: true });
  await assert.rejects(failing.router.transcribeMessage(pcm(1), { group: {}, timeoutMs: 20000 }));
  assert.deepEqual(failing.seen, [['local', 20000]], 'no cloud fallback inside a message');
});

test('Wave 2p P6: message calls leave Health, verified and quota untouched; live keeps 15/3/12 s', async () => {
  const f = routerFixture({ localFails: true });
  for (let i = 0; i < 3; i++) await assert.rejects(f.router.transcribeMessage(pcm(1), { group: {}, timeoutMs: 20000 }));
  assert.deepEqual(f.requests, [], 'no health record');
  assert.equal(f.router.verified.size, 0);
  const quota = routerFixture();
  quota.router.routes.stt.cloudAdapter.transcribe = async () => { throw new SpeechError('quota', 'voice_cloud_quota_exhausted'); };
  quota.setReady(false);
  await assert.rejects(quota.router.transcribeMessage(pcm(1), { group: {}, timeoutMs: 20000 }));
  assert.equal(quota.router.blocked.size, 0, 'no quota block');
  const none = routerFixture(); none.setReady(false); none.router.routes.stt.policy = 'local-only';
  await assert.rejects(none.router.transcribeMessage(pcm(1), { group: {}, timeoutMs: 20000 }), e => e.code === 'voice_speech_stt_unavailable');
  const live = routerFixture({ localFails: true });
  await live.router.transcribe(pcm(1), { group: {} });
  assert.deepEqual(live.seen, [['local', 3000], ['cloud', 12000]]);
  assert.equal(live.requests.length, 1, 'live still records');
});

test('Wave 2p: a client disconnect aborts the in-flight chunk and frees the slot', async t => {
  let aborted = false;
  const speech = fakeSpeech((i, audio, { signal }) => i > 0 ? 'next' : new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new SpeechError('transport', 'voice_speech_cancelled')); });
  }));
  const { port, token } = await route(t, { speech });
  await new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: ROUTE, method: 'POST',
      headers: { 'content-type': 'audio/mp4', 'content-length': 3, authorization: 'Bearer ' + token } });
    req.on('error', () => {}); req.end('abc');
    setTimeout(() => { req.destroy(); resolve(); }, 100);
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(aborted, 'chunk aborted');
  const again = await post(port, { token });
  assert.equal(again.status, 200, 'the slot was freed'); assert.equal(again.json.text, 'next');
});

test('Wave 2p: stale temporary copies left by a crash are removed at startup; fresh ones stay', async t => {
  const dir = privateDir(t);
  const stale = path.join(dir, 'pentacle-voice-message-old'); fs.mkdirSync(stale); fs.writeFileSync(path.join(stale, 'take'), 'x');
  const fresh = path.join(dir, 'pentacle-voice-message-new'); fs.mkdirSync(fresh);
  const other = path.join(dir, 'unrelated-old'); fs.mkdirSync(other);
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(stale, old, old); fs.utimesSync(other, old, old);
  sweepStale(dir);
  assert.equal(fs.existsSync(stale), false); assert.equal(fs.existsSync(fresh), true); assert.equal(fs.existsSync(other), true);
});

test('Wave 2p: a relative ffmpeg setting disables only the message route', async t => {
  const auth = createAuth('fixture-web-secret');
  const service = { speech: fakeSpeech(), live: new Map(), creating: new Map(), closed: false, status: () => ({}), close: async () => {} };
  const logs = [];
  const routes = createVoiceRoutes({ auth, chat: {}, service, log: line => logs.push(line),
    config: { enabled: true, authority: 'voice.example.test', origin: 'https://voice.example.test', messageTokenFile: tokenFile(t), ffmpeg: 'bin/ffmpeg' } });
  assert.equal(routes.companion, service, 'the companion stays enabled');
  const port = await serve(t, (req, res) => routes.handle(req, res));
  const r = await post(port, { token: 'a'.repeat(48) });
  assert.equal(r.status, 404); assert.deepEqual(logs, ['[voice] message route disabled: voice_ffmpeg_invalid']);
});
