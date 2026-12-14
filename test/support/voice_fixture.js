'use strict';
// Shared voice companion test fixtures: a loopback fake OpenAI API, a fake
// media worker with the worker's playback semantics, the simulated Mac speech
// service and the controller fixture. Moved from voice_companion_server.test.js
// so that file stays within the gate's per-file time limit.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { VoiceCompanion } = require('../../server/voice_companion');
const { VoiceStore } = require('../../server/voice_store');
const { fakeCloud } = require('./fake_cloud');
const { speechSimulator } = require('./speech_simulator');

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Fake CLIs live in a shared temp root whose parents the test does not own.
const CLI_TRUST = { stopAt: fs.realpathSync(os.tmpdir()) };
async function until(predicate, message = 'condition', ms = 4000) {
  const stop = Date.now() + ms;
  while (!predicate()) { if (Date.now() > stop) assert.fail('timed out waiting for ' + message); await sleep(5); }
}
const sse = events => events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
const fnCall = (name = 'pentacle_request', args = {}, callId = 'call_' + crypto.randomUUID()) =>
  ({ type: 'function_call', id: 'fc_' + crypto.randomUUID(), call_id: callId, name, arguments: JSON.stringify(args) });
const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

// Loopback fake of the OpenAI API. Utterance audio is filled with a phrase
// index byte; generated speech is filled with 100 + its TTS request index,
// so verification STT can recognize exactly what was synthesized.
async function fakeOpenAI(t) {
  const api = { phrases: [null], stt: [], tts: [], localStt: [], localTts: [], responses: [], script: [], sttPlan: {}, ttsPlan: [], verify: null, ttsAborted: 0 };
  const cloud = await fakeCloud(t, async (request, res) => {
    const req = request; const body = request.body;
    {
      if (req.url === '/v1/audio/transcriptions') {
        const riff = body.indexOf('RIFF'); const marker = body[riff + 44];
        api.stt.push({ marker, bytes: body.readUInt32LE(riff + 40) });
        let text = marker >= 100 ? (api.verify ? api.verify(api.tts[marker - 100]) : api.tts[marker - 100]) : api.phrases[marker];
        const plan = api.sttPlan[text];
        if (plan?.delay) await sleep(plan.delay);
        if (plan?.status) { res.writeHead(plan.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: plan.code } })); return; }
        if (plan?.text !== undefined) text = plan.text;
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text }));
      } else if (req.url === '/v1/audio/speech') {
        const input = JSON.parse(body); const index = api.tts.length; api.tts.push(input.input);
        const plan = api.ttsPlan.shift() || {};
        if (plan.status) { res.writeHead(plan.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(plan.code ? { error: { code: plan.code } } : {})); return; }
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        for (let i = 0; i < (plan.chunks || 2); i++) {
          if (plan.slow) await sleep(plan.slow);
          if (res.destroyed) { api.ttsAborted++; return; }
          res.write(Buffer.alloc(4800, 100 + index));
        }
        res.end();
      } else if (req.url === '/v1/responses') {
        const request = JSON.parse(body); api.responses.push(request);
        // A function step is resolved when its request arrives (Wave 2l: the pending action id).
        let step = api.script.shift();
        if (typeof step === 'function') step = step(request);
        if (!step) { res.writeHead(500); res.end(); return; }
        if (step.delay) await sleep(step.delay);
        if (step.status) { res.writeHead(step.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: step.code } })); return; }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const id = 'resp_' + crypto.randomUUID();
        if (step.failed) { res.end(sse([{ type: 'response.created', response: { id } }, { type: 'response.failed', response: { id } }])); return; }
        if (step.truncated) { res.end(sse([{ type: 'response.created', response: { id } }])); return; }
        res.end(sse([{ type: 'response.created', response: { id } },
          { type: 'response.completed', response: { id, status: 'completed', output: step.output } }]));
      } else { res.writeHead(404); res.end(); }
    }
  });
  Object.assign(api, { origin: cloud.origin, transport: cloud.transport, profiles: cloud.profiles });
  return api;
}

