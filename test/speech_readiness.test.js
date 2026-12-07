'use strict';
// Wave 2a local readiness: receipt gate, probe classification, the state
// table (fake clock) and the probe loop over a real HTTPS loopback service.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { createTestTls } = require('./support/test_tls');
const { Transport } = require('../server/speech/transport');
const { SpeechError } = require('../server/speech/contract');
const { Health, Prober, CloudCheck, qualified, classifyResponse, classifyError, requestClass } = require('../server/speech/readiness');

let tls;
test.before(() => { tls = createTestTls({ names: ['mac.test', 'example.test'], ips: [] }); });
test.after(() => tls.cleanup());

function privateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-ready-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, write: (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text, { mode: 0o600 }); return f; } };
}
function profile(t, capability = 'stt', port = 443, receipt = undefined) {
  const d = privateDir(t);
  const p = { id: 'mac-' + capability, capability, route: 'local', protocol: 'openai-http', origin: 'https://mac.test' + (port === 443 ? '' : ':' + port),
    host: 'mac.test', model: 'local-' + capability, voice: capability === 'tts' ? 'default' : null, dialect: 'contract',
    credentialFile: d.write('token', 'mac-token-' + 'z'.repeat(30)), credentialIdentity: 'content:x',
    enrolled: ['127.0.0.1'], ca: null, expectedRevision: 'rev-1', receiptFile: path.join(d.dir, 'receipt.json') };
  p.base = p.origin + '/v1';
  if (receipt !== null) d.write('receipt.json', JSON.stringify(receipt || receiptFor(p)));
  return p;
}
function receiptFor(p, change = {}) {
  return { receipt: 'pentacle-speech-qualification/1', capability: p.capability, model: p.model, revision: p.expectedRevision,
    origin: p.origin, enrolled_addresses: [...p.enrolled], contract_suite: 'pass', created_at: '2026-12-06T10:00:00Z',
    accuracy: p.capability === 'stt' ? { set_version: 'v1', utterances: 40, critical_cases: 20, critical_preserved: true,
      false_dispatch: 0, intent_rate: 0.97, cloud_intent_rate: 0.96, attempt: 1, reasoning_provider: 'openai',
      reasoning_model: 'gpt-test' } : null, ...change };
}
const sttRecord = (change = {}) => ({ protocol: 'pentacle-speech/1', capability: 'stt', ready: true, model: 'local-stt', revision: 'rev-1',
  input_formats: ['wav-pcm16-mono-24000'], max_audio_seconds: 60, max_concurrent_requests: 1, last_warmup_ms: 350, ...change });
const ttsRecord = (change = {}) => ({ protocol: 'pentacle-speech/1', capability: 'tts', ready: true, model: 'local-tts', revision: 'rev-1',
  voices: ['default'], output_formats: ['pcm16le-mono-24000'], streaming_output: true, max_concurrent_requests: 1,
  last_warmup_first_byte_ms: 200, last_warmup_real_time_factor: 0.3, ...change });
// A fetch-like response for the pure classifier.
const reply = (status, value) => ({ status, body: [Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))] });

