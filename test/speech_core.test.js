'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classify, PcmFramer, SpeechError } = require('../server/speech/contract');
const { OpenAISpeech, OpenAIResponses } = require('../server/speech/openai');
const { TurnGroups } = require('../server/speech/turns');
const { fakeCloud } = require('./support/fake_cloud');

const KEY = 'sk-fixture-' + 'k'.repeat(40);
function config(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-speech-core-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const keyFile = path.join(directory, 'openai.key'); fs.writeFileSync(keyFile, KEY, { mode: 0o600 });
  return { keyFile, cloudSttModel: 'stt-fixture', cloudTtsModel: 'tts-fixture', cloudTtsVoice: 'voice-fixture', reasoningModel: 'reason-fixture' };
}
// HTTPS loopback server standing in for the cloud API (see support/fake_cloud).
const server = (t, handler, options) => fakeCloud(t, handler, options);
function speechFor(c, api, capability) {
  const loaded = api.profiles(c);
  return new OpenAISpeech({ profile: loaded.profiles.find(p => p.capability === capability), loaded, transport: api.transport });
}
const responsesFor = (c, api) => new OpenAIResponses(c, { loaded: api.profiles(c), transport: api.transport });
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function collect(iterable) { const out = []; for await (const c of iterable) out.push(c); return Buffer.concat(out); }
async function failure(promise) { try { await promise; } catch (e) { return e; } assert.fail('expected failure'); }

test('failure classes follow the contract precedence, never treating refusal or quota as transient', () => {
  assert.equal(classify(403, 'policy_refusal'), 'policy_refusal');
  assert.equal(classify(429, 'policy_refusal'), 'policy_refusal');
  assert.equal(classify(429, 'quota_exceeded'), 'quota');
  assert.equal(classify(429, 'insufficient_quota', 'openai'), 'quota');
  assert.equal(classify(429, 'rate_limit_exceeded'), 'busy');
  assert.equal(classify(429, 'overloaded'), 'busy');
  assert.equal(classify(401, 'authentication_error'), 'auth');
  assert.equal(classify(403, 'permission_denied'), 'auth');
  assert.equal(classify(503, 'model_loading'), 'unavailable');
  assert.equal(classify(415, 'unsupported_format'), 'input');
  // Unknown pairings are protocol failures, not an invitation to provider-hop.
  assert.equal(classify(500, 'model_loading'), 'protocol');
  assert.equal(classify(403, 'authentication_error'), 'protocol');
  assert.equal(classify(503, null), 'protocol');
  assert.equal(classify(503, null, 'openai'), 'unavailable');
  assert.equal(classify(401, 'invalid_api_key', 'openai'), 'auth');
  assert.equal(classify(418, null, 'openai'), 'protocol');
  for (const kind of ['policy_refusal', 'quota', 'input', 'protocol', 'empty']) assert.equal(new SpeechError(kind).fallback, false);
  for (const kind of ['auth', 'busy', 'unavailable', 'transport']) assert.equal(new SpeechError(kind).fallback, true);
});

test('PCM framing pairs bytes across arbitrary chunk splits and rejects odd or empty output', () => {
  const source = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (const split of [[1, 3, 4, 2], [5, 5], [9, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]]) {
    const framer = new PcmFramer(); const out = []; let at = 0;
    for (const n of split) { const piece = framer.push(source.subarray(at, at + n)); at += n; assert.equal(piece.length % 2, 0); out.push(piece); }
    framer.finish();
    assert.deepEqual(Buffer.concat(out), source);
  }
  const odd = new PcmFramer(); odd.push(Buffer.from([1, 2, 3]));
  assert.throws(() => odd.finish(), e => e.kind === 'protocol');
  assert.throws(() => new PcmFramer().finish(), e => e.kind === 'protocol');
});

