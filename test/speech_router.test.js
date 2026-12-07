'use strict';
// Wave 2a routing (packet section 7, fixtures 1-4, 7, 8): a real simulated Mac
// service and a real HTTPS cloud stand-in, the production transport, adapters,
// readiness state and Speaker.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fakeCloud } = require('./support/fake_cloud');
const { speechSimulator } = require('./support/speech_simulator');
const { Router } = require('../server/speech/router');
const { Health } = require('../server/speech/readiness');
const { Speaker } = require('../server/speech/speaker');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function failure(promise) { try { await promise; } catch (e) { return e; } assert.fail('expected failure'); }
async function collect(iterable) { const out = []; for await (const c of iterable) out.push(c); return Buffer.concat(out); }
const AUDIO = Buffer.alloc(4800, 3);

async function rig(t, { policy = { stt: 'local-first', tts: 'local-first' }, ready = true, cloud: cloudOn = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-router-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'openai.key'); fs.writeFileSync(keyFile, 'sk-cloud-' + 'c'.repeat(40), { mode: 0o600 });
  const config = { keyFile, cloudSttModel: 'cloud-stt', cloudTtsModel: 'cloud-tts', cloudTtsVoice: 'alloy' };
  const cloudPlan = { stt: [], tts: [] };
  const cloud = await fakeCloud(t, async (req, res) => {
    const capability = req.url === '/v1/audio/transcriptions' ? 'stt' : 'tts';
    const step = cloudPlan[capability].shift() || {};
    if (step.delay) await sleep(step.delay);
    if (step.status) { res.writeHead(step.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: step.code } })); return; }
    if (capability === 'stt') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: 'cloud transcript' })); return; }
    res.writeHead(200, { 'content-type': 'audio/pcm' }); res.end(Buffer.alloc(9600, 9));
  });
  const sim = await speechSimulator(t, { transcript: () => 'local transcript' });
  const base = cloud.profiles(config);
  const locals = ['stt', 'tts'].filter(c => policy[c] !== 'cloud-only').map(c => sim.profile(c));
  const loaded = { ...base, policy, profiles: [...locals, ...(cloudOn ? base.profiles : [])] };
  let now = Date.now(); const clock = { now: () => now, advance: ms => { now += ms; } };
  const health = new Map(locals.map(p => [p.id, new Health(p, { now: () => clock.now(), isQualified: () => true })]));
  const good = id => health.get(id).probe({ outcome: 'good', declared: {} }, clock.now());
  if (ready) for (const id of health.keys()) good(id);
  const router = new Router({ loaded, transport: cloud.transport, health });
  const local = capability => sim.requests.filter(r => r.capability === capability && !r.path.startsWith('/health'));
  const remote = capability => cloud.requests.filter(r => (capability === 'stt') === (r.url === '/v1/audio/transcriptions'));
  return { router, sim, cloud, cloudPlan, health, clock, good, local, remote, loaded };
}

test('route combinations and overrides: each capability routes independently; overrides never touch the other route', async t => {
  const cases = [
    [{ stt: 'local-first', tts: 'local-first' }, ['local', 'local']],
    [{ stt: 'local-first', tts: 'cloud-only' }, ['local', 'cloud']],
    [{ stt: 'cloud-only', tts: 'local-first' }, ['cloud', 'local']],
    [{ stt: 'cloud-only', tts: 'cloud-only' }, ['cloud', 'cloud']],
    [{ stt: 'local-only', tts: 'local-only' }, ['local', 'local']],
  ];
  for (const [policy, [sttRoute, ttsRoute]] of cases) {
    const r = await rig(t, { policy, cloud: !Object.values(policy).every(p => p === 'local-only') });
    assert.equal(await r.router.transcribe(AUDIO, { group: {} }), sttRoute + ' transcript', JSON.stringify(policy));
    const audio = await collect(r.router.synthesize('Hello there.', { reply: 'r1' }));
    assert.equal(audio[0], ttsRoute === 'local' ? 50 : 9, JSON.stringify(policy));
    assert.equal(r.local('stt').length, sttRoute === 'local' ? 1 : 0); assert.equal(r.remote('stt').length, sttRoute === 'cloud' ? 1 : 0);
    assert.equal(r.local('tts').length, ttsRoute === 'local' ? 1 : 0); assert.equal(r.remote('tts').length, ttsRoute === 'cloud' ? 1 : 0);
    if (policy.stt === 'cloud-only') assert.equal(r.router.view('stt').local, null);
  }
  // local-only with the local service not ready fails without any cloud request.
  const r = await rig(t, { policy: { stt: 'local-only', tts: 'local-only' }, ready: false });
  assert.equal((await failure(r.router.transcribe(AUDIO, { group: {} }))).code, 'voice_speech_stt_unavailable');
  assert.equal(r.remote('stt').length + r.local('stt').length, 0);
  assert.equal(r.router.view('stt').route, 'unavailable');
});

