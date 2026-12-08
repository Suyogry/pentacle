'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createController, mount } = require('../server/voice-client/client');

const SESSION = '11111111-1111-4111-8111-111111111111';
const CONVERSATION = '22222222-2222-4222-8222-222222222222';
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
class Emitter {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn) { const listeners = this.listeners.get(type) || new Set(); listeners.add(fn); this.listeners.set(type, listeners); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatch(type, event = {}) { for (const fn of [...(this.listeners.get(type) || [])]) fn(event); }
}
function harness(options = {}) {
  let serial = 0, timerSerial = 0, micCalls = 0, playbackEpoch = 0;
  const timers = new Map(), requests = [], states = [], transcripts = [], updates = [], pcs = [];
  const storage = new Map();
  const track = Object.assign(new Emitter(), { kind: 'audio', enabled: true, stopCount: 0, stop() { this.stopCount++; } });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const audio = { srcObject: null, muted: false, playCount: 0, pauseCount: 0, async play() { this.playCount++; if (options.playFailure) throw new Error('autoplay blocked'); }, pause() { this.pauseCount++; } };
  const routes = new Map();
  class Peer extends Emitter {
    constructor() { super(); pcs.push(this); this.connectionState = 'new'; this.iceGatheringState = options.icePending ? 'gathering' : 'complete'; this.channel = new Emitter(); this.channel.close = () => { this.channel.closed = true; this.channel.dispatch('close'); }; this.channel.send = () => { throw new Error('Client must never send provider control events'); }; this.addedTracks = []; this.closeCount = 0; this.remoteDescriptions = []; }
    addTrack(value) { this.addedTracks.push(value); }
    createDataChannel(label) { this.channelLabel = label; return this.channel; }
    async createOffer() { return { type: 'offer', sdp: 'v=0\no=client' }; }
    async setLocalDescription(description) { this.localDescription = description; }
    async setRemoteDescription(description) { this.remoteDescriptions.push(description); this.connectionState = 'connected'; this.dispatch('connectionstatechange'); this.channel.dispatch('message', { data: JSON.stringify({ type: 'session.created' }) }); }
    close() { this.closeCount++; this.connectionState = 'closed'; this.dispatch('connectionstatechange'); }
  }
  const env = {
    isSecureContext: true, crypto: { randomUUID: () => '33333333-3333-4333-8333-' + String(++serial).padStart(12, '0') },
    navigator: { mediaDevices: { getUserMedia: async () => { micCalls++; return options.media ? options.media() : stream; } },
      ...(options.wakeLock ? { wakeLock: options.wakeLock } : {}) },
    RTCPeerConnection: Peer, MediaStream: class {},
  };
  const fetch = async (url, init) => {
    requests.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const route = routes.get(url); if (route) return route(init);
    if (url.endsWith('/status')) return response({ protocol: 1, enabled: true, ready: true, backend_connected: true, assistant_available: true });
    if (url === '/api/voice/v1/sessions') return response({ protocol: 1, session_id: SESSION, conversation_id: CONVERSATION, sdp: 'v=0\no=server', expires_at: '2026-12-01T12:00:00Z' });
    if (url.endsWith('/stop-speaking')) return response({ ok: true, playback_epoch: ++playbackEpoch });
    if (url.endsWith('/close')) return response({ ok: true });
    return response({ state: 'listening', backend_connected: true, updates: [] });
  };
  const controller = createController({ env, fetch, audio, setTimeout: (fn, ms) => { const key = ++timerSerial; timers.set(key, { fn, ms }); return key; }, clearTimeout: key => timers.delete(key), storage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }, onState: state => states.push(state), onTranscript: value => transcripts.push(value), onUpdates: value => updates.push(value) });
  async function tick(ms) { const due = [...timers].filter(([, item]) => item.ms === ms); for (const [key, item] of due) { if (timers.delete(key)) item.fn(); } await flush(); }
  return { controller, env, routes, audio, track, stream, timers, requests, states, transcripts, updates, pcs, storage, tick, micCalls: () => micCalls };
}
function responseCreated(h, playbackEpoch) {
  h.pcs[0].channel.dispatch('message', { data: JSON.stringify({ type: 'response.created', response: { metadata: { voice_playback_epoch: playbackEpoch } } }) });
}

