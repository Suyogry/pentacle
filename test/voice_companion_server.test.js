'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { VoiceCompanion } = require('../server/voice_companion');
const { VoiceStore } = require('../server/voice_store');
const { createVoiceRoutes } = require('../server/voice_routes');
const { createAuth } = require('../server');
const { readVoiceConfig } = require('../server/voice_config');
const { RealtimeProvider } = require('../server/voice_realtime');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-voice-'));
  let now = Date.now();
  const config = { enabled: true, origin: 'http://127.0.0.1:7795', authority: '127.0.0.1:7795',
    assistant: 'home:assistant', stateDir: directory, model: 'gpt-realtime-2.1', key: 'fake-provider-key',
    maxSessionMs: 1800000, idleMs: 300000, transcriptTimeoutMs: 12000, maxActive: 2 };
  const messages = [], commands = [], providerEvents = [], transports = [];
  let questions = [];
  const chat = { connected: true,
    snapshot: () => ({ sessions: [{ stream_id: 'home:assistant', session_kind: 'assistant_composite', status: 'open' }], work_lanes: { lanes: [] } }),
    sendMessage: async input => { messages.push(input); return { action_committed: true, delivery: 'landed' }; },
    getSendReceipt: async () => ({ found: true, receipts: [{ state: 'landed' }] }),
    sendCommand: async payload => {
      commands.push(payload);
      if (payload.type === 'prompt.list') return { questions };
      if (payload.type === 'prompt.status') return { question: questions.find(q => q.question_id === payload.question_id) };
      return { type: 'prompt.answer.ok', ok: true };
    }, ...overrides.chat };
  const provider = { hangup: async () => {}, create: async options => {
    options.onCreated('rtc_fixture_' + transports.length);
    const transport = { sdp: 'v=0\r\nfixture-answer', sent: [], retired: [], closed: 0,
      retireResponse(eventId) { this.retired.push(eventId); },
      send(event) { this.sent.push(event); providerEvents.push(event); }, close: async function () { this.closed++; } };
    transports.push(transport); transport.emit = event => options.onEvent({ event_id: crypto.randomUUID(), ...event });
    return transport;
  }, ...overrides.provider };
  const store = new VoiceStore(directory, { now: () => now });
  const service = new VoiceCompanion({ config, chat, store, provider, now: () => now });
  t.after(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { service, config, store, chat, messages, commands, provider, providerEvents, transports,
    questions: value => { questions = value; }, advance: n => { now += n; },
    start: owner => service.create(owner || 'owner', { request_id: crypto.randomUUID(), sdp: 'v=0\r\noffer' }) };
}
function input(transport, id, text, previous = null, finalFirst = false) {
  transport.emit({ type: 'input_audio_buffer.speech_started', item_id: id });
  transport.emit({ type: 'input_audio_buffer.speech_stopped', item_id: id });
  const committed = { type: 'input_audio_buffer.committed', item_id: id, previous_item_id: previous };
  const final = { type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text };
  for (const event of finalFirst ? [final, committed] : [committed, final]) transport.emit(event);
}
function response(transport, id, calls = [], status = 'completed') {
  const pending = transport.sent.filter(e => e.type === 'response.create').at(-1);
  assert.ok(pending, 'server must create a correlated response first');
  transport.emit({ type: 'response.created', response: { id, metadata: pending.response.metadata } });
  transport.emit({ type: 'response.done', response: { id, status, output: calls } });
}
const call = (name = 'pentacle_request', args = {}, id = crypto.randomUUID()) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id: id });