test('fallback classes: transient and auth fall back once; terminal classes never reach cloud', async t => {
  const table = [
    [{ status: 429, code: 'rate_limit_exceeded' }, 'cloud'], [{ status: 503, code: 'model_loading' }, 'cloud'],
    [{ status: 401, code: 'authentication_error' }, 'cloud'], [{ status: 403, code: 'permission_denied' }, 'cloud'],
    [{ status: 403, code: 'policy_refusal' }, 'policy_refusal'], [{ status: 429, code: 'quota_exceeded' }, 'quota'],
    [{ status: 400, code: 'invalid_request_error' }, 'input'], [{ status: 500, code: 'whatever' }, 'protocol'],
  ];
  for (const [fault, expected] of table) {
    const r = await rig(t);
    r.sim.fault.stt = { kind: 'status', ...fault };
    if (expected === 'cloud') assert.equal(await r.router.transcribe(AUDIO, { group: {} }), 'cloud transcript', fault.code);
    else assert.equal((await failure(r.router.transcribe(AUDIO, { group: {} }))).kind, expected, fault.code);
    assert.equal(r.local('stt').length, 1, 'one local attempt');
    assert.equal(r.remote('stt').length, expected === 'cloud' ? 1 : 0, fault.code + ': at most one cloud attempt');
    // Auth and quota make the local profile setup_needed; busy/unavailable count toward the circuit.
    const state = r.health.get('mac-stt').state();
    if (['authentication_error', 'permission_denied', 'quota_exceeded'].includes(fault.code)) assert.equal(state, 'setup_needed', fault.code);
    else assert.equal(state, 'ready', fault.code);
  }
  // An empty local transcript is terminal: no cloud attempt.
  const empty = await rig(t); empty.sim.transcript = () => '  ';
  assert.equal((await failure(empty.router.transcribe(AUDIO, { group: {} }))).kind, 'empty');
  assert.equal(empty.remote('stt').length, 0);
});

test('per-profile quota: a blocked cloud profile gets no request, local keeps working; both blocked is reported', async t => {
  const r = await rig(t, { ready: false });
  r.cloudPlan.stt.push({ status: 429, code: 'insufficient_quota' });
  assert.equal((await failure(r.router.transcribe(AUDIO, { group: {} }))).kind, 'quota');
  assert.equal(r.router.quotaBlocked('stt'), true, 'no local route and cloud blocked');
  assert.equal((await failure(r.router.transcribe(AUDIO, { group: {} }))).code, 'voice_cloud_quota_exhausted');
  assert.equal(r.remote('stt').length, 1, 'the blocked cloud profile receives no further request');
  assert.equal(r.router.view('stt').cloud.state, 'quota_blocked');
  r.good('mac-stt');
  assert.equal(r.router.quotaBlocked('stt'), false, 'a ready local route keeps listening available');
  assert.equal(await r.router.transcribe(AUDIO, { group: {} }), 'local transcript');
  assert.equal(r.router.view('tts').cloud.state, 'configured_unverified', 'quota is per profile, not per provider');
  // Local fails transiently while cloud is blocked: no cloud request is made.
  r.sim.fault.stt = { kind: 'status', status: 503, code: 'overloaded' };
  assert.equal((await failure(r.router.transcribe(AUDIO, { group: {} }))).kind, 'unavailable');
  assert.equal(r.remote('stt').length, 1);
});