test('with local speech the disclosure says so instead of naming a cloud speech provider', async () => {
  const h = harness();
  h.routes.set('/api/voice/v1/status', async () => response({ protocol: 1, enabled: true, ready: true, backend_connected: true,
    assistant_available: true, listening: { route: 'local' }, speaking: { route: 'local', ai_generated: true } }));
  await h.controller.check();
  assert.match(h.controller.state().notice, /AI-generated voice/);
  assert.match(h.controller.state().notice, /your own speech service/);
  assert.doesNotMatch(h.controller.state().notice, /cloud provider/);
  h.routes.set('/api/voice/v1/status', async () => response({ protocol: 1, enabled: true, ready: true, backend_connected: true,
    assistant_available: true, listening: { route: 'cloud' }, speaking: { route: 'local', ai_generated: true } }));
  await h.controller.check();
  assert.match(h.controller.state().notice, /cloud provider/, 'any cloud route keeps the cloud disclosure');
  h.controller.destroy();
});

test('checking setup never opens a microphone or creates a provider session', async () => {
  const h = harness();
  await h.controller.check();
  assert.equal(h.controller.state().phase, 'ready');
  assert.equal(h.micCalls(), 0);
  assert.equal(h.pcs.length, 0);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].init.credentials, 'same-origin');
  assert.equal(h.requests[0].init.mode, 'same-origin');
  assert.equal(h.requests[0].init.redirect, 'error');
  assert.equal(h.timers.size, 0);
  h.controller.destroy();
});

test('ready status discloses the AI-generated voice and cloud processing before any microphone use', async () => {
  const h = harness();
  h.routes.set('/api/voice/v1/status', async () => response({ protocol: 1, enabled: true, ready: true, backend_connected: true,
    assistant_available: true, speaking: { route: 'cloud', ai_generated: true } }));
  await h.controller.check();
  assert.equal(h.controller.state().phase, 'ready');
  assert.match(h.controller.state().notice, /AI-generated voice/);
  assert.match(h.controller.state().notice, /cloud provider/);
  assert.equal(h.micCalls(), 0);
  h.routes.set('/api/voice/v1/status', async () => response({ protocol: 1, enabled: true, ready: false, reason: 'voice_media_unavailable' }));
  await h.controller.check();
  assert.match(h.controller.state().error, /media worker/);
  h.controller.destroy();
});

test('disabled and unauthenticated status fail closed with actionable guidance', async () => {
  const h = harness();
  h.routes.set('/api/voice/v1/status', async () => response({ protocol: 1, enabled: false, ready: false, reason: 'disabled' }));
  await h.controller.check(); await h.controller.start();
  assert.equal(h.controller.state().phase, 'setup');
  assert.match(h.controller.state().error, /disabled/);
  assert.equal(h.micCalls(), 0);
  h.routes.set('/api/voice/v1/status', async () => response({ error: 'secret-looking raw server error' }, 401));
  await h.controller.check();
  assert.match(h.controller.state().error, /sign-in has expired/);
  assert.doesNotMatch(h.controller.state().error, /secret-looking/);
  h.controller.destroy();
});

