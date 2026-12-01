'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { RealtimeProvider } = require('../server/voice_realtime');
const { VoiceError } = require('../server/voice_config');

const KEY = 'fixture-private-key-never-return';
const CALL = 'rtc_fixture_call';
const OPTIONS = { sdp: 'v=0\no=fixture-offer', owner: 'fixture-owner@example.invalid' };
const tick = () => new Promise(resolve => setImmediate(resolve));
const answer = (headers = {}) => new Response('v=0\no=fixture-answer', { status: 201, headers: { location: '/v1/realtime/calls/' + CALL, ...headers } });
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
async function within(promise, ms = 2000) {
  let timeout;
  try { return await Promise.race([promise, new Promise((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('Fixture event timed out')), ms); })]); }
  finally { clearTimeout(timeout); }
}

async function fixture(options = {}) {
  const server = new WebSocket.WebSocketServer({ host: '127.0.0.1', port: 0,
    ...(options.rejectAttach ? { verifyClient: (_info, done) => done(false, 401, 'Fixture refused') }
      : options.stallAttach ? { verifyClient: (_info, _done) => {} } : {}) });
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const seen = [], events = [], lost = [], calls = [], created = [], delivered = deferred(), attaching = deferred();
  let peer;
  server.on('connection', socket => { peer = socket; });
  class FixtureSocket extends WebSocket {
    constructor(url, init) {
      // Production URLs stay fixed. Only this injected fixture transport rewrites
      // them to the loopback server this test owns; no paid API call is made.
      seen.push({ url, init });
      super('ws://127.0.0.1:' + server.address().port, init);
      attaching.resolve();
    }
  }
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/hangup')) return options.hangup ? options.hangup(url, init) : new Response(null, { status: 204 });
    return options.create ? options.create(url, init) : answer();
  };
  const provider = new RealtimeProvider({ key: KEY, model: 'gpt-realtime-2.1' }, { fetchImpl, WebSocketImpl: FixtureSocket });
  const start = (overrides = {}) => provider.create({ ...OPTIONS, signal: new AbortController().signal,
    onCreated: id => created.push(id), onEvent: event => { events.push(event); delivered.resolve(event); }, onLost: () => lost.push(true), ...overrides });
  const close = async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  };
  return { provider, start, close, server, calls, seen, events, lost, created, delivered: delivered.promise, attaching: attaching.promise, peer: () => peer };
}

test('real sideband fixture forwards events and server controls, then closes provider call', async () => {
  const f = await fixture(); let transport;
  try {
    transport = await f.start();
    assert.equal(transport.callId, CALL); assert.equal(transport.sdp, 'v=0\no=fixture-answer');
    assert.deepEqual(f.created, [CALL]);
    assert.equal(f.calls[0].url, 'https://api.openai.com/v1/realtime/calls');
    assert.equal(f.calls[0].init.method, 'POST'); assert.equal(f.calls[0].init.redirect, 'error');
    assert.equal(f.calls[0].init.headers.Authorization, 'Bearer ' + KEY);
    assert.match(f.calls[0].init.headers['OpenAI-Safety-Identifier'], /^[a-f0-9]{64}$/);
    assert.doesNotMatch(f.calls[0].init.headers['OpenAI-Safety-Identifier'], /fixture-owner/);
    assert.ok(f.calls[0].init.signal instanceof AbortSignal);
    assert.equal(f.calls[0].init.body.get('sdp'), OPTIONS.sdp);
    const config = JSON.parse(f.calls[0].init.body.get('session'));
    assert.equal(config.type, 'realtime'); assert.equal(config.model, 'gpt-realtime-2.1');
    assert.deepEqual(config.audio.input.turn_detection, { type: 'semantic_vad', eagerness: 'low', create_response: false, interrupt_response: true });
    assert.equal(config.audio.input.transcription.model, 'gpt-4o-transcribe');
    assert.match(config.audio.input.transcription.prompt, /negations/);
    assert.ok(config.tools.some(tool => tool.name === 'pentacle_request'));
    assert.ok(config.tools.every(tool => tool.type === 'function' && tool.parameters.additionalProperties === false));
    assert.doesNotMatch(JSON.stringify(config), new RegExp(KEY));
    assert.equal(f.seen[0].url, 'wss://api.openai.com/v1/realtime?call_id=' + CALL);
    assert.equal(f.seen[0].init.handshakeTimeout, 10000); assert.equal(f.seen[0].init.maxPayload, 256 * 1024);
    assert.equal(f.seen[0].init.headers.Authorization, 'Bearer ' + KEY);

    const event = { type: 'conversation.item.input_audio_transcription.completed', event_id: 'final-1', item_id: 'audio-1', transcript: 'Check the build. Do not push.' };
    f.peer().send(JSON.stringify(event));
    await within(f.delivered);
    assert.deepEqual(f.events, [event]);
    const received = new Promise(resolve => f.peer().once('message', data => resolve(JSON.parse(data.toString()))));
    transport.send({ type: 'response.create', response: { metadata: { voice_turn: 'server-owned-turn' } } });
    assert.deepEqual(await within(received), { type: 'response.create', response: { metadata: { voice_turn: 'server-owned-turn' } } });
    await transport.close(); await tick();
    assert.equal(f.calls.at(-1).url, 'https://api.openai.com/v1/realtime/calls/' + CALL + '/hangup');
    assert.equal(f.calls.at(-1).init.redirect, 'error'); assert.equal(f.calls.at(-1).init.method, 'POST');
    assert.equal(f.lost.length, 0, 'intentional close must not be reported as unexpected loss');
    assert.throws(() => transport.send({ type: 'response.create' }), { code: 'voice_sideband_unavailable' });
    transport = null;
  } finally { if (transport) await transport.close().catch(() => {}); await f.close(); }
});