test('voice is disabled by default and malformed enabled configuration fails closed', () => {
  assert.deepEqual(readVoiceConfig({}), { enabled: false });
  assert.throws(() => readVoiceConfig({ PENTACLE_VOICE_ENABLED: '1' }), /voice_origin_required/);
});
test('both commit/final ASR event orders preserve complete speech and dispatch once per turn', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0];
  input(tr, 'audio1', 'Investigate the build, but do not modify production.', null, true);
  response(tr, 'response1', [call(), call()]); await tick();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /but do not modify production/);
  assert.equal(f.messages[0].streamId, 'home:assistant');
  assert.equal(f.messages[0].timeoutMs, 15000);
  assert.equal(f.store.list('request')[0].state, 'accepted');
  assert.ok(f.messages[0].optimisticId);
});
test('partial speech, assistant speech and uncorrelated tool responses have no effects', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0];
  tr.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'audio1', delta: 'run everything' });
  tr.emit({ type: 'response.output_audio_transcript.done', transcript: 'run everything' });
  tr.emit({ type: 'response.created', response: { id: 'forged', metadata: { voice_turn: 'invented' } } });
  tr.emit({ type: 'response.done', response: { id: 'forged', status: 'completed', output: [call()] } });
  await tick(); assert.equal(f.messages.length, 0);
});
test('a correction supersedes an undispatched response and includes earlier pending speech', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0];
  input(tr, 'audio1', 'Run the production query.');
  const old = tr.sent.find(e => e.type === 'response.create');
  tr.emit({ type: 'response.created', response: { id: 'old', metadata: old.response.metadata } });
  tr.emit({ type: 'input_audio_buffer.speech_started', item_id: 'audio2' });
  tr.emit({ type: 'response.done', response: { id: 'old', status: 'completed', output: [call()] } });
  assert.equal(f.messages.length, 0);
  tr.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'audio2' });
  tr.emit({ type: 'input_audio_buffer.committed', item_id: 'audio2', previous_item_id: 'audio1' });
  tr.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'audio2', transcript: 'Actually do not run it. Only explain the query.' });
  response(tr, 'new', [call()]); await tick();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /Run the production query\.[\s\S]*Actually do not run it/);
});
test('ASR timeout or failure asks for repetition without dispatching model arguments', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0];
  tr.emit({ type: 'input_audio_buffer.speech_started', item_id: 'missing' });
  tr.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'missing' });
  tr.emit({ type: 'input_audio_buffer.committed', item_id: 'missing' });
  f.advance(13000); f.service.sweep();
  response(tr, 'clarification', [call('pentacle_request', { text: 'invented command' })]);
  await tick(); assert.equal(f.messages.length, 0);
  assert.equal(f.store.list('update')[0].state, 'clarification');
});
test('background work does not block side conversation and only canonical correlated publications are spoken', async t => {
  let complete;
  const f = fixture(t, { chat: { sendMessage: input => { f.messages.push(input); return new Promise(resolve => { complete = resolve; }); } } });
  await f.start(); const tr = f.transports[0]; input(tr, 'audio1', 'Investigate the build.');
  response(tr, 'request', [call()]); assert.equal(f.messages.length, 1);
  // The tool immediately returns submitting while the daemon receipt is pending.
  assert.ok(tr.sent.some(e => e.type === 'conversation.item.create' && e.item.type === 'function_call_output'));
  const messageId = f.messages[0].optimisticId;
  f.service.onDaemonFrame({ type: 'chat.event', event: { stream_id: 'home:assistant', kind: 'ASSIST_TEXT', text: 'untrusted', message_id: 'publication:fake', reply_to_message_id: messageId } });
  assert.equal(f.store.list('update').length, 0);
  f.service.onDaemonFrame({ type: 'chat.event', event: { stream_id: 'home:assistant', kind: 'ASSIST_TEXT', text: 'The cause was identified.',
    message_id: 'publication:valid', reply_to_message_id: messageId, publish_kind: 'result', raw: { assistant_composite: true } } });
  assert.equal(f.store.list('update')[0].state, 'outcome_reported');
  complete({ action_committed: true, delivery: 'landed' }); await tick();
});
test('uncertain send is reconciled by receipt without any automatic resend', async t => {
  const f = fixture(t, { chat: { sendMessage: async data => { f.messages.push(data); throw new Error('timeout'); } } });
  const session = await f.start(); const tr = f.transports[0]; input(tr, 'audio1', 'Run the approved analysis.'); response(tr, 'r', [call()]);
  await tick(); assert.equal(f.store.list('request')[0].state, 'uncertain');
  await f.service.reconcile('owner', session.conversation_id);
  assert.equal(f.store.list('request')[0].state, 'accepted'); assert.equal(f.messages.length, 1);
});
test('session ownership, explicit close and audio stop preserve backend tasks', async t => {
  const f = fixture(t); const s = await f.start();
  assert.throws(() => f.service.read(s.session_id, 'other'), /voice_session_unavailable/);
  assert.throws(() => f.service.stopSpeaking(s.session_id, 'other'), /voice_session_unavailable/);
  assert.deepEqual(f.service.stopSpeaking(s.session_id, 'owner'), { state: 'speech_stopped', work_continues: true, playback_epoch: 1 });
  assert.equal((await f.service.closeSession(s.session_id, 'owner')).state, 'closed');
  assert.equal(f.transports[0].closed, 1); assert.equal(f.messages.length, 0);
});
test('decision answers require current readback, subsequent speech and matching immutable question', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0]; const r = [...f.service.live.values()][0];
  const q = { question_id: 'q1', state: 'open', producer_stream_id: 'home:worker', producer_generation: 'generation1',
    envelope: { title: 'Read query?', body: 'Allow this read-only query once?', response_mode: 'free_text', options: [] } };
  f.questions([q]); input(tr, 'audio1', 'What decision do you need?');
  response(tr, 'ask', [call('pentacle_present_decision', { question_id: 'q1' })]); await tick();
  assert.ok(r.decision); assert.equal(r.decision.readback_finished, false);
  input(tr, 'audio2', 'Yes, allow that read-only query once.', 'audio1');
  await assert.rejects(f.service.answerDecision(r, { text: 'yes', epoch: r.epoch, id: 'direct' }, r.decision.decision_id), /voice_decision_not_armed/);
  // Changed question content invalidates even an otherwise presented decision.
  r.decision.readback_finished = true; r.decision.presented_epoch = 0;
  f.questions([{ ...q, envelope: { ...q.envelope, body: 'Allow writes to production?' } }]);
  await assert.rejects(f.service.answerDecision(r, { text: 'yes', epoch: r.epoch, id: 'direct' }, r.decision.decision_id), /voice_decision_changed/);
  assert.equal(f.commands.filter(c => c.type === 'prompt.answer').length, 0);
});
test('composite question answers use canonical chat; lifecycle consent is never exposed', async t => {
  const f = fixture(t); await f.start(); const r = [...f.service.live.values()][0];
  const q = { question_id: 'q2', state: 'open', producer_stream_id: 'home:assistant',
    envelope: { title: 'Scope?', body: 'Backend only?', _assistant_composite_question_proxy: true, options: [] } };
  f.questions([q]); r.epoch = 1;
  const d = await f.service.presentDecision(r, { epoch: 1 }, 'q2');
  r.decision.readback_finished = true; r.epoch = 2;
  await f.service.answerDecision(r, { id: 'turn2', epoch: 2, text: 'Yes, backend only.' }, d.decision_id); await tick();
  assert.equal(f.messages[0].replyToQuestionId, 'q2'); assert.equal(f.messages[0].text, 'Yes, backend only.');
  assert.equal(f.commands.filter(c => /consent|grant|prompt.answer/.test(c.type)).length, 0);
});
test('private SQLite records survive restart, reject a second owner and mark live sessions interrupted', async t => {
  const f = fixture(t); const s = await f.start();
  assert.throws(() => new VoiceStore(f.config.stateDir), /voice_state_already_owned/);
  const own = f.store.get('session', s.session_id);
  f.store.put('session', own.id, own.owner, { ...own, state: 'listening' });
  f.store.close();
  const restored = new VoiceStore(f.config.stateDir);
  assert.equal(restored.get('session', s.session_id).state, 'interrupted');
  assert.equal(fs.statSync(path.join(f.config.stateDir, 'voice.sqlite')).mode & 0o777, 0o600);
  f.service.store = restored;
});