test('explicit start owns one microphone and server session; client never controls tools', async () => {
  const h = harness(); await h.controller.check(); await h.controller.start();
  assert.equal(h.micCalls(), 1); assert.equal(h.pcs.length, 1);
  assert.equal(h.controller.state().phase, 'listening');
  assert.equal(h.controller.state().microphone, 'on');
  assert.equal(h.pcs[0].channelLabel, 'oai-events');
  assert.equal(h.requests.filter(item => item.url === '/api/voice/v1/sessions').length, 1);
  const created = h.requests.find(item => item.url === '/api/voice/v1/sessions');
  assert.deepEqual(Object.keys(created.body).sort(), ['request_id', 'sdp']);
  for (const data of ['not json', JSON.stringify({ type: 'response.function_call_arguments.done', name: 'shell', arguments: '{"command":"bad"}' }), JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'a' })]) h.pcs[0].channel.dispatch('message', { data });
  assert.equal(h.requests.filter(item => item.init.method === 'POST').length, 1);
  await h.controller.start(); assert.equal(h.micCalls(), 1);
  await h.controller.end();
  assert.equal(h.track.stopCount, 1); assert.equal(h.track.enabled, false);
  assert.equal(h.pcs[0].closeCount, 1); assert.equal(h.timers.size, 0);
  assert.equal(h.controller.state().phase, 'closed');
  assert.match(h.controller.state().notice, /Work already accepted/);
  assert.ok(h.requests.some(item => item.url.endsWith('/close')));
});

test('ending during a permission prompt stops a late microphone without attaching it', async () => {
  const permission = deferred(); const h = harness({ media: () => permission.promise });
  await h.controller.check(); const starting = h.controller.start(); await flush();
  await h.controller.end();
  permission.resolve(h.stream); await starting;
  assert.equal(h.track.stopCount, 1); assert.equal(h.pcs.length, 0);
  assert.equal(h.requests.filter(item => item.init.method === 'POST').length, 0);
  assert.equal(h.controller.state().microphone, 'off'); assert.equal(h.timers.size, 0);
});

test('ending while a session response body is pending closes a late-known session', async () => {
  const json = deferred(); const h = harness();
  h.routes.set('/api/voice/v1/sessions', async () => ({ ok: true, status: 201, json: () => json.promise }));
  await h.controller.check(); const starting = h.controller.start(); await flush();
  await h.controller.end();
  json.resolve({ protocol: 1, session_id: SESSION, conversation_id: CONVERSATION, sdp: 'v=0\no=late' }); await starting;
  assert.equal(h.pcs[0].remoteDescriptions.length, 0); assert.equal(h.track.stopCount, 1);
  assert.ok(h.requests.some(item => item.url.endsWith('/' + SESSION + '/close')));
  assert.equal(h.controller.state().phase, 'closed'); assert.equal(h.timers.size, 0);
});

test('failed session creation cleans tracks without blindly retrying the request', async () => {
  const h = harness(); h.routes.set('/api/voice/v1/sessions', async () => { throw new TypeError('socket lost'); });
  await h.controller.check(); await h.controller.start();
  assert.equal(h.controller.state().phase, 'error'); assert.equal(h.controller.state().microphone, 'off');
  assert.equal(h.requests.filter(item => item.url === '/api/voice/v1/sessions').length, 1);
  assert.equal(h.track.stopCount, 1); assert.equal(h.pcs[0].closeCount, 1); assert.equal(h.timers.size, 0);
});

test('malformed SDP still closes an otherwise valid server session identity', async () => {
  const h = harness();
  h.routes.set('/api/voice/v1/sessions', async () => response({ protocol: 1, session_id: SESSION, conversation_id: CONVERSATION, sdp: 'bad' }));
  await h.controller.check(); await h.controller.start();
  assert.equal(h.controller.state().phase, 'error');
  assert.equal(h.pcs[0].remoteDescriptions.length, 0);
  assert.equal(h.requests.filter(item => item.url.endsWith('/' + SESSION + '/close')).length, 1);
  assert.equal(h.track.stopCount, 1); assert.equal(h.timers.size, 0);
});

test('ICE timeout closes media and never creates a paid session', async () => {
  const h = harness({ icePending: true }); await h.controller.check(); const starting = h.controller.start(); await flush();
  await h.tick(10000); await starting;
  assert.equal(h.controller.state().phase, 'error'); assert.match(h.controller.state().error, /timed out/);
  assert.equal(h.track.stopCount, 1); assert.equal(h.requests.filter(item => item.init.method === 'POST').length, 0);
  assert.equal(h.timers.size, 0);
});

