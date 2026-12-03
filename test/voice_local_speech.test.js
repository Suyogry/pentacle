'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { LocalSpeechProvider, pcm, wav, normalizeReadback } = require('../server/voice_local_speech');
const { loopbackURL } = require('../server/voice_config');
const { VoiceProvider } = require('../server/voice_provider');
async function until(predicate) {
  const stop = Date.now() + 2000;
  while (!predicate()) { if (Date.now() > stop) assert.fail('wire predicate timed out'); await new Promise(r => setTimeout(r, 5)); }
}
async function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-speech-'));
  const key = path.join(directory, 'worker.key'); fs.writeFileSync(key, 'x'.repeat(48), { mode: 0o600 });
  let worker, model, callId, transcriptions = 0, lost = 0, hangups = 0, transport;
  let verified = options.verified || 'Do not delete production.';
  const controls = [], modelInput = [], events = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer ' + 'x'.repeat(48)) { res.writeHead(401); res.end('{}'); return; }
    if (req.url === '/v1/health') res.end(JSON.stringify({ protocol: 1, ready: true, engine: 'vibevoice', model: 'microsoft/VibeVoice-Realtime-0.5B', device: 'fixture' }));
    else if (req.url === '/v1/calls') { callId = input.call_id; res.end(JSON.stringify({ call_id: callId })); }
    else if (req.url.endsWith('/offer')) res.end(JSON.stringify({ sdp: 'v=0\r\nfixture' }));
    else if (req.url.endsWith('/close')) { hangups++; res.end('{}'); }
    else { res.writeHead(404); res.end('{}'); }
  });
  const wss = new WebSocket.Server({ noServer: true });
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
    if (req.url === '/model') {
      model = ws; ws.on('message', bytes => {
        const value = JSON.parse(bytes); modelInput.push(value);
        if (value.type === 'session.update') ws.send(JSON.stringify({ type: 'session.updated' }));
      });
    } else {
      worker = ws;
      ws.on('message', bytes => { controls.push(JSON.parse(bytes)); });
    }
  }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  class WireSocket extends WebSocket {
    constructor(url, config) { super(url.startsWith('wss://api.openai.com/') ? base.replace('http:', 'ws:') + '/model' : url, config); }
  }
  const provider = new LocalSpeechProvider({ speechURL: base, speechTokenFile: key, model: 'gpt-realtime-2.1', key: 'fixture-api-key' }, {
    autoProbe: false, WebSocketImpl: WireSocket,
    fetchImpl: async (url, init) => {
      if (url === 'https://api.openai.com/v1/audio/transcriptions') {
        transcriptions++; assert.equal(init.body.get('model'), 'gpt-4o-transcribe');
        const blob = init.body.get('file'); assert.equal(blob.type, 'audio/wav');
        assert.equal(Buffer.from(await blob.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
        if (options.delayVerify) return new Promise((resolve, reject) => {
          const abort = () => reject(new Error('fixture verification aborted'));
          init.signal.addEventListener('abort', abort, { once: true }); if (init.signal.aborted) abort();
        });
        return new Response(JSON.stringify({ text: verified }));
      }
      return fetch(url, init);
    },
  });
  t.after(async () => {
    await transport?.close(); provider.dispose(); for (const ws of wss.clients) ws.terminate();
    await new Promise(r => wss.close(r)); await new Promise(r => server.close(r));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const start = async getReadback => {
    transport = await provider.create({ sdp: 'v=0\r\noffer', owner: 'fixture',
      signal: new AbortController().signal, onCreated: () => {}, onLost: () => { lost++; },
      onEvent: value => { events.push(value); options.onEvent?.(value, transport); }, getReadback });
    return transport;
  };
  const modelEvent = event => model.send(JSON.stringify(event));
  const workerEvent = event => worker.send(JSON.stringify({ call_id: callId, ...event }));
  const respond = (id = 'r1', text = 'Do not delete production.', output) => {
    transport.send({ type: 'response.create', event_id: crypto.randomUUID(), response: { metadata: { voice_turn: id, voice_playback_epoch: '0' } } });
    modelEvent({ type: 'response.created', response: { id, metadata: { voice_turn: id, voice_playback_epoch: '0' } } });
    modelEvent({ type: 'response.done', response: { id, status: 'completed', output: output || [{ type: 'message', content: [{ type: 'output_text', text }] }] } });
  };
  return { provider, start, controls, events, modelInput, modelEvent, workerEvent, respond,
    counts: () => ({ transcriptions, lost, hangups }), verifyAs: text => { verified = text; } };
}

test('local worker URL forbids DNS, public hosts, credentials and alternate paths', () => {
  for (const value of ['http://localhost:7795', 'http://evil.test', 'http://192.168.1.2', 'http://127.0.0.1/path', 'http://a:b@127.0.0.1', 'https://127.0.0.1']) assert.throws(() => loopbackURL(value));
  assert.equal(loopbackURL('http://127.0.0.1:7795'), 'http://127.0.0.1:7795');
  assert.equal(loopbackURL('http://[::1]:7795'), 'http://[::1]:7795');
});
test('PCM framing rejects corrupt, odd and over-limit audio; WAV sample format is explicit', () => {
  for (const value of ['!', 'YQ==', 'AAAAAA==']) assert.throws(() => pcm(value, 2));
  assert.equal(pcm('AAA=', 2).length, 2);
  assert.equal(wav(Buffer.alloc(480)).readUInt32LE(24), 24000);
  assert.notEqual(normalizeReadback('Do not delete 1.5 GB.'), normalizeReadback('Do delete 15 GB.'));
});
test('worker readiness is explicit and default speech keeps the original provider', async t => {
  const f = await fixture(t); assert.equal(f.provider.readiness().ready, false);
  await f.provider.probe(); assert.equal(f.provider.readiness().ready, true);
  const original = new VoiceProvider({}); assert.equal(original.local, null);
  assert.throws(() => original.hangup('local_' + crypto.randomUUID()), /cleanup_configuration_required/);
});
test('primary websocket uses text output, server-created turns and microphone-only PCM appends', async t => {
  const f = await fixture(t); await f.start();
  assert.deepEqual(f.modelInput[0].session.output_modalities, ['text']);
  assert.equal(f.modelInput[0].session.audio.input.turn_detection.create_response, false);
  f.workerEvent({ type: 'input_audio', audio: 'AAA=' });
  await until(() => f.modelInput.some(v => v.type === 'input_audio_buffer.append'));
  f.respond(); await until(() => f.controls.some(v => v.type === 'speak'));
  assert.equal(f.controls.find(v => v.type === 'speak').verify_readback, false);
  assert.equal(f.counts().transcriptions, 0);
  assert.equal(f.events.some(v => v.type === 'response.output_audio_transcript.done'), false);
});
test('unadmitted or tool-bearing output is never synthesized', async t => {
  const f = await fixture(t); await f.start();
  f.modelEvent({ type: 'response.done', response: { id: 'unowned', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'fake' }] }] } });
  f.respond('r1', '', [{ type: 'function_call', name: 'pentacle_request', arguments: '{}' }]);
  await until(() => f.events.some(v => v.response?.id === 'r1' && v.type === 'response.done'));
  assert.equal(f.controls.some(v => v.type === 'speak'), false);
});
test('repeated barge-in increments media generation without changing playback epoch', async t => {
  const f = await fixture(t); await f.start(); f.respond();
  await until(() => f.controls.some(v => v.type === 'speak'));
  const old = f.controls.find(v => v.type === 'speak');
  f.modelEvent({ type: 'input_audio_buffer.speech_started', item_id: 'a1' });
  f.modelEvent({ type: 'input_audio_buffer.speech_started', item_id: 'a2' });
  await until(() => f.controls.filter(v => v.type === 'cancel').length === 2);
  assert.deepEqual(f.controls.filter(v => v.type === 'cancel').map(v => [v.epoch, v.media_generation]), [[0, 1], [0, 2]]);
  f.workerEvent({ type: 'playback_finished', utterance_id: old.utterance_id, response_id: old.response_id, epoch: 0, media_generation: 0 });
  await new Promise(r => setImmediate(r));
  assert.equal(f.events.some(v => v.type === 'output_audio_buffer.stopped'), false);
});
for (const matches of [true, false]) test(`readback audio is independently transcribed and ${matches ? 'released' : 'refused for changed negation'}`, async t => {
  const f = await fixture(t, { verified: matches ? 'Do not delete production.' : 'Do delete production.' });
  const decision = { id: 'decision1', text: 'Do not delete production.', expires_at: Date.now() + 60000 };
  await f.start(() => decision); f.respond();
  await until(() => f.controls.some(v => v.type === 'speak'));
  const { utterance_id, response_id, epoch, media_generation } = f.controls.find(v => v.type === 'speak');
  assert.equal(f.controls.find(v => v.type === 'speak').verify_readback, true);
  const identity = { utterance_id, response_id, epoch, media_generation };
  f.workerEvent({ type: 'readback_audio', ...identity, audio: Buffer.alloc(4800).toString('base64'), final: false });
  f.workerEvent({ type: 'readback_audio', ...identity, audio: '', final: true });
  await until(() => f.controls.some(v => v.type === (matches ? 'release_readback' : 'cancel')));
  assert.equal(f.counts().transcriptions, 1);
  assert.equal(f.events.some(v => v.type === 'voice.output_audio_transcript.verified'), matches);
  assert.equal(f.modelInput.some(v => v.type === 'input_audio_buffer.append'), false, 'synthesized speech must never enter user ASR');
});
test('controller rejection at response.created fences synthesis before response.done', async t => {
  const f = await fixture(t, { onEvent: (event, transport) => { if (event.type === 'response.created') transport.send({ type: 'response.cancel', response_id: event.response.id }); } });
  await f.start(); f.respond();
  await until(() => f.events.some(v => v.type === 'response.done'));
  assert.equal(f.controls.some(v => v.type === 'speak'), false);
});