test('HTTP authentication, pinned Host/Origin and body limits refuse before provider effects', async t => {
  const f = fixture(t);
  let routes;
  const server = http.createServer((req, res) => { void routes.handle(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  f.config.origin = 'http://127.0.0.1:' + server.address().port;
  f.config.authority = new URL(f.config.origin).host;
  const auth = createAuth('fixture-web-secret');
  routes = createVoiceRoutes({ auth, chat: f.chat, config: f.config, service: f.service });
  const cookie = auth.setCookieHeader().split(';')[0];
  const url = f.config.origin + '/api/voice/v1';
  const offer = { request_id: crypto.randomUUID(), sdp: 'v=0\r\nfixture' };
  const post = (headers, data = offer) => fetch(url + '/sessions', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data) });
  const rawPost = headers => new Promise((resolve, reject) => {
    const request = http.request(url + '/sessions', { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject); request.end(JSON.stringify(offer));
  });
  assert.equal((await post({ origin: f.config.origin })).status, 401);
  assert.equal((await post({ cookie, origin: 'https://unexpected.example' })).status, 403);
  assert.equal((await post({ cookie })).status, 403);
  // fetch normalizes Host; use a raw HTTP request to test the wire boundary.
  assert.equal(await rawPost({ cookie, origin: f.config.origin, host: 'unexpected.example' }), 403);
  assert.equal((await post({ cookie, origin: f.config.origin, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post({ cookie, origin: f.config.origin }, { ...offer, sdp: 'x'.repeat(140000) })).status, 413);
  assert.equal(f.transports.length, 0);
  const good = await post({ cookie, origin: f.config.origin });
  assert.equal(good.status, 201); const result = await good.json();
  assert.match(result.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(result.sdp, 'v=0\r\nfixture-answer');
  assert.equal(JSON.stringify(result).includes('fake-provider-key'), false);
  assert.equal((await post({ cookie, origin: f.config.origin })).status, 201);
  assert.equal(f.transports.length, 1, 'repeated create reuses the exact session');
  const native = await fetch(url + '/status', { headers: { 'x-pentacle-client': 'native', authorization: 'Bearer fixture-web-secret' } });
  assert.equal(native.status, 200);
  assert.equal((await fetch(url + '/status', { headers: { 'x-pentacle-client': 'native', authorization: 'Bearer fixture-web-secret', origin: f.config.origin } })).status, 403);
  const browserGet = await fetch(url + '/status', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
  assert.equal(browserGet.status, 200);
  const end = { request_id: crypto.randomUUID() };
  const endUrl = url + '/sessions/' + result.session_id + '/close';
  for (let i = 0; i < 2; i++) assert.equal((await fetch(endUrl, { method: 'POST', headers: { cookie, origin: f.config.origin,
    'content-type': 'application/json' }, body: JSON.stringify(end) })).status, 200);
  assert.equal(f.transports[0].closed, 1);
});

test('decision readback requires complete scope, finished playout and a later explicit answer', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0]; const r = [...f.service.live.values()][0];
  f.questions([{ question_id: 'q3', state: 'open', producer_stream_id: 'home:worker', envelope: {
    title: 'Query permission', body: 'Allow a read-only query once?', options: [], response_mode: 'free_text' } }]);
  input(tr, 'audio1', 'What permission is needed?');
  response(tr, 'ask', [call('pentacle_present_decision', { question_id: 'q3' })]); await tick();
  const notice = tr.sent.filter(e => e.type === 'response.create').at(-1);
  tr.emit({ type: 'response.created', response: { id: 'readback', metadata: notice.response.metadata } });
  tr.emit({ type: 'response.output_audio_transcript.done', response_id: 'readback', transcript: 'Query permission. Allow a query?' });
  tr.emit({ type: 'output_audio_buffer.stopped', response_id: 'readback' });
  assert.equal(r.decision.readback_finished, false, 'omitted read-only/once restriction must not arm');
  tr.emit({ type: 'response.output_audio_transcript.done', response_id: 'readback', transcript: 'Query permission. Allow a read-only query once? Please say your decision.' });
  assert.equal(r.decision.readback_finished, true);
  tr.emit({ type: 'response.done', response: { id: 'readback', status: 'completed', output: [] } });
  input(tr, 'audio2', 'Yes, allow that read-only query once.', 'audio1');
  response(tr, 'answer', [call('pentacle_answer_decision', { decision_id: r.decision.decision_id })]); await tick();
  assert.deepEqual(f.commands.filter(c => c.type === 'prompt.answer').map(c => ({ question_id: c.question_id, text: c.text })),
    [{ question_id: 'q3', text: 'Yes, allow that read-only query once.' }]);
  assert.equal(f.store.list('request')[0].state, 'answer_accepted');
});

test('failed or interrupted readback and vague answers cannot authorize a pending question', async t => {
  const f = fixture(t); await f.start(); const r = [...f.service.live.values()][0];
  f.questions([{ question_id: 'q4', state: 'open', envelope: { title: 'Query?', body: 'Run the query once?', options: [] } }]);
  r.epoch = 1; const decision = await f.service.presentDecision(r, { epoch: 1 }, 'q4');
  r.decision.output_finished = true; r.decision.spoken_text = 'Query? Run the query once? Please say your decision.'; r.decision.readback_interrupted = true;
  f.service.armDecision(r); assert.equal(r.decision.readback_finished, false);
  r.decision.readback_interrupted = false; f.service.armDecision(r); r.epoch = 2;
  await assert.rejects(f.service.answerDecision(r, { id: 'vague', epoch: 2, text: 'Maybe, I am not sure.' }, decision.decision_id), /voice_decision_answer_uncertain/);
  assert.equal(f.commands.filter(c => c.type === 'prompt.answer').length, 0);
});

test('local speech requires verified audio evidence rather than output script or remote audio events', async t => {
  const f = fixture(t); f.config.speechBackend = 'vibevoice';
  await f.start(); const tr = f.transports[0]; const r = [...f.service.live.values()][0];
  f.questions([{ question_id: 'local-q', state: 'open', envelope: { title: 'Query?', body: 'Run the query once?', options: [] } }]);
  r.epoch = 1; await f.service.presentDecision(r, { epoch: 1 }, 'local-q');
  r.decision.readback_response = 'readback';
  const transcript = r.decision.spoken_prompt;
  tr.emit({ type: 'response.output_text.done', response_id: 'readback', text: transcript });
  tr.emit({ type: 'output_audio_buffer.stopped', response_id: 'readback' });
  assert.equal(r.decision.readback_finished, false);
  tr.emit({ type: 'response.output_audio_transcript.done', response_id: 'readback', transcript });
  assert.equal(r.decision.readback_finished, false);
  tr.emit({ type: 'voice.output_audio_transcript.verified', response_id: 'readback', transcript });
  assert.equal(r.decision.readback_finished, true);
});

test('follow-up keeps the selected voice task across side conversations and rejects foreign references', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0];
  const drain = async () => {
    for (let n = 0; n < 10 && [...f.service.live.values()][0].pending; n++) { response(tr, 'notice' + crypto.randomUUID(), []); await tick(); }
    assert.equal([...f.service.live.values()][0].pending, null);
  };
  input(tr, 'task', 'Investigate the build.'); response(tr, 'first', [call()]); await tick();
  const original = f.messages[0];
  // Finish the submitting acknowledgment, then a general side conversation.
  await drain();
  input(tr, 'side', 'What is a compiler?', 'task'); response(tr, 'explanation', []);
  input(tr, 'follow', 'Actually only investigate the backend.', 'side');
  response(tr, 'amend', [call('pentacle_follow_up', { request_id: original.requestId })]); await tick();
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].replyToMessageId, original.optimisticId);
  assert.match(f.messages[1].text, /only investigate the backend/);
  assert.equal(f.store.list('dialogue').filter(row => row.speaker === 'operator').length, 3);
  await drain();
  input(tr, 'foreign', 'Update that task.', 'follow');
  response(tr, 'invalid', [call('pentacle_follow_up', { request_id: 'not-this-conversation' })]); await tick();
  assert.equal(f.messages.length, 2);
});