for (const [status, code] of [[401, 'voice_provider_access_denied'], [403, 'voice_provider_access_denied'], [429, 'voice_provider_quota'], [500, 'voice_provider_unavailable']]) {
  test('provider HTTP ' + status + ' becomes a bounded redacted failure', async () => {
    const f = await fixture({ create: async () => new Response('raw upstream error includes ' + KEY, { status }) });
    try {
      await assert.rejects(f.start(), error => error instanceof VoiceError && error.code === code && !String(error).includes(KEY));
      assert.equal(f.seen.length, 0); assert.equal(f.created.length, 0);
      assert.equal(f.calls.length, 1);
    } finally { await f.close(); }
  });
}

test('redirect errors never leak upstream request details or API credentials', async () => {
  const f = await fixture({ create: async (_url, init) => { assert.equal(init.redirect, 'error'); throw new TypeError('redirect to untrusted.invalid; authorization=' + KEY); } });
  try {
    await assert.rejects(f.start(), error => error instanceof VoiceError && !String(error).includes(KEY));
    assert.equal(f.seen.length, 0); assert.equal(f.calls.length, 1);
  } finally { await f.close(); }
});

test('location authority is pinned before opening a sideband', async () => {
  const f = await fixture({ create: async () => answer({ location: 'https://untrusted.invalid/v1/realtime/calls/' + CALL }) });
  try {
    await assert.rejects(f.start(), { code: 'voice_provider_location_invalid' });
    assert.equal(f.seen.length, 0); assert.equal(f.created.length, 0);
  } finally { await f.close(); }
});

test('absolute provider Location is accepted without permitting a URL chosen by the client', async () => {
  const f = await fixture({ create: async () => answer({ location: 'https://api.openai.com/v1/realtime/calls/' + CALL }) });
  let transport;
  try { transport = await f.start(); assert.equal(transport.callId, CALL); }
  finally { if (transport) await transport.close(); await f.close(); }
});

test('declared response size limit closes a known provider call before attachment', async () => {
  const f = await fixture({ create: async () => answer({ 'content-length': String(128 * 1024 + 1) }) });
  try {
    await assert.rejects(f.start(), { code: 'voice_provider_response_limit' });
    assert.equal(f.seen.length, 0); assert.deepEqual(f.created, [CALL]);
    assert.equal(f.calls.filter(call => call.url.endsWith('/hangup')).length, 1);
  } finally { await f.close(); }
});

test('streaming response limit is enforced without trusting Content-Length', async () => {
  let cancelled = false;
  const f = await fixture({ create: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(80000)); controller.enqueue(new Uint8Array(80000)); }, cancel() { cancelled = true; },
  }), { status: 201, headers: { location: '/v1/realtime/calls/' + CALL } }) });
  try {
    await assert.rejects(f.start(), { code: 'voice_provider_response_limit' });
    assert.equal(f.seen.length, 0); assert.equal(f.calls.filter(call => call.url.endsWith('/hangup')).length, 1);
    assert.equal(cancelled, true);
  } finally { await f.close(); }
});