test('group route snapshot: local is dropped mid-group, never adopted mid-group; the next group re-adopts it', async t => {
  const r = await rig(t, { ready: false });
  const g1 = {};
  assert.equal(await r.router.transcribe(AUDIO, { group: g1 }), 'cloud transcript');
  r.good('mac-stt');
  assert.equal(await r.router.transcribe(AUDIO, { group: g1 }), 'cloud transcript', 'not adopted mid-group');
  assert.equal(r.local('stt').length, 0);
  const g2 = {};
  assert.equal(await r.router.transcribe(AUDIO, { group: g2 }), 'local transcript', 'next group re-adopts local');
  // A local failure drops local for the rest of this group, even after recovery.
  r.sim.fault.stt = { kind: 'status', status: 503, code: 'overloaded' };
  assert.equal(await r.router.transcribe(AUDIO, { group: g2 }), 'cloud transcript');
  r.sim.fault.stt = null;
  assert.equal(await r.router.transcribe(AUDIO, { group: g2 }), 'cloud transcript');
  assert.equal(r.local('stt').length, 2);
});

test('two sessions share readiness: A opens the circuit and B goes straight to cloud with no local request', async t => {
  const r = await rig(t);
  const a = {}, b = {};
  assert.equal(await r.router.transcribe(AUDIO, { group: b }), 'local transcript', 'B adopts local');
  r.sim.fault.stt = { kind: 'status', status: 503, code: 'overloaded' };
  await r.router.transcribe(AUDIO, { group: a }); await r.router.transcribe(AUDIO, { group: {} });
  assert.equal(r.health.get('mac-stt').state(), 'circuit_open');
  const before = r.local('stt').length;
  r.sim.fault.stt = null;
  assert.equal(await r.router.transcribe(AUDIO, { group: b }), 'cloud transcript', "B's next attempt in its current group");
  assert.equal(await collect(r.router.synthesize('x.', { reply: 'b-reply' })).then(x => x[0]), 50, 'TTS has its own state');
  assert.equal(r.local('stt').length, before, 'no request to the local STT service');
  // A 401 on A's request makes local setup_needed for every session.
  const s = await rig(t);
  s.sim.fault.stt = { kind: 'status', status: 401, code: 'authentication_error' };
  await s.router.transcribe(AUDIO, { group: {} });
  s.sim.fault.stt = null;
  assert.equal(await s.router.transcribe(AUDIO, { group: {} }), 'cloud transcript');
  assert.equal(s.local('stt').length, 1);
});

test('a slow local first byte falls back inside the budget; the 1.5s floor and the 10s verification budget hold', async t => {
  const r = await rig(t);
  r.sim.fault.stt = { kind: 'first_byte', delayMs: 4000 };
  let started = Date.now();
  // The late local result is never used: the attempt was aborted at 3s.
  assert.equal(await r.router.transcribe(AUDIO, { group: {} }), 'cloud transcript');
  let took = Date.now() - started;
  assert.ok(took >= 2900 && took < 4500, 'local bounded at 3s, then cloud: ' + took);
  // Not enough budget left for a cloud attempt after the local deadline.
  const floor = await rig(t);
  floor.sim.fault.stt = { kind: 'first_byte', delayMs: 4000 };
  started = Date.now();
  assert.equal((await failure(floor.router.transcribe(AUDIO, { group: {}, budgetMs: 4000 }))).code, 'voice_speech_deadline');
  assert.equal(floor.remote('stt').length, 0, 'no cloud attempt below the 1.5s floor');
  // Verification: both attempts inside one 10s budget.
  const verify = await rig(t);
  verify.sim.fault.stt = { kind: 'first_byte', delayMs: 4000 };
  verify.cloudPlan.stt.push({ delay: 9000 });
  started = Date.now();
  assert.equal((await failure(verify.router.transcribe(AUDIO, { group: {}, budgetMs: 10000 }))).kind, 'transport');
  took = Date.now() - started;
  assert.ok(took < 10800, 'verification budget held: ' + took);
});