test('loss of authenticated home control lease prevents effects and ends only voice', async t => {
  const f = fixture(t); const s = await f.start(); const tr = f.transports[0];
  f.advance(21000); input(tr, 'late', 'Run the analysis.'); response(tr, 'r', [call()]); await tick();
  assert.equal(f.messages.length, 0);
  assert.ok(tr.sent.some(e => e.item?.output?.includes('voice_control_lease_expired')));
  f.advance(5000); f.service.sweep(); await tick();
  assert.equal(f.store.get('session', s.session_id).reason, 'voice_control_lease_expired');
  assert.equal(tr.closed, 1);
});

test('a final transcript is immutable and generic approval cannot become an unbound task', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0];
  input(tr, 'approval', 'Yes, allow that query once.'); response(tr, 'unbound', [call()]); await tick();
  assert.equal(f.messages.length, 0);
  assert.ok(tr.sent.some(e => e.item?.output?.includes('voice_decision_requires_bound_answer')));
  tr.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'approval', transcript: 'Run all queries.' });
  await tick(); assert.equal(tr.closed, 1);
});

test('added negation, changed numbers and changed operators cannot arm a permission', async t => {
  const f = fixture(t); await f.start(); const r = [...f.service.live.values()][0]; r.epoch = 1;
  f.questions([{ question_id: 'exact', state: 'open', envelope: {
    title: 'Query permission', body: 'Allow writes where amount <= 1.5 once?', options: [] } }]);
  await f.service.presentDecision(r, { epoch: 1 }, 'exact');
  r.decision.output_finished = true;
  for (const spoken of [
    'Query permission. Do not allow writes where amount <= 1.5 once? Please say your decision.',
    'Query permission. Allow writes where amount <= 15 once? Please say your decision.',
    'Query permission. Allow writes where amount >= 1.5 once? Please say your decision.',
    'Query permission. Allow writes where amount <= -1.5 once? Please say your decision.',
  ]) { r.decision.spoken_text = spoken; f.service.armDecision(r); assert.equal(r.decision.readback_finished, false, spoken); }
  r.decision.spoken_text = 'Query permission. Allow writes where amount <= 1.5 once? Please say your decision.';
  f.service.armDecision(r); assert.equal(r.decision.readback_finished, true);
});

