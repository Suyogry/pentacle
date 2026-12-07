'use strict';
// Wave 2b (packet section 6): the Realtime WebSocket speech adapter against the
// simulated Mac service's Realtime endpoint, through the production
// transport, plus router and Speaker integration.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fakeCloud } = require('./support/fake_cloud');
const { speechSimulator } = require('./support/speech_simulator');
const { RealtimeSpeech, HELD } = require('../server/speech/realtime');
const { Transport } = require('../server/speech/transport');
const { Router } = require('../server/speech/router');
const { Health } = require('../server/speech/readiness');
const { Speaker } = require('../server/speech/speaker');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function failure(promise) { try { await promise; } catch (e) { return e; } assert.fail('expected failure'); }
async function until(predicate, message, ms = 3000) {
  const stop = Date.now() + ms;
  while (!predicate()) { if (Date.now() > stop) assert.fail('timed out: ' + message); await sleep(5); }
}
const AUDIO = Buffer.alloc(4800 * 30, 3); // 3 s: two append messages
const TEXT = 'Your build finished without errors.';
const SPEECH = (input, index) => Buffer.alloc(24000, 50 + (index % 50)); // 0.5 s per segment

// Consumes a synthesis, recording frames received before any failure.
async function drain(iterable) {
  const frames = [];
  try { for await (const pcm of iterable) frames.push(pcm); }
  catch (error) { return { frames, bytes: Buffer.concat(frames).length, error }; }
  return { frames, bytes: Buffer.concat(frames).length, error: null };
}

async function rig(t, { verbatim = true, simOptions = {} } = {}) {
  const cloud = await fakeCloud(t, async (req, res) => { res.writeHead(404); res.end(); });
  const sim = await speechSimulator(t, { transcript: () => 'local transcript', speech: SPEECH, ...simOptions });
  const ws = c => sim.profile(c, { protocol: 'openai-realtime-ws' });
  const loaded = { profiles: [ws('stt'), ws('tts')], reasoning: { keyFile: null, key: null }, openai: 'https://api.openai.com' };
  const adapter = (capability, change = {}, v = () => verbatim) => {
    const profile = { ...ws(capability), ...change };
    return new RealtimeSpeech({ profile, loaded: { ...loaded, profiles: [profile] }, transport: cloud.transport, verbatim: v });
  };
  const sockets = c => sim.requests.filter(r => r.method === 'UPGRADE' && r.capability === c);
  return { sim, cloud, loaded, adapter, sockets, transport: cloud.transport };
}

// ---- 1. transport ----------------------------------------------------------
test('upgrade: credentials only to the approved peer, no Origin, non-101 classified, redirect refused', async t => {
  const r = await rig(t);
  const tts = r.adapter('tts');
  // A cloud-route profile on a private address is refused before any connection.
  const strict = new Transport({ resolver: async () => ['127.0.0.1'], ca: null });
  const cloudProfile = { ...r.sim.profile('tts', { protocol: 'openai-realtime-ws' }), route: 'cloud', dialect: 'openai' };
  const before = r.sim.requests.length;
  const refused = new RealtimeSpeech({ profile: cloudProfile, loaded: { ...r.loaded, profiles: [cloudProfile] }, transport: strict });
  assert.equal((await drain(refused.synthesize(TEXT))).error.code, 'voice_speech_peer_refused');
  assert.equal(r.sim.requests.length, before, 'nothing reached the private peer');
  // Another origin's URL is refused by the transport itself.
  await assert.rejects(r.transport.socket(r.sim.profile('tts'), 'wss://example.test:1/v1/realtime'), { code: 'voice_speech_origin_refused' });
  await assert.rejects(r.transport.socket(r.sim.profile('tts'), r.sim.origin.replace('https', 'ws') + '/v1/realtime'), { code: 'voice_speech_origin_refused' });
  const cases = [
    [{ kind: 'upgrade_status', status: 503, code: 'model_loading' }, 'unavailable'],
    [{ kind: 'upgrade_status', status: 429, code: 'overloaded' }, 'busy'],
    [{ kind: 'upgrade_status', status: 403, code: 'permission_denied' }, 'auth'],
    [{ kind: 'upgrade_status', status: 418, code: 'teapot' }, 'protocol'],
  ];
  for (const [fault, kind] of cases) {
    r.sim.wsFault.tts = fault;
    assert.equal((await drain(tts.synthesize(TEXT))).error.kind, kind, JSON.stringify(fault));
  }
  r.sim.wsFault.tts = { kind: 'redirect' };
  assert.equal((await drain(tts.synthesize(TEXT))).error.code, 'voice_speech_redirect_refused');
  r.sim.reset();
  const wrong = r.adapter('tts', { credentialFile: r.sim.tokenFile.stt });
  assert.equal((await drain(wrong.synthesize(TEXT))).error.kind, 'auth');
  const ok = await drain(tts.synthesize(TEXT));
  assert.equal(ok.error, null);
  const upgrades = r.sockets('tts');
  assert.ok(upgrades.every(u => u.host === r.sim.host));
  assert.ok(upgrades.at(-1).auth === 'Bearer ' + r.sim.tokens.tts);
  assert.equal(upgrades.at(-1).search, '?model=local-tts');
});