test('a partition during upload and a Mac that sleeps mid-group fall back; recovery needs three spaced probes after the hold', async t => {
  const r = await rig(t);
  const group = {};
  r.sim.fault.stt = { kind: 'hang_upload' };
  assert.equal(await r.router.transcribe(AUDIO, { group }), 'cloud transcript');
  r.sim.fault.stt = null;
  await r.sim.sleep();
  assert.equal(await r.router.transcribe(AUDIO, { group: {} }), 'cloud transcript', 'connection refused falls back');
  assert.equal(r.health.get('mac-stt').state(), 'circuit_open', 'two transients within 30s');
  await r.sim.wake();
  const h = r.health.get('mac-stt');
  r.clock.advance(15000);
  for (let i = 0; i < 2; i++) { h.probe({ outcome: 'good', declared: {} }, r.clock.now()); r.clock.advance(5000); }
  assert.equal(await r.router.transcribe(AUDIO, { group: {} }), 'cloud transcript', 'still recovering');
  h.probe({ outcome: 'good', declared: {} }, r.clock.now());
  assert.equal(h.state(), 'ready');
  assert.equal(await r.router.transcribe(AUDIO, { group: {} }), 'local transcript');
});

test('TTS: pre-audio local failure falls back within the segment; partial failure is marked for a re-fence; readback never falls back in-call', async t => {
  const r = await rig(t);
  r.sim.fault.tts = { kind: 'status', status: 503, code: 'model_unavailable' };
  const audio = await collect(r.router.synthesize('Hello.', { reply: 'one' }));
  assert.equal(audio[0], 9, 'cloud audio'); assert.equal(r.router.moved('one'), true);
  r.sim.fault.tts = null;
  await collect(r.router.synthesize('Next sentence.', { reply: 'one' }));
  assert.equal(r.local('tts').length, 1, 'the reply stays on cloud');
  // Partial local audio then a reset: the error carries `partial`.
  r.sim.fault.tts = { kind: 'abort', afterBytes: 3000 };
  const parts = []; let error;
  try { for await (const pcm of r.router.synthesize('Partial.', { reply: 'two' })) parts.push(pcm); } catch (e) { error = e; }
  assert.ok(parts.length > 0); assert.equal(error.partial, true); assert.equal(r.router.moved('two'), true);
  // A slow local first byte (1.5s) falls back inside the segment.
  r.sim.fault.tts = { kind: 'first_byte', delayMs: 2500 };
  const started = Date.now();
  assert.equal((await collect(r.router.synthesize('Slow.', { reply: 'three' })))[0], 9);
  assert.ok(Date.now() - started < 2400);
  assert.equal(r.health.get('mac-tts').state(), 'circuit_open', 'three local transients within 30s');
  // Readback (fresh host): the failure is returned; the single regeneration is the caller's.
  const rb = await rig(t);
  rb.sim.fault.tts = { kind: 'status', status: 503, code: 'model_loading' };
  assert.equal((await failure(collect(rb.router.synthesize('Approve?', { reply: 'decision_1', fallback: false })))).kind, 'unavailable');
  assert.equal(rb.remote('tts').length, 0); assert.equal(rb.router.moved('decision_1'), true);
  rb.sim.fault.tts = null;
  await collect(rb.router.synthesize('Approve?', { reply: 'decision_1', fallback: false }));
  assert.equal(rb.remote('tts').length, 1, 'regeneration routed to cloud');
  assert.equal(rb.local('tts').length, 1);
  // Attempt bound: no in-call fallback when the reply has no attempts left.
  rb.sim.fault.tts = { kind: 'status', status: 503, code: 'model_loading' };
  assert.equal((await failure(collect(rb.router.synthesize('x.', { reply: 'four', attempt: () => false })))).kind, 'unavailable');
  assert.equal(rb.remote('tts').length, 1);
});