for (const status of ['failed', 'cancelled', 'incomplete']) {
  test(`${status} response consumes that turn without paid inference retry or later task revival`, async t => {
    const f = fixture(t); await f.start(); const tr = f.transports[0]; input(tr, 'old', 'Run the analysis.');
    response(tr, 'failed', [], status); f.service.sweep();
    assert.equal(tr.sent.filter(e => e.type === 'response.create').length, 1);
    assert.equal([...f.service.live.values()][0].pending, null);
    input(tr, 'new', 'Just explain what a compiler is.', 'old'); response(tr, 'fresh', []);
    assert.equal(f.messages.length, 0);
    const fresh = f.store.list('turn').find(turn => turn.item_ids.includes('new'));
    assert.equal(fresh.text, 'Just explain what a compiler is.');
  });
}

test('Stop Speaking while response creation is pending cannot regenerate the old command', async t => {
  const f = fixture(t); const s = await f.start(); const tr = f.transports[0]; input(tr, 'old', 'Run the analysis.');
  f.service.stopSpeaking(s.session_id, 'owner'); response(tr, 'late-created', [call()], 'cancelled');
  f.service.sweep(); assert.equal(f.messages.length, 0);
  assert.equal(tr.sent.filter(e => e.type === 'response.create').length, 1);
});

