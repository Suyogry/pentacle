'use strict';
// Test-only bridge: runs the actual Node controller, pipeline, router and
// MediaWorker client against a real media worker. Reasoning and cloud speech
// use an HTTPS loopback stand-in for the OpenAI API; in `local` mode STT and
// TTS are routed local-first through the simulated Mac speech service; in
// `local-ws` mode the same routes use the Realtime WebSocket protocol.
// argv: <worker base URL> <worker token file> [cloud|local|local-ws]. Prints {"url"} when ready.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VoiceCompanion } = require('../server/voice_companion');
const { MediaWorker } = require('../server/speech/media');
const { fakeCloud } = require('../test/support/fake_cloud');
const { speechSimulator } = require('../test/support/speech_simulator');

const sse = events => events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
const tone = Array.from({ length: 12000 }, (_, i) => Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / 24000)));
const pcm = Buffer.alloc(tone.length * 2); tone.forEach((v, i) => pcm.writeInt16LE(v, i * 2));
const SAID = 'Investigate the build, but do not modify production.';

async function main() {
  const [base, tokenFile, mode = 'cloud'] = process.argv.slice(2);
  const cleanups = [];
  const t = { after: fn => cleanups.push(fn) }; // node:test-style cleanup for the shared fixtures
  const state = { mode, stt: [], tts: [], responses: 0, messages: [], cloud_stt: 0, cloud_tts: 0, local_stt: 0, local_tts: 0 };
  const cloud = await fakeCloud(t, async (req, res) => {
    if (req.url === '/v1/audio/transcriptions') {
      const riff = req.body.indexOf('RIFF'); state.stt.push(req.body.readUInt32LE(riff + 40)); state.cloud_stt++;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: SAID }));
    } else if (req.url === '/v1/audio/speech') {
      state.tts.push(JSON.parse(req.body).input); state.cloud_tts++;
      res.writeHead(200, { 'content-type': 'audio/pcm' });
      for (let at = 0; at < pcm.length; at += 4801) res.write(pcm.subarray(at, at + 4801)); // odd chunk boundaries
      res.end();
    } else if (req.url === '/v1/responses') {
      const round = state.responses++;
      const id = 'resp_' + round;
      const output = round === 0
        ? [{ type: 'function_call', call_id: 'call_1', name: 'pentacle_request', arguments: '{}' }]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sent.' }] }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse([{ type: 'response.created', response: { id } }, { type: 'response.completed', response: { id, status: 'completed', output } }]));
    } else { res.writeHead(404); res.end(); }
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-bridge-'));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const keyFile = path.join(directory, 'openai.key'); fs.writeFileSync(keyFile, 'sk-fixture-' + 'k'.repeat(40), { mode: 0o600 });
  const config = { enabled: true, origin: 'http://127.0.0.1:7795', authority: '127.0.0.1:7795', assistant: 'home:assistant',
    stateDir: directory, keyFile, reasoningModel: 'reason-fixture', cloudSttModel: 'stt-fixture',
    cloudTtsModel: 'tts-fixture', cloudTtsVoice: 'voice-fixture', mediaURL: base, mediaTokenFile: tokenFile,
    maxSessionMs: 1800000, idleMs: 300000, maxActive: 2 };
  let loaded = cloud.profiles(config);
  if (mode === 'local' || mode === 'local-ws') {
    const protocol = mode === 'local-ws' ? 'openai-realtime-ws' : 'openai-http';
    const sim = await speechSimulator(t, {
      transcript: audio => { state.stt.push(audio.length); state.local_stt++; return SAID; },
      speech: input => { state.tts.push(input); state.local_tts++; return pcm; },
    });
    const profiles = ['stt', 'tts'].map(capability => {
      const receiptFile = path.join(directory, capability + '.receipt.json');
      const profile = sim.profile(capability, { receiptFile, protocol });
      fs.writeFileSync(receiptFile, JSON.stringify({ receipt: 'pentacle-speech-qualification/1', capability, model: profile.model, protocol,
        ...(protocol === 'openai-realtime-ws' && capability === 'tts' ? { verbatim_tts: true } : {}),
        revision: profile.expectedRevision, origin: profile.origin, enrolled_addresses: profile.enrolled, contract_suite: 'pass',
        created_at: new Date().toISOString(), accuracy: capability === 'stt' ? { set_version: 'bridge-1', utterances: 40,
          critical_cases: 20, critical_preserved: true, false_dispatch: 0, intent_rate: 0.97, cloud_intent_rate: 0.96,
          attempt: 1, reasoning_provider: 'openai', reasoning_model: 'reason-fixture' } : null }), { mode: 0o600 });
      return profile;
    });
    loaded = { ...loaded, source: 'file', policy: { stt: 'local-first', tts: 'local-first' }, profiles: [...profiles, ...loaded.profiles] };
  }
  const chat = { connected: true,
    snapshot: () => ({ sessions: [{ stream_id: 'home:assistant', session_kind: 'assistant_composite', status: 'open' }] }),
    sendMessage: async input => { state.messages.push(input.text); return { action_committed: true, delivery: 'landed' }; },
    getSendReceipt: async () => ({ receipts: [] }), sendCommand: async () => ({}) };
  const media = new MediaWorker(config);
  const companion = new VoiceCompanion({ config, chat, media, loaded, transport: cloud.transport });
  await companion.cloudCheck.settled;
  for (let i = 0; i < 100 && !(media.readiness().ready && [...companion.health.values()].every(h => h.ready())); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  let session = null;
  const control = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    res.setHeader('content-type', 'application/json');
    try {
      if (req.url === '/offer') {
        const { sdp } = JSON.parse(Buffer.concat(chunks));
        session = await companion.create('owner', { request_id: crypto.randomUUID(), sdp });
        res.end(JSON.stringify({ sdp: session.sdp }));
      } else if (req.url === '/state') {
        if (session) companion.read(session.session_id, 'owner'); // keeps the authenticated control lease
        const status = companion.status();
        res.end(JSON.stringify({ ...state, routes: { stt: status.speech.stt.route, tts: status.speech.tts.route } }));
      } else if (req.url === '/close') {
        res.end(JSON.stringify(await companion.closeSession(session.session_id, 'owner')));
      } else { res.writeHead(404); res.end(); }
    } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: error.code || String(error) })); }
  });
  await new Promise(r => control.listen(0, '127.0.0.1', r));
  process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:' + control.address().port,
    ready: companion.status().ready && media.readiness().ready }) + '\n');
  const stop = async () => {
    await companion.close(); control.close();
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* best effort */ } }
    process.exit(0);
  };
  process.on('SIGTERM', stop);
}
main().catch(error => { process.stderr.write(String(error && error.stack || error)); process.exit(1); });