test('TTS: losing readiness moves the next segment to cloud; regaining it applies only from the next reply', async t => {
  const r = await rig(t);
  await collect(r.router.synthesize('One.', { reply: 'r' }));
  r.health.get('mac-tts').probe({ outcome: 'not_ready', reason: 'model_loading' }, r.clock.now());
  await collect(r.router.synthesize('Two.', { reply: 'r' }));
  r.good('mac-tts');
  await collect(r.router.synthesize('Three.', { reply: 'r' }));
  assert.deepEqual(r.sim.tts, ['One.'], 'local only before readiness was lost');
  await collect(r.router.synthesize('Four.', { reply: 'next' }));
  assert.deepEqual(r.sim.tts, ['One.', 'Four.']);
});

// ---- Speaker re-fence over the router ---------------------------------------
function fakeLink(speaker) {
  const link = { plays: [], clears: [], closed: () => false, event() {},
    clear(generation) { link.clears.push(generation); },
    async play(segmentId, generation, pcm, final, guard) {
      if (!guard()) return false;
      link.plays.push({ segmentId, generation, bytes: pcm.length, final });
      if (final) setImmediate(() => speaker.onMedia({ type: 'playback_finished', segment_id: segmentId, generation, frames: 1 }));
      return true;
    } };
  return link;
}

test('a partial-playback failure restarts the sentence under a new generation and finishes; mixed generations never reach the link', async t => {
  const r = await rig(t);
  const speaker = new Speaker({ tts: r.router, link: null, notify: () => {} });
  const link = fakeLink(speaker); speaker.link = link;
  r.sim.fault.tts = { kind: 'abort', afterBytes: 3000 };
  const result = await speaker.reply({ id: 'reply-1', text: 'First sentence. Second sentence.' });
  assert.equal(result.state, 'played');
  assert.deepEqual(link.clears, [1], 'one re-fence');
  const gens = link.plays.map(p => p.generation);
  const first = gens.indexOf(1);
  assert.ok(first > 0 && gens.slice(first).every(g => g === 1) && gens.slice(0, first).every(g => g === 0), 'no generation mixing: ' + gens);
  assert.deepEqual(r.sim.tts, ['First sentence.'], 'the restart and the rest of the reply are on cloud');
  assert.equal(r.remote('tts').length, 2);
  // Barge-in during the restart ends the reply.
  const b = await rig(t);
  const speaker2 = new Speaker({ tts: b.router, link: null, notify: () => {} });
  const link2 = fakeLink(speaker2); speaker2.link = link2;
  b.sim.fault.tts = { kind: 'abort', afterBytes: 3000 };
  b.cloudPlan.tts.push({ delay: 300 });
  const pending = speaker2.reply({ id: 'reply-2', text: 'First sentence. Second sentence.' });
  await new Promise(resolve => { const check = () => link2.clears.length ? resolve() : setTimeout(check, 5); check(); });
  speaker2.interrupt();
  assert.equal((await pending).state, 'interrupted');
  assert.ok(link2.plays.every(p => p.generation <= 1));
});

test('a caller cancellation (Stop, barge-in, End) is never counted as a local failure', async t => {
  // STT: two caller aborts during local recognition leave local ready.
  const r = await rig(t);
  r.sim.fault.stt = { kind: 'first_byte', delayMs: 1000 };
  for (let i = 0; i < 2; i++) {
    const controller = new AbortController(); setTimeout(() => controller.abort(), 50);
    assert.equal((await failure(r.router.transcribe(AUDIO, { group: {}, signal: controller.signal }))).code, 'voice_speech_cancelled');
  }
  assert.equal(r.health.get('mac-stt').state(), 'ready');
  assert.equal(r.remote('stt').length, 0, 'a cancelled request never falls back');
  // TTS: two interrupts during local synthesis leave local ready.
  const speaker = new Speaker({ tts: r.router, link: null, notify: () => {} });
  const link = fakeLink(speaker); speaker.link = link;
  r.sim.fault.tts = { kind: 'first_byte', delayMs: 1000 };
  for (let i = 0; i < 2; i++) {
    const pending = speaker.reply({ id: 'cancel-' + i, text: 'Hello there.' });
    await sleep(50); speaker.interrupt();
    assert.equal((await pending).state, 'interrupted');
  }
  assert.equal(r.health.get('mac-tts').state(), 'ready');
  assert.equal(r.remote('tts').length, 0);
});