test('media denial and unsupported browsers never create a server session', async () => {
  const h = harness({ media: async () => { const error = new Error(); error.name = 'NotAllowedError'; throw error; } });
  await h.controller.check(); await h.controller.start(); assert.match(h.controller.state().error, /Microphone access was denied/);
  assert.equal(h.pcs.length, 0); assert.equal(h.timers.size, 0);
  h.env.isSecureContext = false; await h.controller.start();
  assert.match(h.controller.state().error, /HTTPS or localhost/); assert.equal(h.micCalls(), 1);
});

test('mute changes only capture and stop-speaking preserves task execution', async () => {
  const h = harness(); await h.controller.check(); await h.controller.start();
  h.controller.setMuted(true); assert.equal(h.track.enabled, false); assert.equal(h.controller.state().microphone, 'muted');
  h.controller.setMuted(false); assert.equal(h.track.enabled, true);
  await h.controller.stopSpeaking();
  const controls = h.requests.filter(item => item.init.method === 'POST').map(item => item.url);
  assert.deepEqual(controls, ['/api/voice/v1/sessions', '/api/voice/v1/sessions/' + SESSION + '/stop-speaking']);
  assert.equal(h.track.stopCount, 0); assert.equal(h.controller.state().phase, 'listening');
  await h.controller.end();
});

test('stop-speaking stays muted through HTTP ack and old playback until a fresh fenced response', async () => {
  const h = harness(); await h.controller.check(); await h.controller.start();
  // Even a high epoch seen before Stop is not fresh evidence for this fence.
  responseCreated(h, '100');
  await h.controller.stopSpeaking();
  assert.equal(h.audio.muted, true, 'HTTP ack alone must not release old buffered audio');
  for (const value of ['0', '-1', '1.5', 'not-an-epoch', 1, null]) responseCreated(h, value);
  h.pcs[0].channel.dispatch('message', { data: JSON.stringify({ type: 'output_audio_buffer.started' }) });
  h.pcs[0].channel.dispatch('message', { data: JSON.stringify({ type: 'session.updated' }) });
  assert.equal(h.audio.muted, true, 'old or invalid metadata and ordinary provider events cannot unmute');
  responseCreated(h, '1');
  assert.equal(h.audio.muted, false);
  assert.equal(h.controller.state().playbackBlocked, false);
  assert.equal(h.track.stopCount, 0, 'speaker control leaves microphone and accepted tasks running');
  assert.equal(h.requests.filter(item => item.init.method === 'POST').length, 2, 'client sends no provider response or task control');
  await h.controller.end();
});

test('a fresh fenced response before HTTP acknowledgement cannot unmute early', async () => {
  const ack = deferred(); const h = harness(); await h.controller.check(); await h.controller.start();
  h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', () => ack.promise);
  const stopping = h.controller.stopSpeaking();
  responseCreated(h, '3');
  assert.equal(h.audio.muted, true);
  ack.resolve(response({ ok: true, playback_epoch: 3 })); await stopping;
  assert.equal(h.audio.muted, false, 'both fresh response and matching latest control ack now exist');
  await h.controller.end();
});

test('overlapping stops require the latest local acknowledgement and its fenced response', async () => {
  const firstAck = deferred(), secondAck = deferred(); const h = harness(); await h.controller.check(); await h.controller.start();
  let controls = 0;
  h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', () => (++controls === 1 ? firstAck : secondAck).promise);
  const first = h.controller.stopSpeaking();
  responseCreated(h, '1');
  const second = h.controller.stopSpeaking();
  assert.equal(controls, 1, 'new Stop stays pending until the earlier control settles');
  firstAck.resolve(response({ ok: true, playback_epoch: 1 })); await first;
  assert.equal(controls, 2);
  assert.equal(h.audio.muted, true, 'superseded control ack cannot release latest Stop');
  responseCreated(h, '1');
  secondAck.resolve(response({ ok: true, playback_epoch: 2 })); await second;
  assert.equal(h.audio.muted, true, 'response from the previous epoch is still fenced');
  responseCreated(h, '2'); assert.equal(h.audio.muted, false);
  await h.controller.end();
});