const CTX = { policy: 'local-first', reasoning: { provider: 'openai', model: 'gpt-test' } };
test('the qualification receipt must name exactly this profile; STT also needs the accuracy gate', t => {
  const qualifiedAs = qualified; const qualifiedCtx = p => qualifiedAs(p, CTX);
  const stt = profile(t, 'stt');
  assert.equal(qualifiedCtx(stt), true);
  const tts = profile(t, 'tts'); assert.equal(qualifiedCtx(tts), true, 'TTS needs only the contract suite');
  assert.equal(qualifiedCtx(profile(t, 'stt', 443, null)), false, 'missing receipt');
  const bad = {
    model: { model: 'other' }, revision: { revision: 'rev-2' }, origin: { origin: 'https://other.test' },
    enrolled: { enrolled_addresses: ['127.0.0.1', '10.0.0.2'] }, suite: { contract_suite: 'fail' },
    created: { created_at: 'yesterday' }, contractOnly: { accuracy: null },
    few: { accuracy: { ...receiptFor(stt).accuracy, utterances: 39 } },
    critical: { accuracy: { ...receiptFor(stt).accuracy, critical_cases: 19 } },
    lost: { accuracy: { ...receiptFor(stt).accuracy, critical_preserved: false } },
    dispatch: { accuracy: { ...receiptFor(stt).accuracy, false_dispatch: 1 } },
    rate: { accuracy: { ...receiptFor(stt).accuracy, intent_rate: 0.94, cloud_intent_rate: 0.9 } },
    worse: { accuracy: { ...receiptFor(stt).accuracy, intent_rate: 0.95, cloud_intent_rate: 0.96 } },
  };
  for (const [name, change] of Object.entries(bad)) assert.equal(qualifiedCtx(profile(t, 'stt', 443, receiptFor(stt, change))), false, name);
  const loose = profile(t, 'stt'); fs.chmodSync(loose.receiptFile, 0o644);
  assert.equal(qualifiedCtx(loose), false, 'receipt must be private');
  // An unqualified profile is absorbing: no probe or request changes it.
  const h = new Health(profile(t, 'stt', 443, null));
  h.probe({ outcome: 'good', declared: {} }, Date.now()); h.request('success');
  assert.equal(h.state(), 'unqualified');
});

test('probe responses classify into good, not_ready, transient and setup', async t => {
  const stt = profile(t, 'stt'); const tts = profile(t, 'tts');
  const outcome = async (p, status, value) => (await classifyResponse(reply(status, value), p)).outcome;
  assert.equal(await outcome(stt, 200, sttRecord()), 'good');
  assert.equal(await outcome(tts, 200, ttsRecord()), 'good');
  for (const reason of ['model_loading', 'model_unavailable', 'overloaded']) {
    assert.equal(await outcome(stt, 200, { protocol: 'pentacle-speech/1', capability: 'stt', ready: false, reason }), 'not_ready');
  }
  assert.equal(await outcome(stt, 200, { protocol: 'pentacle-speech/1', capability: 'stt', ready: false, reason: 'whatever' }), 'setup');
  assert.equal(await outcome(stt, 503, {}), 'transient');
  assert.equal(await outcome(stt, 429, { error: { code: 'rate_limit_exceeded' } }), 'transient');
  assert.equal(await outcome(stt, 429, { error: { code: 'quota_exceeded' } }), 'setup');
  for (const status of [401, 403, 404]) assert.equal(await outcome(stt, status, {}), 'setup', status);
  const setups = {
    malformed: '{"protocol":', identity: sttRecord({ capability: 'tts' }), protocol: sttRecord({ protocol: 'other/1' }),
    model: sttRecord({ model: 'x' }), revision: sttRecord({ revision: 'rev-2' }), format: sttRecord({ input_formats: ['mp3'] }),
    short: sttRecord({ max_audio_seconds: 30 }), warmup: sttRecord({ last_warmup_ms: -1 }), concurrency: sttRecord({ max_concurrent_requests: 0 }),
    missing: (({ last_warmup_ms, ...rest }) => rest)(sttRecord()), oversize: JSON.stringify(sttRecord({ pad: 'x'.repeat(17000) })),
    sttEmotion: sttRecord({ emotion: { mode: 'styles' } }), badProtocols: sttRecord({ protocols: ['grpc'] }),
  };
  for (const [name, value] of Object.entries(setups)) assert.equal(await outcome(stt, 200, value), 'setup', name);
  const ttsSetups = { voice: ttsRecord({ voices: ['other'] }), streaming: ttsRecord({ streaming_output: false }),
    styles: ttsRecord({ emotion: { mode: 'styles', styles: Array(33).fill('calm') } }),
    longStyle: ttsRecord({ emotion: { mode: 'styles', styles: ['x'.repeat(41)] } }),
    intensity: ttsRecord({ emotion: { mode: 'instructions', intensity: { min: 0.8, max: 0.2 } } }),
    mode: ttsRecord({ emotion: { mode: 'shout' } }), verbatim: ttsRecord({ verbatim_tts: 'yes' }) };
  for (const [name, value] of Object.entries(ttsSetups)) assert.equal(await outcome(tts, 200, value), 'setup', name);
  // Optional fields are kept only as declared display data.
  const good = await classifyResponse(reply(200, ttsRecord({ protocols: ['openai-http', 'openai-realtime-ws'], verbatim_tts: true,
    emotion: { mode: 'styles', styles: ['calm', 'warm'], intensity: { min: 0, max: 1 } }, secret: 'ignored' })), tts);
  assert.deepEqual(good.declared, { protocols: ['openai-http', 'openai-realtime-ws'], verbatim_tts: true,
    emotion: { mode: 'styles', styles: ['calm', 'warm'], intensity: { min: 0, max: 1 } } });
  // Network outcomes.
  assert.equal(classifyError(new SpeechError('protocol', 'voice_speech_peer_refused')).outcome, 'setup');
  assert.equal(classifyError(new SpeechError('protocol', 'voice_speech_redirect_refused')).outcome, 'setup');
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })).outcome, 'transient');
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })).outcome, 'transient');
  assert.deepEqual(['auth', 'quota', 'busy', 'unavailable', 'transport', 'policy_refusal', 'input', 'protocol', 'empty']
    .map(kind => requestClass(new SpeechError(kind))), ['setup', 'quota', 'transient', 'transient', 'transient', 'terminal', 'terminal', 'terminal', 'terminal']);
});