function fakeMedia() {
  const media = { links: [], hangups: [], readiness: () => ({ ready: true }), dispose() {},
    hangup: async id => { media.hangups.push(id); },
    open: async ({ onCreated, onEvent, onLost }) => {
      const callId = 'local_' + crypto.randomUUID(); onCreated(callId);
      let generation = 0;
      const segments = new Map();
      const link = { sdp: 'v=0\r\nfixture-answer', callId, events: [], plays: [], clears: [], closedCount: 0, isClosed: false,
        closed: () => link.isClosed, event: e => link.events.push(e),
        clear: g => { generation = g; link.clears.push(g); },
        async play(segmentId, g, pcm, final, current) {
          if (link.isClosed || !current() || g !== generation) return false;
          link.plays.push({ segmentId, generation: g, bytes: pcm.length, final });
          const s = segments.get(segmentId) || { bytes: 0 }; s.bytes += pcm.length; segments.set(segmentId, s);
          if (final) setTimeout(() => {
            if (link.isClosed || g !== generation) return;
            onEvent({ type: 'playback_started', segment_id: segmentId, generation: g });
            onEvent({ type: 'playback_finished', segment_id: segmentId, generation: g, frames: Math.ceil(s.bytes / 960) });
          }, link.playbackDelay || 5);
          return true;
        },
        close: async () => { link.isClosed = true; link.closedCount++; },
        emit: e => onEvent(e), lost: onLost };
      media.links.push(link);
      return link;
    } };
  return media;
}

// The simulated Mac speech service sharing the fake API's phrase and speech
// registries, so either route can recognize what the other synthesized.
async function localMac(t, api) {
  return speechSimulator(t, {
    transcript: pcm => {
      const marker = pcm[0]; api.localStt.push({ marker, bytes: pcm.length });
      return marker >= 100 ? (api.verify ? api.verify(api.tts[marker - 100]) : api.tts[marker - 100]) : api.phrases[marker];
    },
    speech: input => { const index = api.tts.length; api.tts.push(input); api.localTts.push(input); return Buffer.alloc(9600, 100 + index); },
  });
}