for (const mode of ['provider rejection', 'controller timeout']) test(`${mode} retires response admission while late output remains fenced`, async t => {
  const f = await fixture(t); const tr = await f.start();
  for (let n = 1; n <= 2; n++) {
    tr.send({ type: 'response.create', event_id: 'event' + n, response: { metadata: { voice_turn: 'turn' + n, voice_playback_epoch: '0' } } });
    if (mode === 'provider rejection') {
      f.modelEvent({ type: 'error', error: { event_id: 'event' + n } });
      await until(() => f.events.some(v => v.error?.event_id === 'event' + n));
    } else tr.retireResponse('event' + n);
  }
  assert.doesNotThrow(() => tr.send({ type: 'response.create', event_id: 'event3', response: { metadata: { voice_turn: 'turn3', voice_playback_epoch: '0' } } }));
  f.modelEvent({ type: 'response.created', response: { id: 'old', metadata: { voice_turn: 'turn1', voice_playback_epoch: '0' } } });
  f.modelEvent({ type: 'response.done', response: { id: 'old', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Do not replay.' }] }] } });
  f.modelEvent({ type: 'response.created', response: { id: 'fresh', metadata: { voice_turn: 'turn3', voice_playback_epoch: '0' } } });
  f.modelEvent({ type: 'response.done', response: { id: 'fresh', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Fresh reply.' }] }] } });
  await until(() => f.controls.some(v => v.type === 'speak'));
  assert.deepEqual(f.controls.filter(v => v.type === 'speak').map(v => v.response_id), ['fresh']);
});

for (const mode of ['worker loss', 'explicit close']) test(`${mode} contains pending readback verification and never releases stale audio`, async t => {
  const f = await fixture(t, { delayVerify: true });
  const tr = await f.start(() => ({ id: 'd', text: 'Do not delete production.', expires_at: Date.now() + 60000 }));
  f.respond(); await until(() => f.controls.some(v => v.type === 'speak'));
  const { utterance_id, response_id, epoch, media_generation } = f.controls.find(v => v.type === 'speak');
  const identity = { utterance_id, response_id, epoch, media_generation };
  f.workerEvent({ type: 'readback_audio', ...identity, audio: Buffer.alloc(4800).toString('base64'), final: false });
  f.workerEvent({ type: 'readback_audio', ...identity, audio: '', final: true });
  await until(() => f.counts().transcriptions === 1);
  if (mode === 'worker loss') { f.workerEvent({ type: 'fault', code: 'fixture' }); await until(() => f.counts().lost === 1); }
  else await tr.close();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.controls.some(v => v.type === 'release_readback'), false);
  assert.equal(f.events.some(v => v.type === 'voice.output_audio_transcript.verified'), false);
});