test('cloud transcription sends one complete WAV utterance and maps empty, quota and busy failures', async t => {
  const c = config(t);
  let reply = res => json(res, 200, { text: 'Do not delete production.' });
  const api = await server(t, (req, res) => reply(res));
  const stt = speechFor(c, api, 'stt');
  const audio = Buffer.alloc(4800, 1);
  assert.equal(await stt.transcribe(audio), 'Do not delete production.');
  const req = api.requests[0];
  assert.equal(req.url, '/v1/audio/transcriptions');
  assert.equal(req.headers.authorization, 'Bearer ' + KEY);
  const body = req.body.toString('latin1');
  assert.match(body, /name="model"\r\n\r\nstt-fixture/);
  assert.match(body, /name="response_format"\r\n\r\njson/);
  const riff = req.body.indexOf('RIFF');
  assert.equal(req.body.readUInt32LE(riff + 24), 24000);
  assert.equal(req.body.readUInt32LE(riff + 40), audio.length);
  reply = res => json(res, 200, { text: '   ' });
  assert.equal((await failure(stt.transcribe(audio))).kind, 'empty');
  reply = res => json(res, 429, { error: { code: 'insufficient_quota', message: 'secret detail' } });
  const quota = await failure(stt.transcribe(audio));
  assert.equal(quota.kind, 'quota'); assert.doesNotMatch(quota.message, /secret/);
  reply = res => json(res, 429, { error: { code: 'rate_limit_exceeded' } });
  assert.equal((await failure(stt.transcribe(audio))).kind, 'busy');
  reply = res => json(res, 200, { text: 7 });
  assert.equal((await failure(stt.transcribe(audio))).kind, 'protocol');
  reply = res => { res.writeHead(200); res.end('{"text": "unterminated'); };
  assert.equal((await failure(stt.transcribe(audio))).kind, 'protocol');
  for (const bad of [Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(3 * 1024 * 1024 + 2)]) {
    assert.equal((await failure(stt.transcribe(bad))).kind, 'input');
  }
  assert.equal(api.requests.length, 6, 'invalid input never reaches the provider');
});

test('redirects are terminal and the redirect target never receives the credential', async t => {
  const c = config(t);
  const target = await server(t, (req, res) => json(res, 200, { text: 'leak' }), { name: 'redirect.test' });
  const api = await server(t, (req, res) => { res.writeHead(307, { Location: target.origin + '/v1/audio/transcriptions' }); res.end(); });
  const stt = speechFor(c, api, 'stt');
  // A redirect is a terminal protocol failure: never followed, never a fallback.
  const error = await failure(stt.transcribe(Buffer.alloc(480)));
  assert.equal(error.kind, 'protocol'); assert.equal(error.code, 'voice_speech_redirect_refused'); assert.equal(error.fallback, false);
  assert.equal(api.requests.length, 1);
  assert.equal(target.requests.length, 0);
});

test('a stalled transcription is a bounded transport failure', async t => {
  const c = config(t);
  const api = await server(t, async (req, res) => { await sleep(400); json(res, 200, { text: 'late' }); });
  const stt = speechFor(c, api, 'stt');
  const started = Date.now();
  const error = await failure(stt.transcribe(Buffer.alloc(480), { timeoutMs: 80 }));
  assert.equal(error.kind, 'transport'); assert.ok(Date.now() - started < 350);
  const cancel = new AbortController(); setTimeout(() => cancel.abort(), 30);
  assert.equal((await failure(stt.transcribe(Buffer.alloc(480), { signal: cancel.signal }))).code, 'voice_speech_cancelled');
});

test('streamed synthesis reassembles odd chunks and fails on stall, reset or odd trailing byte', async t => {
  const c = config(t);
  const pcm = Buffer.from(Array.from({ length: 2000 }, (_, i) => i % 251));
  let mode = 'ok';
  const api = await server(t, async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/pcm' });
    if (mode === 'first-byte') { await sleep(300); res.end(pcm); return; }
    let at = 0;
    for (const n of [1, 3, 7, 500, 489, 1000]) {
      res.write(pcm.subarray(at, at + n)); at += n; await sleep(2);
      if (mode === 'stall' && at > 500) { await sleep(300); }
      if (mode === 'reset' && at > 500) { res.destroy(); return; }
    }
    res.end(mode === 'odd' ? Buffer.from([1]) : undefined);
  });
  const tts = speechFor(c, api, 'tts');
  assert.deepEqual(await collect(tts.synthesize('The build finished.')), pcm);
  const sent = JSON.parse(api.requests[0].body);
  assert.deepEqual(sent, { model: 'tts-fixture', voice: 'voice-fixture', input: 'The build finished.', response_format: 'pcm' });
  for (const [m, kind] of [['first-byte', 'transport'], ['stall', 'transport'], ['reset', 'transport'], ['odd', 'protocol']]) {
    mode = m;
    const error = await failure(collect(tts.synthesize('Hello.', { firstByteMs: 100, stallMs: 100 })));
    assert.equal(error.kind, kind, m);
  }
  assert.equal((await failure(collect(tts.synthesize('x'.repeat(1601))))).kind, 'input');
});