test('overlapping stops coalesce pending controls and preserve the newest fence', async () => {
  const firstAck = deferred(), newestAck = deferred(); const h = harness(); await h.controller.check(); await h.controller.start();
  let controls = 0;
  h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', () => (++controls === 1 ? firstAck : newestAck).promise);
  const first = h.controller.stopSpeaking(), superseded = h.controller.stopSpeaking(), newest = h.controller.stopSpeaking();
  await superseded;
  assert.equal(controls, 1);
  firstAck.resolve(response({ ok: true, playback_epoch: 1 })); await first;
  assert.equal(controls, 2, 'one in-flight plus only the latest pending request is sent');
  responseCreated(h, '1'); assert.equal(h.audio.muted, true);
  newestAck.resolve(response({ ok: true, playback_epoch: 2 })); await newest;
  responseCreated(h, '2'); assert.equal(h.audio.muted, false);
  responseCreated(h, '1');
  assert.equal(h.audio.muted, false); assert.equal(h.controller.state().playbackBlocked, false);
  await h.controller.end();
});

test('missing or invalid stop acknowledgements stay muted despite later provider responses', async () => {
  for (const playback_epoch of [undefined, null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    const h = harness(); await h.controller.check(); await h.controller.start();
    h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', async () => response({ ok: true, playback_epoch }));
    await h.controller.stopSpeaking();
    responseCreated(h, '999');
    assert.equal(h.audio.muted, true, String(playback_epoch));
    assert.equal(h.controller.state().playbackBlocked, true);
    assert.match(h.controller.state().notice, /Enable speaker/);
    await h.controller.enableSpeaker(); assert.equal(h.audio.muted, false);
    await h.controller.end();
  }
});

test('explicit speaker recovery supersedes an outstanding stop but a newer Stop wins', async () => {
  const ack = deferred(), play = deferred(); const h = harness(); await h.controller.check(); await h.controller.start();
  h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', () => ack.promise);
  const stopping = h.controller.stopSpeaking();
  await h.controller.enableSpeaker(); assert.equal(h.audio.muted, false);
  ack.resolve(response({ ok: true })); await stopping;
  assert.equal(h.audio.muted, false, 'an old invalid ack cannot re-mute after explicit recovery');
  h.audio.play = () => play.promise;
  const enabling = h.controller.enableSpeaker();
  h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', async () => response({ ok: true, playback_epoch: 2 }));
  await h.controller.stopSpeaking();
  play.resolve(); await enabling;
  assert.equal(h.audio.muted, true, 'a speaker action begun before newer Stop cannot undo it');
  responseCreated(h, '2'); assert.equal(h.audio.muted, false);
  await h.controller.end();
});

test('ending voice discards queued stop controls and ignores late acknowledgements', async () => {
  const ack = deferred(); const h = harness(); await h.controller.check(); await h.controller.start();
  let controls = 0;
  h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', () => { controls++; return ack.promise; });
  const first = h.controller.stopSpeaking(), pending = h.controller.stopSpeaking();
  await h.controller.end(); await pending;
  ack.resolve(response({ ok: true, playback_epoch: 1 })); await first;
  responseCreated(h, '100');
  assert.equal(controls, 1, 'ending cancels the queued request before it is sent');
  assert.equal(h.controller.state().phase, 'closed');
  assert.equal(h.controller.state().microphone, 'off'); assert.equal(h.track.stopCount, 1);
  assert.equal(h.timers.size, 0);
});

test('a fresh playback fence never overrides a browser autoplay refusal', async () => {
  const h = harness({ playFailure: true }); await h.controller.check(); await h.controller.start();
  h.pcs[0].dispatch('track', { track: { kind: 'audio' }, streams: ['remote'] }); await flush();
  await h.controller.stopSpeaking(); responseCreated(h, '1');
  assert.equal(h.audio.muted, true); assert.equal(h.controller.state().playbackBlocked, true);
  assert.match(h.controller.state().notice, /Enable speaker/);
  h.audio.play = async () => {};
  await h.controller.enableSpeaker();
  assert.equal(h.audio.muted, false); assert.equal(h.controller.state().playbackBlocked, false);
  await h.controller.end();
});

test('channel failure immediately disables microphone and closes owned server session', async () => {
  const h = harness(); await h.controller.check(); await h.controller.start();
  h.pcs[0].channel.dispatch('close'); await flush();
  assert.equal(h.controller.state().phase, 'error'); assert.equal(h.track.stopCount, 1); assert.equal(h.timers.size, 0);
  assert.equal(h.requests.filter(item => item.url.endsWith('/close')).length, 1);
  await h.tick(2000); assert.equal(h.requests.filter(item => item.url === '/api/voice/v1/sessions').length, 1);
});

test('server interruption ends voice without treating it as task completion', async () => {
  const h = harness(); await h.controller.check(); await h.controller.start(); await flush();
  h.routes.set('/api/voice/v1/sessions/' + SESSION, async () => response({ state: 'interrupted', backend_connected: false, updates: [{ id: 'task', kind: 'status', text: 'Task still in progress', state: 'in_progress' }] }));
  await h.tick(2000);
  assert.equal(h.controller.state().phase, 'error'); assert.equal(h.controller.state().backendConnected, false);
  assert.equal(h.updates.at(-1)[0].state, 'in_progress');
  assert.equal(h.track.stopCount, 1); assert.equal(h.timers.size, 0);
});

test('unconfirmed stop-speaking stays locally muted until an explicit speaker action', async () => {
  const h = harness(); await h.controller.check(); await h.controller.start();
  h.routes.set('/api/voice/v1/sessions/' + SESSION + '/stop-speaking', async () => { throw new TypeError('network lost'); });
  await h.controller.stopSpeaking();
  assert.equal(h.audio.muted, true); assert.equal(h.controller.state().playbackBlocked, true);
  assert.match(h.controller.state().notice, /could not confirm/);
  await h.controller.enableSpeaker();
  assert.equal(h.audio.muted, false); assert.equal(h.controller.state().playbackBlocked, false);
  await h.controller.end();
});

test('transcript separates user and assistant and handles blocked playback explicitly', async () => {
  const h = harness({ playFailure: true }); await h.controller.check(); await h.controller.start();
  const pc = h.pcs[0];
  pc.dispatch('track', { track: { kind: 'audio' }, streams: ['remote'] }); await flush();
  assert.equal(h.controller.state().playbackBlocked, true); assert.match(h.controller.state().notice, /Enable speaker/);
  pc.channel.dispatch('message', { data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'Check tests, but do not push.' }) });
  pc.channel.dispatch('message', { data: JSON.stringify({ type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'I will check.' }) });
  assert.deepEqual(h.transcripts.map(item => item.speaker), ['you', 'pentacle']);
  assert.equal(h.transcripts[0].text, 'Check tests, but do not push.');
  assert.equal(h.requests.filter(item => item.init.method === 'POST').length, 1);
  await h.controller.end(); assert.equal(h.audio.srcObject, null); assert.equal(h.audio.pauseCount, 1);
});