test('invalid SDP still cleans up the known created call', async () => {
  const f = await fixture({ create: async () => new Response('not SDP', { status: 201, headers: { location: '/v1/realtime/calls/' + CALL } }) });
  try {
    await assert.rejects(f.start(), { code: 'voice_start_cancelled' });
    assert.equal(f.seen.length, 0); assert.equal(f.calls.filter(call => call.url.endsWith('/hangup')).length, 1);
  } finally { await f.close(); }
});

test('failed real WebSocket attachment cleans up the created call', async () => {
  const f = await fixture({ rejectAttach: true });
  try {
    await assert.rejects(f.start(), { code: 'voice_sideband_unavailable' });
    assert.equal(f.seen.length, 1); assert.deepEqual(f.created, [CALL]);
    assert.equal(f.calls.filter(call => call.url.endsWith('/hangup')).length, 1);
  } finally { await f.close(); }
});

test('a persistence callback failure cannot strand a known paid provider call', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.start({ onCreated() { throw new Error('fixture database unavailable'); } }));
    assert.equal(f.seen.length, 0);
    assert.equal(f.calls.filter(call => call.url.endsWith('/hangup')).length, 1);
  } finally { await f.close(); }
});

test('cancelled creation closes the provider call before attachment', async () => {
  const abort = new AbortController();
  const f = await fixture();
  try {
    await assert.rejects(f.start({ signal: abort.signal, onCreated() { abort.abort(); } }), { code: 'voice_start_cancelled' });
    assert.equal(f.seen.length, 0); assert.equal(f.calls.filter(call => call.url.endsWith('/hangup')).length, 1);
  } finally { await f.close(); }
});

test('cancelling an in-progress real sideband handshake closes the paid call', async () => {
  const abort = new AbortController(); const f = await fixture({ stallAttach: true });
  try {
    const starting = f.start({ signal: abort.signal });
    await within(f.attaching); abort.abort();
    await assert.rejects(within(starting), { code: 'voice_start_cancelled' });
    assert.equal(f.calls.filter(call => call.url.endsWith('/hangup')).length, 1);
  } finally { await f.close(); }
});

test('malformed sideband data reports loss once and stops forwarding', async () => {
  const loss = deferred(); const f = await fixture(); let transport;
  try {
    transport = await f.start({ onLost() { f.lost.push(true); loss.resolve(); } });
    f.peer().send('{not valid JSON'); await within(loss.promise); await tick();
    assert.equal(f.events.length, 0); assert.equal(f.lost.length, 1);
    assert.throws(() => transport.send({ type: 'response.create' }), { code: 'voice_sideband_unavailable' });
  } finally { if (transport) await transport.close(); await f.close(); }
});

test('sideband payload ceiling is applied by the real WebSocket transport', async () => {
  const loss = deferred(); const f = await fixture(); let transport;
  try {
    transport = await f.start({ onLost() { f.lost.push(true); loss.resolve(); } });
    f.peer().send('a'.repeat(256 * 1024 + 1)); await within(loss.promise); await tick();
    assert.equal(f.events.length, 0); assert.equal(f.lost.length, 1);
  } finally { if (transport) await transport.close(); await f.close(); }
});

test('hangup treats already-ended calls as success and rejects other statuses without body text', async () => {
  const f = await fixture({ hangup: async () => new Response('raw upstream body ' + KEY, { status: 404 }) });
  try {
    await f.provider.hangup(CALL);
    assert.equal(f.calls.length, 1);
    await assert.rejects(f.provider.hangup('../not-a-call'), { code: 'voice_call_id_invalid' });
    assert.equal(f.calls.length, 1);
  } finally { await f.close(); }
  const denied = await fixture({ hangup: async () => new Response('raw upstream body ' + KEY, { status: 500 }) });
  try { await assert.rejects(denied.provider.hangup(CALL), error => error instanceof VoiceError && error.code === 'voice_hangup_unconfirmed' && !String(error).includes(KEY)); }
  finally { await denied.close(); }
});

test('hangup network failure is redacted even when fetch errors include private headers', async () => {
  const f = await fixture({ hangup: async () => { throw new TypeError('failed request Authorization: Bearer ' + KEY); } });
  try { await assert.rejects(f.provider.hangup(CALL), error => error instanceof VoiceError && error.code === 'voice_hangup_unconfirmed' && !String(error).includes(KEY)); }
  finally { await f.close(); }
});