test('response creation rejection is correlated, recorded, and permits a fresh utterance only', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0]; input(tr, 'old', 'Run the analysis.');
  const first = tr.sent.find(e => e.type === 'response.create');
  tr.emit({ type: 'error', error: { event_id: first.event_id, code: 'invalid_request_error' } });
  assert.equal([...f.service.live.values()][0].pending, null);
  assert.equal(f.store.get('response', first.event_id).state, 'response_rejected');
  assert.deepEqual(tr.retired, [first.event_id]);
  assert.equal(tr.sent.filter(e => e.type === 'response.create').length, 1);
  input(tr, 'new', 'Explain the analysis instead.', 'old'); response(tr, 'fresh', []);
  assert.equal(f.messages.length, 0);
});

test('unacknowledged response creation times out once and late responses cannot dispatch', async t => {
  const f = fixture(t); await f.start(); const tr = f.transports[0]; input(tr, 'old', 'Run the analysis.');
  const first = tr.sent.find(e => e.type === 'response.create');
  f.advance(11000); f.service.sweep();
  assert.equal([...f.service.live.values()][0].pending, null);
  assert.equal(f.store.get('response', first.event_id).state, 'response_start_timeout');
  assert.deepEqual(tr.retired, [first.event_id]);
  tr.emit({ type: 'response.created', response: { id: 'late', metadata: first.response.metadata } });
  tr.emit({ type: 'response.done', response: { id: 'late', status: 'completed', output: [call()] } });
  assert.equal(f.messages.length, 0);
  assert.equal(tr.sent.filter(e => e.type === 'response.create').length, 1);
});