function clocked(t, p) {
  let now = 1_000_000;
  const h = new Health(p, { now: () => now, isQualified: () => true });
  const good = { outcome: 'good', declared: {} };
  return { h, good, at: () => now, advance: ms => { now += ms; },
    // A probe that starts now and completes `ms` later.
    probe(result, ms = 10) { const start = now; now += ms; h.probe(result, start); } };
}

test('state table: first good probe, staleness, not_ready and transient probes', t => {
  const c = clocked(t, profile(t));
  assert.equal(c.h.state(), 'stale', 'no good probe yet');
  c.probe(c.good); assert.equal(c.h.state(), 'ready');
  c.advance(5999); assert.equal(c.h.state(), 'ready');
  c.advance(1); assert.equal(c.h.state(), 'stale', 'stale at exactly 6s (interval plus deadline)');
  c.probe(c.good); assert.equal(c.h.state(), 'ready', 'stale + good');
  c.probe({ outcome: 'not_ready', reason: 'model_loading' }); assert.equal(c.h.state(), 'not_ready');
  c.probe(c.good); assert.equal(c.h.state(), 'ready', 'not_ready + good');
  c.probe({ outcome: 'transient' }); assert.equal(c.h.state(), 'stale', 'ready + transient probe');
  c.probe({ outcome: 'transient' }); c.probe({ outcome: 'transient' });
  assert.equal(c.h.state(), 'stale', 'transient probes never open the circuit');
  c.probe(c.good); assert.equal(c.h.state(), 'ready');
});

test('state table: two request transients within 30s open the circuit for 15s, then three spaced good probes recover', t => {
  const c = clocked(t, profile(t));
  c.probe(c.good);
  c.h.request('transient'); c.advance(30000); c.probe(c.good);
  c.h.request('transient'); assert.equal(c.h.state(), 'ready', 'transients 30s apart do not open the circuit');
  c.advance(1000); c.h.request('transient');
  assert.equal(c.h.state(), 'circuit_open');
  c.h.request('success'); c.h.request('terminal');
  for (let i = 0; i < 3; i++) { c.advance(4000); c.probe(c.good, 0); }
  assert.equal(c.h.state(), 'circuit_open', 'probes during the 15s hold are ignored');
  c.advance(3000); // hold over
  c.probe(c.good, 0); c.advance(4999); c.probe(c.good, 0);
  c.advance(1); c.probe(c.good, 0);
  assert.equal(c.h.state(), 'circuit_open', 'a good probe under 5s after the counted one does not count');
  c.advance(5000); c.probe({ outcome: 'not_ready', reason: 'overloaded' }, 0);
  for (let i = 0; i < 2; i++) { c.advance(5000); c.probe(c.good, 0); }
  assert.equal(c.h.state(), 'circuit_open', 'not_ready reset the counter');
  c.advance(5000); c.probe(c.good, 0);
  assert.equal(c.h.state(), 'ready');
  c.h.request('transient'); c.advance(100); c.h.request('transient'); assert.equal(c.h.state(), 'circuit_open');
  c.advance(15000); c.probe({ outcome: 'setup', reason: 'voice_speech_auth' });
  assert.equal(c.h.state(), 'setup_needed', 'setup after the hold');
});