test('a Responses round returns only a completed stream, never a failed or truncated one', async t => {
  const c = config(t);
  const event = value => 'event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n';
  const output = [{ type: 'function_call', call_id: 'call_1', name: 'pentacle_status', arguments: '{}' }];
  let script = 'ok';
  const api = await server(t, async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(event({ type: 'response.created', response: { id: 'resp_1' } }));
    res.write(event({ type: 'response.function_call_arguments.delta', delta: '{' }));
    if (script === 'failed') { res.end(event({ type: 'response.failed', response: { id: 'resp_1' } })); return; }
    if (script === 'truncated') { res.end(); return; }
    if (script === 'mismatch') { res.end(event({ type: 'response.completed', response: { id: 'resp_2', status: 'completed', output } })); return; }
    // Split one event across writes to exercise the SSE buffer.
    const done = event({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output } });
    res.write(done.slice(0, 17)); await sleep(2); res.end(done.slice(17));
  });
  const responses = responsesFor(c, api);
  const result = await responses.create({ instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] });
  assert.deepEqual(result, { id: 'resp_1', output });
  const body = JSON.parse(api.requests[0].body);
  assert.equal(body.store, false); assert.equal(body.stream, true); assert.equal(body.max_output_tokens, 512);
  assert.equal(body.model, 'reason-fixture'); assert.equal(body.tool_choice, 'none'); assert.equal('parallel_tool_calls' in body, false, 'no parallel_tool_calls without tools');
  for (const s of ['failed', 'truncated', 'mismatch']) {
    script = s;
    assert.equal((await failure(responses.create({ instructions: 'x', input: [] }))).kind, 'protocol', s);
  }
});

test('a stalled or aborted Responses stream fails promptly; the safety identifier is keyed', async t => {
  const c = config(t);
  const api = await server(t, async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"r"}}\n\n');
    await sleep(5000); res.end();
  });
  const responses = responsesFor(c, api);
  let started = Date.now();
  const stalled = await failure(responses.create({ instructions: 'x', input: [], timeoutMs: 150 }));
  assert.equal(stalled.kind, 'transport'); assert.ok(Date.now() - started < 1500, 'bounded by the round deadline');
  const controller = new AbortController(); started = Date.now();
  setTimeout(() => controller.abort(), 50);
  await failure(responses.create({ instructions: 'x', input: [], timeoutMs: 5000, signal: controller.signal }));
  assert.ok(Date.now() - started < 1500, 'End or new speech aborts the paid request');
  const id = JSON.parse(api.requests[0].body).safety_identifier;
  const crypto = require('node:crypto');
  assert.notEqual(id, crypto.createHash('sha256').update('').digest('hex'), 'not an unsalted hash of the owner');
});

function groups(start = 0) {
  let now = start;
  return { turns: new TurnGroups({ now: () => now }), advance: ms => { now += ms; } };
}
function speak(turns, id, bytes = 4800) {
  turns.onset(id); turns.audio(id, bytes); return turns.stopped(id);
}

test('out-of-order finals cannot release a prefix; the group commits only when complete and quiet', () => {
  const { turns, advance } = groups();
  const a = speak(turns, 'A'); const b = speak(turns, 'B');
  assert.ok(turns.recognized('B', b, "don't."));
  advance(1000); assert.equal(turns.commit(), null, 'A is still recognizing');
  assert.ok(turns.recognized('A', a, 'Send it,'));
  const snap = turns.commit();
  assert.equal(snap.text, "Send it,\ndon't.");
  assert.deepEqual([...snap.utterance_ids], ['A', 'B']);
  assert.ok(Object.isFrozen(snap)); assert.ok(turns.current(snap));
});

test('quiet grace and active speech both hold commit', () => {
  const { turns, advance } = groups();
  const a = speak(turns, 'A'); turns.recognized('A', a, 'Status please.');
  assert.equal(turns.commit(), null, 'grace has not elapsed');
  advance(249); assert.equal(turns.commit(), null);
  advance(1); assert.ok(turns.commit());
});

test('failure of a later correction fails the whole group and never exposes the earlier words', () => {
  const { turns, advance } = groups();
  const a = speak(turns, 'A'); turns.recognized('A', a, 'Send it.');
  const b = speak(turns, 'B');
  assert.deepEqual(turns.fail('voice_stt_failed', 'B', b).reason, 'voice_stt_failed');
  advance(5000);
  assert.equal(turns.commit(), null);
  assert.equal(turns.recognized('A', a, 'Send it.'), false);
  // An empty final after a detected onset also fails the group.
  const c = speak(turns, 'C'); assert.equal(turns.recognized('C', c, '  '), false); advance(1000);
  assert.equal(turns.commit(), null); assert.equal(turns.group.state, 'failed');
});