test('ambient proxies are never used for Realtime sockets, even with NODE_USE_ENV_PROXY', async t => {
  const tunnels = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => { tunnels.push(req.url); socket.destroy(); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => proxy.close(r)));
  const r = await rig(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-ws-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'ca.pem'), r.transport.ca);
  const profile = r.sim.profile('tts', { protocol: 'openai-realtime-ws' });
  const script = `
    const { Transport } = require(${JSON.stringify(path.join(__dirname, '../server/speech/transport'))});
    const fs = require('node:fs');
    const t = new Transport({ resolver: async () => ['127.0.0.1'], ca: fs.readFileSync(process.argv[1], 'utf8') });
    const profile = ${JSON.stringify(profile)};
    t.socket(profile, ${JSON.stringify(r.sim.origin.replace('https', 'wss') + '/v1/realtime?model=local-tts')},
      { headers: { Authorization: 'Bearer ${r.sim.tokens.tts}' } })
      .then(ws => { console.log('open'); ws.terminate(); }, e => { console.log('error', e.code || e.message); process.exit(3); });`;
  const proxyURL = 'http://127.0.0.1:' + proxy.address().port;
  const result = await new Promise(resolve => {
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', script, path.join(dir, 'ca.pem')], {
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxyURL, https_proxy: proxyURL, ALL_PROXY: proxyURL, NO_PROXY: '' } });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.on('close', code => resolve({ code, out }));
  });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /open/);
  assert.deepEqual(tunnels, []);
});

// ---- 2/3. verbatim and held output -----------------------------------------
test('TTS: verbatim local plays progressively; held mode plays only a matching transcript', async t => {
  const r = await rig(t);
  const expected = SPEECH(TEXT, 0);
  const good = await drain(r.adapter('tts').synthesize(TEXT));
  assert.equal(good.error, null);
  assert.ok(good.frames.length > 1, 'progressive frames');
  assert.equal(Buffer.concat(good.frames)[0], expected[0]);
  assert.equal(good.bytes, expected.length);
  const events = r.sockets('tts').at(-1).events.map(e => e.type);
  assert.deepEqual(events, ['session.update', 'conversation.item.create', 'response.create']);
  const update = r.sockets('tts').at(-1).events[0].session;
  assert.deepEqual(update.tools, []); assert.equal(update.tool_choice, 'none');
  // Verbatim mode: a mismatch is detected after audio already played (terminal).
  r.sim.wsFault.tts = { kind: 'paraphrase' };
  const late = await drain(r.adapter('tts').synthesize(TEXT));
  assert.equal(late.error.code, 'voice_speech_transcript_mismatch');
  assert.equal(late.error.fallback, false);
  assert.ok(late.bytes > 0);
  // Held mode (verbatim not established): zero frames for a paraphrase or no transcript.
  for (const kind of ['paraphrase', 'no_transcript']) {
    r.sim.wsFault.tts = { kind };
    const held = await drain(r.adapter('tts', {}, () => false).synthesize(TEXT));
    assert.equal(held.error.code, 'voice_speech_transcript_mismatch', kind);
    assert.equal(held.bytes, 0, kind + ': no frame');
  }
  // A cloud-route profile is always held, whatever verbatim() says.
  r.sim.reset();
  const cloudTts = r.adapter('tts', { route: 'cloud', dialect: 'openai' }, () => true);
  const held = await drain(cloudTts.synthesize(TEXT));
  assert.equal(held.error, null); assert.equal(held.bytes, expected.length);
  assert.equal(HELD.bytes, 0, 'held budget released');
});

test('TTS: held audio counts toward the shared 16MiB raw-audio budget', async t => {
  const r = await rig(t);
  const saved = HELD.limit; HELD.limit = 10000; t.after(() => { HELD.limit = saved; });
  const a = r.adapter('tts', {}, () => false);
  const result = await drain(a.synthesize(TEXT));
  assert.equal(result.error.code, 'voice_speech_buffer_limit');
  assert.equal(result.bytes, 0);
  assert.equal(HELD.bytes, 0);
});