test('state table: setup from a probe or a request (auth, quota) needs three spaced good probes', t => {
  for (const cause of ['probe', 'auth', 'quota']) {
    const c = clocked(t, profile(t));
    c.probe(c.good);
    if (cause === 'probe') c.probe({ outcome: 'setup', reason: 'voice_speech_auth' });
    else c.h.request(cause === 'auth' ? 'setup' : 'quota');
    assert.equal(c.h.state(), 'setup_needed', cause);
    c.advance(5000); c.probe(c.good, 0); c.advance(5000); c.probe(c.good, 0);
    c.advance(5000); c.probe({ outcome: 'transient' }, 0);
    c.advance(5000); c.probe(c.good, 0); c.advance(5000); c.probe(c.good, 0);
    assert.equal(c.h.state(), 'setup_needed', cause + ': other outcome reset the counter');
    c.advance(5000); c.probe(c.good, 0);
    assert.equal(c.h.state(), 'ready', cause);
  }
  // Request transients in setup_needed do not open a circuit over it.
  const c = clocked(t, profile(t)); c.h.request('setup'); c.h.request('transient'); c.h.request('transient');
  assert.equal(c.h.state(), 'setup_needed');
  // A good probe that started before the request fenced the profile is ignored.
  const d = clocked(t, profile(t)); d.probe(d.good);
  const start = d.at(); d.advance(5); d.h.request('setup'); d.advance(5); d.h.probe(d.good, start);
  assert.equal(d.h.state(), 'setup_needed'); assert.equal(d.h.good, 0);
});

// ---- probe loop over HTTPS ------------------------------------------------
async function macService(t, handler) {
  const seen = [];
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => { seen.push({ url: req.url, auth: req.headers.authorization }); handler(req, res); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  return { port: server.address().port, seen };
}
function scheduler() {
  const timers = []; let now = 0;
  return { now: () => now,
    setTimer: (fn, ms) => { const timer = { fn, at: now + ms, done: false }; timers.push(timer); return timer; },
    clearTimer: timer => { if (timer) timer.done = true; },
    // Advance fake time, firing due timers in order.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter(x => !x.done && x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at; next.done = true; next.fn();
        await new Promise(r => setImmediate(r));
      }
      now = end;
    }, pending: () => timers.filter(x => !x.done).length };
}

test('the probe loop uses the profile credential on the fixed health path and drives the state', async t => {
  let body = sttRecord();
  const mac = await macService(t, (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });
  const p = profile(t, 'stt', mac.port);
  const loaded = { profiles: [p], reasoning: { keyFile: null, key: null }, openai: 'https://api.openai.com' };
  const s = scheduler();
  const health = new Health(p, { now: s.now, context: CTX });
  const prober = new Prober({ health, loaded, transport: new Transport({ resolver: async () => ['127.0.0.1'], ca: tls.ca }), ...s });
  prober.start(); await prober.running;
  assert.equal(health.state(), 'ready');
  assert.deepEqual(mac.seen[0], { url: '/health/ready/stt', auth: 'Bearer mac-token-' + 'z'.repeat(30) });
  body = { protocol: 'pentacle-speech/1', capability: 'stt', ready: false, reason: 'model_loading' };
  await s.advance(5000); await prober.running;
  assert.equal(health.state(), 'not_ready');
  assert.equal(mac.seen.length, 2, 'one probe per interval');
  prober.close();
  assert.equal(s.pending(), 0, 'close clears the loop');
});

