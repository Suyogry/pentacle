'use strict';
// Test-only bridge: runs the actual Node controller, pipeline and MediaWorker
// client against a real media worker, with a loopback fake of the OpenAI API.
// argv: <worker base URL> <worker token file>. Prints {"url"} when ready.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VoiceCompanion } = require('../server/voice_companion');
const { MediaWorker } = require('../server/speech/media');
const { OpenAISpeech, OpenAIResponses } = require('../server/speech/openai');

const sse = events => events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
const tone = Array.from({ length: 12000 }, (_, i) => Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / 24000)));
const pcm = Buffer.alloc(tone.length * 2); tone.forEach((v, i) => pcm.writeInt16LE(v, i * 2));

async function main() {
  const [base, tokenFile] = process.argv.slice(2);
  const state = { stt: [], tts: [], responses: 0, messages: [] };
  const api = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.url === '/v1/audio/transcriptions') {
      const riff = body.indexOf('RIFF'); state.stt.push(body.readUInt32LE(riff + 40));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Investigate the build, but do not modify production.' }));
    } else if (req.url === '/v1/audio/speech') {
      state.tts.push(JSON.parse(body).input);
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
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + api.address().port;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-bridge-'));
  const keyFile = path.join(directory, 'openai.key'); fs.writeFileSync(keyFile, 'sk-fixture-' + 'k'.repeat(40), { mode: 0o600 });
  const config = { enabled: true, origin: 'http://127.0.0.1:7795', authority: '127.0.0.1:7795', assistant: 'home:assistant',
    stateDir: directory, keyFile, reasoningModel: 'reason-fixture', cloudSttModel: 'stt-fixture',
    cloudTtsModel: 'tts-fixture', cloudTtsVoice: 'voice-fixture', mediaURL: base, mediaTokenFile: tokenFile,
    maxSessionMs: 1800000, idleMs: 300000, maxActive: 2 };
  const chat = { connected: true,
    snapshot: () => ({ sessions: [{ stream_id: 'home:assistant', session_kind: 'assistant_composite', status: 'open' }] }),
    sendMessage: async input => { state.messages.push(input.text); return { action_committed: true, delivery: 'landed' }; },
    getSendReceipt: async () => ({ receipts: [] }), sendCommand: async () => ({}) };
  const media = new MediaWorker(config);
  const companion = new VoiceCompanion({ config, chat, media,
    speech: new OpenAISpeech(config, { origin }), responses: new OpenAIResponses(config, { origin }) });
  for (let i = 0; i < 100 && !media.readiness().ready; i++) await new Promise(r => setTimeout(r, 20));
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
        res.end(JSON.stringify(state));
      } else if (req.url === '/close') {
        res.end(JSON.stringify(await companion.closeSession(session.session_id, 'owner')));
      } else { res.writeHead(404); res.end(); }
    } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: error.code || String(error) })); }
  });
  await new Promise(r => control.listen(0, '127.0.0.1', r));
  process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:' + control.address().port, ready: media.readiness().ready }) + '\n');
  const stop = async () => { await companion.close(); api.close(); control.close(); fs.rmSync(directory, { recursive: true, force: true }); process.exit(0); };
  process.on('SIGTERM', stop);
}
main().catch(error => { process.stderr.write(String(error && error.stack || error)); process.exit(1); });