function fixture(t, { chat: chatOverrides = {}, api, local = null, policy = { stt: 'local-first', tts: 'local-first' }, protocol = 'openai-http', reasoning = null, memory = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-voice-'));
  const keyFile = path.join(directory, 'openai.key'); fs.writeFileSync(keyFile, 'sk-fixture-' + 'k'.repeat(40), { mode: 0o600 });
  const config = { enabled: true, origin: 'http://127.0.0.1:7795', authority: '127.0.0.1:7795',
    assistant: 'home:assistant', stateDir: directory, keyFile, reasoningModel: 'reason-fixture',
    cloudSttModel: 'stt-fixture', cloudTtsModel: 'tts-fixture', cloudTtsVoice: 'voice-fixture',
    maxSessionMs: 1800000, idleMs: 300000, maxActive: 2, memoryRoot: memory };
  if (reasoning) {
    // Mac-only deployment (Wave 2c): CLI reasoning, no OpenAI key, no cloud speech.
    Object.assign(config, { reasoningProvider: reasoning.provider, reasoningCli: reasoning.cli, reasoningModel: 'cli-fixture',
      reasoningEffort: 'low', keyFile: null, cloudSttModel: null, cloudTtsModel: null, cloudTtsVoice: null });
    fs.rmSync(keyFile);
    if (reasoning.verified !== false) {
      const { cliIdentity, IDENTITY_FILE } = require('../../server/speech/cli_reasoning');
      fs.writeFileSync(path.join(directory, IDENTITY_FILE), JSON.stringify({ provider: reasoning.provider, ...cliIdentity(reasoning.cli, CLI_TRUST) }), { mode: 0o600 });
    }
  }
  const messages = [], commands = [];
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
    }, ...chatOverrides };
  const media = fakeMedia();
  const store = new VoiceStore(directory);
  let loaded = api.profiles(config);
  if (local) {
    // Local profiles as the loader would produce them, each with a valid
    // qualification receipt for exactly this service.
    const profiles = ['stt', 'tts'].filter(c => policy[c] !== 'cloud-only').map(capability => {
      const receiptFile = path.join(directory, capability + '.receipt.json');
      const profile = local.profile(capability, { receiptFile, protocol });
      fs.writeFileSync(receiptFile, JSON.stringify({ receipt: 'pentacle-speech-qualification/1', capability, model: profile.model, protocol,
        ...(protocol === 'openai-realtime-ws' && capability === 'tts' ? { verbatim_tts: true } : {}),
        revision: profile.expectedRevision, origin: profile.origin, enrolled_addresses: profile.enrolled, contract_suite: 'pass',
        created_at: '2026-12-06T10:00:00Z', accuracy: capability === 'stt' ? { set_version: 'fixture-1', utterances: 40,
          critical_cases: 20, critical_preserved: true, false_dispatch: 0, intent_rate: 0.97, attempt: 1,
          reasoning_provider: config.reasoningProvider || 'openai', reasoning_model: config.reasoningModel,
          ...(policy.stt === 'local-only' ? { cloud_intent_rate: null, baseline: 'none' } : { cloud_intent_rate: 0.96 }) } : null }), { mode: 0o600 });
      return profile;
    });
    loaded = { ...loaded, source: 'file', policy, profiles: [...profiles, ...loaded.profiles] };
  }
  const service = new VoiceCompanion({ config, chat, store, media, loaded, transport: api.transport, cliTrust: CLI_TRUST });
  t.after(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  // Sessions start only after the cloud host check passes (packet section 1).
  const cloudChecked = service.cloudCheck.settled;
  const f = { service, config, store, chat, messages, commands, media, api, cloudChecked,
    questions: value => { questions = value; },
    // Local profiles become ready from the companion's own probe loop.
    localReady: () => until(() => [...service.health.values()].every(h => h.ready()), 'local speech ready'),
    start: async (owner = 'owner', extra = {}) => { await cloudChecked; if (local) await f.localReady();
      return service.create(owner, { request_id: crypto.randomUUID(), sdp: 'v=0\r\noffer', ...extra }); },
    link: () => media.links.at(-1),
    runtime: () => [...service.live.values()].at(-1),
    // One detected utterance: onset, audio, end. Returns its utterance_id.
    say(text, { stop = true, link = f.link() } = {}) {
      let index = api.phrases.indexOf(text); if (index < 0) { index = api.phrases.length; api.phrases.push(text); }
      const id = crypto.randomUUID();
      link.emit({ type: 'speech_started', utterance_id: id });
      link.emit({ type: 'utterance_audio', utterance_id: id, audio: Buffer.alloc(9600, index) });
      if (stop) link.emit({ type: 'speech_stopped', utterance_id: id, reason: 'silence' });
      return id;
    },
    stopped: id => f.link().emit({ type: 'speech_stopped', utterance_id: id, reason: 'silence' }),
    // Wave 2l: every action is read back first. Answers the pending read-back
    // with a plain "yes" in the next turn; resolves once the action is sent.
    confirm: async (words = 'Yes.') => {
      await until(() => f.runtime()?.pendingAction, 'action held for read-back');
      await f.idle();
      api.script.push(() => ({ output: [fnCall('pentacle_confirm_action', { action_id: f.runtime()?.pendingAction?.action_id || 'none', adds_to_action: 'no' })] }),
        { output: [message('Sent.')] });
      f.say(words);
      await until(() => !f.runtime()?.pendingAction, 'action confirmed');
      await f.idle();
    },
    idle: () => until(() => service.jobs.size === 0, 'pipeline idle') };
  return f;
}

module.exports = { sleep, CLI_TRUST, until, sse, fnCall, message, fakeOpenAI, fakeMedia, localMac, fixture };