// ---- 4. protocol failures ----------------------------------------------------
test('function calls, text output, oversize messages, floods and bad audio fail closed', async t => {
  const r = await rig(t);
  const cases = [
    [{ kind: 'function_call' }, 'voice_speech_unexpected_output'],
    [{ kind: 'text_output' }, 'voice_speech_unexpected_output'],
    [{ kind: 'oversize' }, 'voice_speech_message_limit'],
    [{ kind: 'flood', count: 65 }, 'voice_speech_event_flood'],
    [{ kind: 'flood', count: 10, size: 8000 }, 'voice_speech_event_flood'],
  ];
  for (const [fault, code] of cases) {
    r.sim.wsFault.tts = fault;
    const result = await drain(r.adapter('tts', {}, () => false).synthesize(TEXT));
    assert.equal(result.error?.code, code, JSON.stringify(fault));
    assert.equal(result.error.kind, 'protocol');
    assert.equal(result.bytes, 0);
    await until(() => r.sockets('tts').at(-1).closed, 'socket closed ' + fault.kind);
  }
  // 64 unknown events are tolerated.
  r.sim.wsFault.tts = { kind: 'flood', count: 64 };
  assert.equal((await drain(r.adapter('tts').synthesize(TEXT))).error, null);
});

test('event and failed-response codes: refusal and input are terminal, never a provider hop', async t => {
  const r = await rig(t);
  const cases = [
    [{ kind: 'error_event', code: 'policy_refusal' }, 'policy_refusal'],
    [{ kind: 'error_event', code: 'insufficient_quota' }, 'quota'],
    [{ kind: 'error_event', code: 'tools_not_supported' }, 'protocol'],
    [{ kind: 'done_status', status: 'failed', code: 'audio_too_large' }, 'input'],
    [{ kind: 'done_status', status: 'failed', code: 'service_unavailable' }, 'unavailable'],
    [{ kind: 'done_status', status: 'failed', code: undefined }, 'protocol'],
    [{ kind: 'done_status', status: 'incomplete' }, 'transport'],
    [{ kind: 'close_mid' }, 'transport'],
  ];
  for (const [fault, kind] of cases) {
    r.sim.wsFault.tts = fault;
    assert.equal((await drain(r.adapter('tts', {}, () => false).synthesize(TEXT))).error?.kind, kind, JSON.stringify(fault));
  }
});

// ---- 5. cancellation ---------------------------------------------------------
test('cancel: response.cancel sent, socket released within 2s, late events discarded', async t => {
  const r = await rig(t);
  r.sim.wsFault.tts = { kind: 'late_after_cancel' };
  const controller = new AbortController();
  const frames = [];
  const error = await failure((async () => {
    for await (const pcm of r.adapter('tts').synthesize(TEXT, { signal: controller.signal })) {
      frames.push(pcm); controller.abort(new Error('stop'));
    }
  })());
  assert.equal(error.code, 'voice_speech_cancelled');
  assert.equal(frames.length, 1);
  await until(() => r.sockets('tts').at(-1).closed, 'released', 2000);
  assert.ok(r.sockets('tts').at(-1).events.some(e => e.type === 'response.cancel'));
  // Deadline: a stalled response is a transport failure, also released.
  r.sim.wsFault.tts = { kind: 'stall', delayMs: 800 };
  const stalled = await drain(r.adapter('tts').synthesize(TEXT, { stallMs: 100 }));
  assert.equal(stalled.error.code, 'voice_speech_transport');
  await until(() => r.sockets('tts').at(-1).closed, 'released after stall', 2000);
});