test('the probe loop never probes an unqualified profile and treats a refused peer as setup', async t => {
  const mac = await macService(t, (req, res) => res.end('{}'));
  const loaded = p => ({ profiles: [p], reasoning: { keyFile: null, key: null }, openai: 'https://api.openai.com' });
  const unq = profile(t, 'stt', mac.port, null); const s = scheduler();
  const prober = new Prober({ health: new Health(unq, { now: s.now }), loaded: loaded(unq), transport: new Transport({ resolver: async () => ['127.0.0.1'], ca: tls.ca }), ...s });
  prober.start(); assert.equal(prober.running, null); assert.equal(s.pending(), 0); assert.equal(mac.seen.length, 0);
  // The name resolves to an address outside the enrolled set: setup, no bytes sent.
  const p = profile(t, 'stt', mac.port); const s2 = scheduler();
  const health = new Health(p, { now: s2.now, context: CTX });
  const rebound = new Prober({ health, loaded: loaded(p), transport: new Transport({ resolver: async () => ['127.0.0.1', '10.9.9.9'], ca: tls.ca }), ...s2 });
  rebound.start(); await rebound.running; rebound.close();
  assert.equal(health.state(), 'setup_needed'); assert.equal(health.reason, 'voice_speech_peer_refused'); assert.equal(mac.seen.length, 0);
});

test('a probe that exceeds its 1s deadline is transient', async t => {
  const mac = await macService(t, () => { /* never answers */ });
  const p = profile(t, 'stt', mac.port);
  const health = new Health(p, { isQualified: () => true });
  health.probe({ outcome: 'good', declared: {} }, Date.now());
  const prober = new Prober({ health, loaded: { profiles: [p], reasoning: {}, openai: 'https://api.openai.com' },
    transport: new Transport({ resolver: async () => ['127.0.0.1'], ca: tls.ca }) });
  const started = Date.now();
  prober.start(); const result = await prober.running; prober.close();
  assert.equal(result.outcome, 'transient'); assert.ok(Date.now() - started < 1800);
  assert.equal(health.state(), 'stale');
});

test('the cloud host check: permitted, forbidden, and DNS pending then failed', async t => {
  const cloud = { route: 'cloud', host: 'example.test', origin: 'https://example.test', enrolled: [] };
  const ok = new CloudCheck({ profiles: [cloud, { ...cloud }], transport: new Transport({ resolver: async () => ['203.0.113.7'] }) });
  assert.equal(ok.reason, 'voice_speech_cloud_dns_pending'); await ok.start(); assert.equal(ok.reason, null);
  const bad = new CloudCheck({ profiles: [cloud], transport: new Transport({ resolver: async () => ['203.0.113.7', '192.168.1.1'] }) });
  await bad.start(); assert.equal(bad.reason, 'voice_speech_cloud_private_address');
  const s = scheduler(); let calls = 0;
  const flaky = new CloudCheck({ profiles: [cloud], ...s,
    transport: new Transport({ resolver: async () => { calls++; throw Object.assign(new Error('dns'), { code: 'EAI_AGAIN' }); } }) });
  void flaky.start(); await new Promise(r => setImmediate(r));
  assert.equal(flaky.reason, 'voice_speech_cloud_dns_pending');
  await s.advance(290000); assert.equal(flaky.reason, 'voice_speech_cloud_dns_pending');
  await s.advance(10000); assert.equal(flaky.reason, 'voice_speech_cloud_dns_failed');
  assert.equal(calls, 31, 'the first lookup and a retry every 10s up to 5 minutes'); assert.equal(s.pending(), 0);
  const none = new CloudCheck({ profiles: [], transport: new Transport() }); assert.equal(none.reason, null);
});

