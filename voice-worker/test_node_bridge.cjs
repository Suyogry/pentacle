// Bounded fixture: real Node adapter + Python worker, synthetic model only.
'use strict';
const http = require('node:http');
const WebSocket = require('ws');
const { LocalSpeechProvider } = require('../server/voice_local_speech');
if (process.argv.length !== 4) throw new Error('fixture requires worker URL and private token file');
let transport, model, provider;
const clients = new Set();
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== 'Bearer fixture-only') { res.writeHead(401); res.end(); return; }
  try {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    let value;
    if (req.url === '/offer') {
      transport = await provider.create({ sdp: body.sdp, owner: 'fixture', signal: new AbortController().signal,
        onCreated() {}, onEvent() {}, onLost() {} });
      value = { sdp: transport.sdp };
    } else if (req.url === '/reply') {
      transport.send({ type: 'response.create', event_id: 'fixture1', response: { metadata: { voice_turn: 'fixture1', voice_playback_epoch: '0' } } });
      value = { sent: true };
    } else { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value));
  } catch { res.writeHead(500); res.end('{}'); }
});
const wss = new WebSocket.Server({ noServer: true });
server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
  clients.add(ws); model = ws;
  ws.on('message', bytes => {
    const event = JSON.parse(bytes);
    if (event.type === 'session.update') model.send(JSON.stringify({ type: 'session.updated' }));
    if (event.type === 'response.create') {
      model.send(JSON.stringify({ type: 'response.created', response: { id: 'r1', metadata: event.response.metadata } }));
      model.send(JSON.stringify({ type: 'response.done', response: { id: 'r1', status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Synthetic integrated speech.' }] }] } }));
    }
  });
}));
server.listen(0, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + server.address().port;
  class WireSocket extends WebSocket {
    constructor(target, options) { super(target.startsWith('wss://api.openai.com/') ? url.replace('http:', 'ws:') + '/model' : target, options); }
  }
  provider = new LocalSpeechProvider({ speechURL: process.argv[2], speechTokenFile: process.argv[3], model: 'gpt-realtime-2.1', key: 'fixture-key' },
    { WebSocketImpl: WireSocket, autoProbe: false });
  process.stdout.write(JSON.stringify({ url }) + '\n');
});
process.on('SIGTERM', async () => {
  await transport?.close(); provider?.dispose(); for (const ws of clients) ws.terminate();
  wss.close(); server.close(() => process.exit(0));
});