// ---- 6. STT -----------------------------------------------------------------
test('STT: one committed utterance, only its completion is final', async t => {
  const r = await rig(t);
  const stt = r.adapter('stt');
  assert.equal(await stt.transcribe(AUDIO), 'local transcript');
  const entry = r.sockets('stt').at(-1);
  assert.equal(entry.search, '?intent=transcription');
  const types = entry.events.map(e => e.type);
  assert.equal(types[0], 'session.update');
  assert.equal(entry.events[0].session.audio.input.turn_detection, null);
  assert.equal(types.filter(x => x === 'input_audio_buffer.append').length, 2);
  assert.equal(types.at(-1), 'input_audio_buffer.commit');
  assert.ok(Buffer.concat(entry.events.filter(e => e.type === 'input_audio_buffer.append').map(e => Buffer.from(e.audio, 'base64'))).equals(AUDIO));
  await until(() => entry.closed, 'stt socket closed');
  r.sim.wsFault.stt = { kind: 'wrong_item' };
  assert.equal((await failure(stt.transcribe(AUDIO))).code, 'voice_speech_item_invalid');
  r.sim.wsFault.stt = { kind: 'error_event', code: 'policy_refusal' };
  assert.equal((await failure(stt.transcribe(AUDIO))).kind, 'policy_refusal');
  r.sim.wsFault.stt = { kind: 'done_status', code: 'service_unavailable' };
  assert.equal((await failure(stt.transcribe(AUDIO))).kind, 'unavailable');
  r.sim.wsFault.stt = { kind: 'flood', count: 70 };
  assert.equal((await failure(stt.transcribe(AUDIO))).code, 'voice_speech_event_flood');
  r.sim.reset();
  r.sim.transcript = () => '   ';
  assert.equal((await failure(stt.transcribe(AUDIO))).kind, 'empty');
  r.sim.transcript = () => 'x'.repeat(9000);
  assert.equal((await failure(stt.transcribe(AUDIO))).kind, 'protocol');
});

// ---- 7. router -----------------------------------------------------------------
async function routerRig(t, { localProtocol = 'openai-realtime-ws', receiptVerbatim = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-rt-router-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'openai.key'); fs.writeFileSync(keyFile, 'sk-cloud-' + 'c'.repeat(40), { mode: 0o600 });
  const cloud = await fakeCloud(t, async (req, res) => {
    if (req.url === '/v1/audio/transcriptions') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: 'cloud transcript' })); return; }
    res.writeHead(200, { 'content-type': 'audio/pcm' }); res.end(Buffer.alloc(9600, 9));
  });
  const sim = await speechSimulator(t, { transcript: () => 'local transcript', speech: SPEECH });
  const base = cloud.profiles({ keyFile, cloudSttModel: 'cloud-stt', cloudTtsModel: 'cloud-tts', cloudTtsVoice: 'alloy' });
  const receipt = path.join(dir, 'tts.receipt.json');
  const locals = ['stt', 'tts'].map(c => sim.profile(c, { protocol: localProtocol, receiptFile: c === 'tts' ? receipt : null }));
  fs.writeFileSync(receipt, JSON.stringify({ receipt: 'pentacle-speech-qualification/1', capability: 'tts', model: 'local-tts',
    revision: sim.revision, origin: sim.origin, enrolled_addresses: ['127.0.0.1'], contract_suite: 'pass', accuracy: null,
    protocol: localProtocol, verbatim_tts: receiptVerbatim, created_at: new Date().toISOString() }), { mode: 0o600 });
  const loaded = { ...base, policy: { stt: 'local-first', tts: 'local-first' }, profiles: [...locals, ...base.profiles] };
  const health = new Map(locals.map(p => [p.id, new Health(p, { isQualified: () => true })]));
  for (const p of locals) health.get(p.id).probe({ outcome: 'good', declared: { protocols: ['openai-http', 'openai-realtime-ws'], ...(p.capability === 'tts' ? { verbatim_tts: true } : {}) } }, Date.now());
  const router = new Router({ loaded, transport: cloud.transport, health });
  return { router, sim, cloud, health };
}

test('router: local Realtime first, one fallback to cloud HTTP on a transient failure, terminal failures stay', async t => {
  const r = await routerRig(t);
  assert.equal(await r.router.transcribe(AUDIO, { group: {} }), 'local transcript');
  const local = await drain(r.router.synthesize(TEXT, { reply: 'a' }));
  assert.equal(local.error, null); assert.equal(local.frames[0][0], 50);
  // Transient local failure before audio: one cloud attempt within the call.
  r.sim.wsFault.tts = { kind: 'upgrade_status', status: 503, code: 'service_unavailable' };
  const moved = await drain(r.router.synthesize(TEXT, { reply: 'b' }));
  assert.equal(moved.error, null); assert.equal(moved.frames[0][0], 9);
  assert.equal(r.cloud.requests.filter(q => q.url === '/v1/audio/speech').length, 1);
  // Terminal (refusal) never reaches cloud.
  r.sim.reset(); r.sim.wsFault.stt = { kind: 'error_event', code: 'policy_refusal' };
  assert.equal((await failure(r.router.transcribe(AUDIO, { group: {} }))).kind, 'policy_refusal');
  assert.equal(r.cloud.requests.filter(q => q.url === '/v1/audio/transcriptions').length, 0);
  // A caller cancellation never counts against the local service.
  const controller = new AbortController(); controller.abort(new Error('stop'));
  await failure(r.router.transcribe(AUDIO, { group: {}, signal: controller.signal }));
  assert.equal(r.health.get('mac-stt').state(), 'ready');
  const view = r.router.view('tts');
  assert.equal(view.local.protocol, 'openai-realtime-ws'); assert.equal(view.cloud.protocol, 'openai-http');
});