test('Wave 2c: a local-only STT receipt has no baseline, binds the reasoner and attempt 1', t => {
  const LOCAL = { policy: 'local-only', reasoning: { provider: 'claude', model: 'haiku' } };
  const base = p => receiptFor(p, { accuracy: { ...receiptFor(p).accuracy, cloud_intent_rate: null, baseline: 'none',
    reasoning_provider: 'claude', reasoning_model: 'haiku' } });
  const stt = profile(t, 'stt');
  const ok = profile(t, 'stt', 443, base(stt));
  assert.equal(qualified(ok, LOCAL), true);
  assert.equal(qualified(ok, { ...LOCAL, policy: 'local-first' }), false, 'a local-only receipt never qualifies local-first');
  assert.equal(qualified(ok, { policy: 'local-only' }), false, 'no reasoner configured');
  assert.equal(qualified(ok, { ...LOCAL, reasoning: { provider: 'codex', model: 'haiku' } }), false, 'other provider');
  assert.equal(qualified(ok, { ...LOCAL, reasoning: { provider: 'claude', model: 'other' } }), false, 'other model');
  const variant = change => profile(t, 'stt', 443, receiptFor(stt, { accuracy: { ...base(stt).accuracy, ...change } }));
  assert.equal(qualified(variant({ cloud_intent_rate: 0.9 }), LOCAL), false, 'numeric baseline under local-only');
  assert.equal(qualified(variant({ baseline: undefined }), LOCAL), false, 'baseline must be "none"');
  assert.equal(qualified(variant({ attempt: 2 }), LOCAL), false, 'only attempt 1 qualifies');
  assert.equal(qualified(variant({ attempt: undefined }), LOCAL), false);
  assert.equal(qualified(variant({ intent_rate: 0.94 }), LOCAL), false, 'the 0.95 bar stays');
  assert.equal(qualified(variant({ false_dispatch: 1 }), LOCAL), false);
  assert.equal(qualified(variant({ critical_preserved: false }), LOCAL), false);
  // Operator acceptance waives only the intent and critical bars, under local-only.
  const ACCEPT = { decision: 'operator_accepted', accepted_at: '2026-12-07T23:40:00Z', intent_rate: 0.935, critical_preserved: false };
  assert.equal(qualified(variant(ACCEPT), LOCAL), true, 'an accepted failed attempt qualifies local-only');
  assert.equal(qualified(variant(ACCEPT), { ...LOCAL, policy: 'local-first' }), false, 'never local-first');
  assert.equal(qualified(variant({ ...ACCEPT, cloud_intent_rate: 0.9, baseline: 'cloud' }), { ...LOCAL, policy: 'local-first' }), false,
    'never local-first, even with a baseline the attempt beat');
  assert.equal(qualified(variant({ ...ACCEPT, false_dispatch: 1 }), LOCAL), false, 'false dispatches are never waived');
  assert.equal(qualified(variant({ ...ACCEPT, utterances: 39 }), LOCAL), false, 'size is never waived');
  assert.equal(qualified(variant({ ...ACCEPT, attempt: 2 }), LOCAL), false, 'only attempt 1 can be accepted');
  assert.equal(qualified(variant({ ...ACCEPT, reasoning_model: 'other' }), LOCAL), false, 'reasoner binding kept');
  assert.equal(qualified(variant({ ...ACCEPT, accepted_at: undefined }), LOCAL), false, 'acceptance needs a time');
  assert.equal(qualified(variant({ ...ACCEPT, decision: 'accepted' }), LOCAL), false, 'unknown decision');
  assert.equal(qualified(variant({ decision: 'other' }), LOCAL), false, 'an unknown decision voids even a passing record');
  assert.equal(qualified(variant({ ...ACCEPT, intent_rate: 1.2 }), LOCAL), false);
  assert.equal(qualified(variant({ ...ACCEPT, critical_preserved: 'no' }), LOCAL), false);
  // The cloud-baseline rule still applies to local-first.
  assert.equal(qualified(profile(t, 'stt', 443, receiptFor(stt, { accuracy: { ...receiptFor(stt).accuracy, baseline: 'none' } })), CTX), false);
});