test('conversation identity is retained without retaining microphone or credentials', async () => {
  const h = harness(); await h.controller.check(); await h.controller.start(); await h.controller.end();
  assert.deepEqual([...h.storage.values()], [CONVERSATION]);
  await h.controller.start();
  assert.equal(h.requests.filter(item => item.url === '/api/voice/v1/sessions').at(-1).body.conversation_id, CONVERSATION);
  await h.controller.end();
});

test('DOM mounting keeps untrusted transcript and update markup as text; hide turns mic off', async () => {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const html = fs.readFileSync(require.resolve('../server/voice-client/index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'https://pentacle.test/voice/' });
  const previous = { fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), pc: globalThis.RTCPeerConnection, secure: globalThis.isSecureContext, storage: globalThis.sessionStorage };
  const h = harness();
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/status')) return response({ protocol: 1, enabled: true, ready: true, backend_connected: true });
    if (url === '/api/voice/v1/sessions') return response({ protocol: 1, session_id: SESSION, conversation_id: CONVERSATION, sdp: 'v=0\no=server' });
    if (url.endsWith('/close')) return response({ ok: true });
    return response({ state: 'listening', backend_connected: true, updates: [{ id: 'one', text: '<script>bad()</script>' }] });
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: h.env.navigator });
  globalThis.RTCPeerConnection = h.env.RTCPeerConnection; globalThis.isSecureContext = true;
  let controller;
  try {
    controller = mount(dom.window.document); await flush();
    dom.window.document.getElementById('start').click(); await flush();
    h.pcs[0].channel.dispatch('message', { data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', transcript: '<img src=x onerror=bad()>' }) });
    assert.equal(dom.window.document.querySelectorAll('#transcript img, #updates script').length, 0);
    assert.match(dom.window.document.getElementById('transcript').textContent, /<img/);
    assert.match(dom.window.document.getElementById('updates').textContent, /<script/);
    Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, value: 'hidden' });
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); await flush();
    assert.equal(h.track.stopCount, 1); assert.equal(controller.state().microphone, 'off');
  } finally {
    controller?.destroy(); dom.window.close(); globalThis.fetch = previous.fetch;
    if (previous.navigator) Object.defineProperty(globalThis, 'navigator', previous.navigator); else delete globalThis.navigator;
    globalThis.RTCPeerConnection = previous.pc; globalThis.isSecureContext = previous.secure; globalThis.sessionStorage = previous.storage;
  }
});