test('router: progressive playback needs both the ready record and the receipt to establish verbatim output', async t => {
  for (const receiptVerbatim of [true, false]) {
    const r = await routerRig(t, { receiptVerbatim });
    r.sim.wsFault.tts = { kind: 'paraphrase' };
    const result = await drain(r.router.synthesize(TEXT, { reply: 'v' }));
    assert.equal(result.error.code, 'voice_speech_transcript_mismatch');
    assert.equal(result.bytes > 0, receiptVerbatim, 'frames before the mismatch only when verbatim is established');
  }
});

test('Speaker: a verbatim mismatch after audio fences the reply; no mixed-generation output and no cloud restart', async t => {
  const r = await routerRig(t);
  r.sim.wsFault.tts = { kind: 'paraphrase' };
  const played = []; const cleared = []; const notes = [];
  const link = { closed: () => false, clear: g => cleared.push(g),
    play: async (id, generation, pcm) => { played.push({ generation, bytes: pcm.length }); return true; } };
  const speaker = new Speaker({ tts: r.router, link, notify: (type, fields) => notes.push({ type, ...fields }) });
  const result = await speaker.reply({ id: 'reply-1', text: TEXT });
  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'voice_speech_transcript_mismatch');
  assert.ok(played.some(p => p.bytes > 0), 'verbatim audio was already sent');
  assert.equal(new Set(played.map(p => p.generation)).size, 1, 'one generation only');
  assert.ok(cleared.length >= 1 && cleared.every(g => g > played[0].generation), 'queued audio fenced after the failure');
  assert.equal(r.cloud.requests.filter(q => q.url === '/v1/audio/speech').length, 0, 'no cloud restart of a terminal failure');
});

test('a receipt qualifies only its own protocol; a Realtime ready record must declare the protocol', async t => {
  const { qualified, classifyResponse } = require('../server/speech/readiness');
  const r = await rig(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-rt-receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const receiptFile = path.join(dir, 'tts.json');
  const profile = r.sim.profile('tts', { protocol: 'openai-realtime-ws', receiptFile });
  const write = extra => fs.writeFileSync(receiptFile, JSON.stringify({ receipt: 'pentacle-speech-qualification/1', capability: 'tts',
    model: profile.model, revision: profile.expectedRevision, origin: profile.origin, enrolled_addresses: ['127.0.0.1'],
    contract_suite: 'pass', accuracy: null, created_at: new Date().toISOString(), ...extra }), { mode: 0o600 });
  write({}); assert.equal(qualified(profile), false, 'a pre-2b (HTTP) receipt does not qualify a Realtime profile');
  write({ protocol: 'openai-http' }); assert.equal(qualified(profile), false);
  write({ protocol: 'openai-realtime-ws' }); assert.equal(qualified(profile), true);
  assert.equal(qualified({ ...profile, protocol: 'openai-http' }), false);
  const probe = async () => classifyResponse(await r.transport.request(profile, r.sim.origin + '/health/ready/tts',
    { headers: { Authorization: 'Bearer ' + r.sim.tokens.tts } }), profile);
  assert.equal((await probe()).outcome, 'good');
  r.sim.health.tts = { kind: 'http_only' };
  assert.equal((await probe()).outcome, 'setup');
});

test('a cancel during host resolution sends nothing and leaves no socket open', async t => {
  for (const capability of ['tts', 'stt']) {
    const cloud = await fakeCloud(t, (req, res) => { res.writeHead(404); res.end(); });
    const sim = await speechSimulator(t);
    const slow = new Transport({ ca: cloud.transport.ca, resolver: async () => { await sleep(150); return ['127.0.0.1']; } });
    const profile = sim.profile(capability, { protocol: 'openai-realtime-ws' });
    const adapter = new RealtimeSpeech({ profile, loaded: { profiles: [profile], reasoning: { keyFile: null, key: null }, openai: 'https://api.openai.com' }, transport: slow });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('stop')), 30);
    const error = capability === 'tts' ? (await drain(adapter.synthesize(TEXT, { signal: controller.signal }))).error
      : await failure(adapter.transcribe(AUDIO, { signal: controller.signal }));
    assert.equal(error.code, 'voice_speech_cancelled', capability);
    await sleep(400);
    assert.equal(sim.requests.filter(q => q.method === 'UPGRADE').length, 0, capability + ': no upgrade, no credential');
  }
});