test('new speech supersedes a committed snapshot; resolution starts a new group', () => {
  const { turns, advance } = groups();
  const a = speak(turns, 'A'); turns.recognized('A', a, 'Send it.'); advance(300);
  const first = turns.commit(); assert.ok(turns.current(first));
  turns.onset('B');
  assert.equal(turns.current(first), false, 'speech after commit fences the snapshot');
  turns.audio('B', 4800); const b = turns.stopped('B'); turns.recognized('B', b, "Actually, don't."); advance(300);
  const second = turns.commit();
  assert.equal(second.text, "Send it.\nActually, don't."); assert.equal(second.revision, 1);
  assert.equal(turns.resolve(first), false);
  assert.ok(turns.resolve(second));
  assert.equal(turns.current(second), false);
  const c = speak(turns, 'C'); turns.recognized('C', c, 'Hello.'); advance(300);
  const third = turns.commit(); assert.notEqual(third.group_id, second.group_id); assert.equal(third.text, 'Hello.');
});

test('a late attempt, limits and invalidation cannot finalize or commit', () => {
  const { turns, advance } = groups();
  const a = speak(turns, 'A');
  assert.equal(turns.recognized('A', 'other-attempt', 'Stale.'), false);
  turns.invalidate('voice_muted');
  assert.equal(turns.recognized('A', a, 'Late.'), false); advance(1000); assert.equal(turns.commit(), null);
  for (const id of ['1', '2', '3', '4']) speak(turns, id);
  assert.equal(turns.onset('5').reason, 'voice_group_limit');
  assert.equal(turns.group.state, 'failed');
  turns.onset('long'); assert.equal(turns.audio('long', 60 * 48000 + 2), false);
  assert.equal(turns.group.state, 'failed');
  const empty = groups().turns; empty.onset('E'); assert.equal(empty.stopped('E').reason, 'voice_capture_empty');
});

const { converse } = require('../server/speech/conversation');
const snap = Object.freeze({ id: 's1', text: 'Restart the worker.', epoch: 1 });
const fnOut = (name, args = {}) => ({ type: 'function_call', call_id: 'c_' + Math.random(), name, arguments: JSON.stringify(args) });

test('converse never runs a tool once the guard fails after a reasoning await', async () => {
  let live = true; const ran = [];
  const responses = { create: async () => { live = false; return { id: 'r', output: [fnOut('pentacle_request')] }; } };
  const result = await converse({ responses, snapshot: snap, guard: () => live, runTool: async name => { ran.push(name); return {}; } });
  assert.equal(result.state, 'superseded'); assert.deepEqual(ran, []);
});

test('converse rechecks the guard after every awaited tool before a later mutation', async () => {
  let live = true; const ran = [];
  const responses = { create: async () => ({ id: 'r', output: [fnOut('pentacle_decisions'), fnOut('pentacle_request')] }) };
  const result = await converse({ responses, snapshot: snap, guard: () => live,
    runTool: async name => { ran.push(name); if (name === 'pentacle_decisions') { await sleep(5); live = false; } return {}; } });
  assert.equal(result.state, 'superseded'); assert.deepEqual(ran, ['pentacle_decisions']);
});

test('converse stops truthfully at the time, context and session reasoning limits', async () => {
  let clock = 0;
  const slow = { create: async () => { clock += 11000; return { id: 'r', output: [fnOut('pentacle_status')] }; } };
  const timed = await converse({ responses: slow, snapshot: snap, guard: () => true, runTool: async () => ({}), now: () => clock });
  assert.equal(timed.reason, 'voice_reasoning_time_limit'); assert.equal(timed.rounds, 3);
  let calls = 0;
  const big = { create: async () => { calls++; return { id: 'r', output: [fnOut('pentacle_status')] }; } };
  const context = await converse({ responses: big, snapshot: snap, guard: () => true, limits: { contextBytes: 9000 },
    runTool: async () => ({ blob: 'x'.repeat(4000) }) });
  assert.equal(context.reason, 'voice_reasoning_context_limit'); assert.ok(calls >= 1 && calls < 6);
  const capped = await converse({ responses: big, snapshot: snap, guard: () => true, runTool: async () => ({}), count: () => false });
  assert.equal(capped.reason, 'voice_session_reasoning_limit');
});