// ---- screen wake lock ---------------------------------------------------------
function wakeLocks({ refuse = false, gate = null } = {}) {
  const locks = [];
  const api = { requests: [], async request(type) {
    api.requests.push(type);
    if (gate) await gate;
    if (refuse) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    const lock = Object.assign(new Emitter(), { released: 0, async release() { this.released++; } });
    locks.push(lock); return lock;
  } };
  return { api, locks };
}

test('a conversation keeps the screen awake and releases it when it ends', async () => {
  const w = wakeLocks(); const h = harness({ wakeLock: w.api });
  await h.controller.check();
  assert.deepEqual(w.api.requests, [], 'checking setup never takes the screen');
  await h.controller.start(); await flush();
  assert.deepEqual(w.api.requests, ['screen']);
  assert.equal(h.controller.state().screen, 'awake');
  await h.controller.end(); await flush();
  assert.equal(w.locks[0].released, 1);
  assert.equal(h.controller.state().screen, 'off');
  h.controller.destroy();
});

test('a failed conversation also releases the screen', async () => {
  const w = wakeLocks(); const h = harness({ wakeLock: w.api });
  await h.controller.check(); await h.controller.start(); await flush();
  h.pcs[0].channel.dispatch('close'); await flush();
  assert.equal(w.locks[0].released, 1);
});

test('without a usable wake lock the conversation still runs and the page asks to keep the screen on', async () => {
  for (const options of [{}, { wakeLock: wakeLocks({ refuse: true }).api }]) {
    const h = harness(options);
    await h.controller.check(); await h.controller.start(); await flush();
    assert.equal(h.controller.state().microphone, 'on');
    assert.equal(h.controller.state().screen, 'unsupported');
    h.controller.destroy();
  }
});

test('a lock granted after the conversation ended is released at once; a system release is reported', async () => {
  const gate = deferred(); const w = wakeLocks({ gate: gate.promise }); const h = harness({ wakeLock: w.api });
  await h.controller.check(); await h.controller.start(); await flush();
  await h.controller.end(); gate.resolve(); await flush(); await flush();
  assert.equal(w.locks[0].released, 1, 'late lock not kept');
  const w2 = wakeLocks(); const h2 = harness({ wakeLock: w2.api });
  await h2.controller.check(); await h2.controller.start(); await flush();
  w2.locks[0].dispatch('release'); await flush();
  assert.equal(h2.controller.state().screen, 'released');
  assert.equal(h2.controller.state().microphone, 'on', 'the conversation continues');
  h2.controller.destroy();
});