test('Stop Speaking fences old audio and queued notices until a new committed user turn', async t => {
  const f = fixture(t); const s = await f.start(); const tr = f.transports[0]; const r = [...f.service.live.values()][0];
  input(tr, 'old', 'Explain the task.'); const original = tr.sent.find(e => e.type === 'response.create');
  assert.equal(original.response.metadata.voice_playback_epoch, '0');
  assert.equal(f.service.stopSpeaking(s.session_id, 'owner').playback_epoch, 1);
  response(tr, 'old-response', [], 'cancelled');
  f.service.queueNotice(r, 'A task update arrived.');
  assert.equal(tr.sent.filter(e => e.type === 'response.create').length, 1);
  input(tr, 'new', 'What was the result?', 'old');
  const fresh = tr.sent.filter(e => e.type === 'response.create').at(-1);
  assert.equal(fresh.response.metadata.voice_playback_epoch, '1');
  assert.notEqual(fresh.response.metadata.voice_turn, original.response.metadata.voice_turn);
});

test('slow bounded provider setup starts the authenticated control lease only when the offer is ready', async t => {
  const f = fixture(t); let resume;
  const original = f.provider.create;
  f.provider.create = async options => { await new Promise(resolve => { resume = resolve; }); return original(options); };
  const start = f.start(); f.advance(26000); f.service.sweep();
  assert.equal([...f.service.live.values()][0].closing, false);
  resume(); const s = await start;
  assert.equal(f.service.read(s.session_id, 'owner').state, 'listening');
});

test('an acknowledged response that never finishes is bounded without replaying old speech', async t => {
  const f = fixture(t); const s = await f.start(); const tr = f.transports[0]; input(tr, 'old', 'Run the analysis.');
  const request = tr.sent.find(e => e.type === 'response.create');
  tr.emit({ type: 'response.created', response: { id: 'stalled', metadata: request.response.metadata } });
  for (let n = 0; n < 3; n++) { f.advance(16000); f.service.read(s.session_id, 'owner'); }
  f.service.sweep();
  assert.equal(f.store.get('response', request.event_id).state, 'response_finish_timeout');
  assert.equal(tr.sent.filter(e => e.type === 'response.create').length, 1);
  assert.equal(f.messages.length, 0);
});
