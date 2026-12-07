'use strict';
// Standalone simulator of the user's Mac speech service contract
// (_artifacts/mac_service_contract.md): a real HTTPS server with the test CA,
// per-capability readiness and credentials, multipart transcription, streamed
// raw PCM synthesis with seeded random chunk boundaries, canonical errors, an
// exact Host check and Origin refusal. Faults are switched per capability:
//
//   sim.fault.stt = { kind, ...options }   // next requests on that capability
//   sim.health.stt = { kind }              // readiness behaviour
//
// Request faults: status (status + code), first_byte (delayMs), stall
// (afterBytes, delayMs), hang_upload, abort (afterBytes), short_eof
// (bytes), odd_byte, redirect, cors (wildcard CORS), origin_accepted (Origin
// accepted without CORS headers), multipart.
// Health faults: loading, revision, malformed, oversize, missing_field,
// unauthorized, missing_route, status (status + code).
// Lifecycle: await sim.sleep() refuses connections; await sim.wake() recovers.
//
// Realtime WebSocket (Wave 2b) on /v1/realtime, modelled on the Mac service
// contract's Realtime schema: TTS `?model=<tts model>`, STT
// `?intent=transcription`; same Host, Origin and token rules. Faults per
// capability in sim.wsFault: upgrade_status (status, code), redirect,
// oversize, flood (count, size), function_call, text_output, paraphrase,
// wrong_item, error_event (code), done_status (status, code), close_mid,
// stall (delayMs), late_after_cancel, ignore_cancel, burst (whole response
// without pauses, so it completes before a cancel arrives), no_transcript. Health
// fault http_only drops the Realtime protocol declaration. sim.verbatim (default
// true) sets the TTS `verbatim_tts` declaration; sim.ws records sockets.
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const { tlsFor, NAMES } = require('./fake_cloud');

// Small deterministic generator for chunk boundaries.
function seeded(seed) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}

function record(capability, sim) {
  const base = { protocol: 'pentacle-speech/1', capability, ready: true, model: sim.models[capability], revision: sim.revision,
    max_concurrent_requests: 1 };
  base.protocols = ['openai-http', 'openai-realtime-ws'];
  if (capability === 'tts' && sim.verbatim !== null) base.verbatim_tts = sim.verbatim;
  return capability === 'stt'
    ? { ...base, input_formats: ['wav-pcm16-mono-24000'], max_audio_seconds: 60, last_warmup_ms: 300 }
    : { ...base, voices: [sim.voice], output_formats: ['pcm16le-mono-24000'], streaming_output: true,
      last_warmup_first_byte_ms: 180, last_warmup_real_time_factor: 0.25 };
}

// Field values of a multipart/form-data body (enough for this contract).
function multipart(body, type) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/.exec(type || '');
  if (!match) return null;
  const boundary = Buffer.from('--' + (match[1] || match[2]));
  const fields = {};
  let at = body.indexOf(boundary);
  while (at >= 0) {
    const start = at + boundary.length;
    if (body.subarray(start, start + 2).toString() === '--') break;
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd < 0) return null;
    const headers = body.subarray(start, headerEnd).toString('latin1');
    const next = body.indexOf(boundary, headerEnd);
    if (next < 0) return null;
    const value = body.subarray(headerEnd + 4, next - 2);
    const name = /name="([^"]+)"/.exec(headers)?.[1];
    if (name) fields[name] = /filename=/.test(headers) ? value : value.toString('utf8');
    at = next;
  }
  return fields;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function speechSimulator(t, { name = 'mac.test', seed = 7, tokens = { stt: 'mac-stt-token-' + 's'.repeat(24), tts: 'mac-tts-token-' + 't'.repeat(24) },
  models = { stt: 'local-stt', tts: 'local-tts' }, revision = 'rev-1', voice = 'default',
  transcript = () => 'simulated transcript', speech = (input, index) => Buffer.alloc(9600, 50 + (index % 50)) } = {}) {
  const tls = tlsFor(t);
  const random = seeded(seed);
  const sim = { tokens, models, revision, voice, transcript, speech, requests: [], health: {}, fault: {},
    tts: [], active: 0, aborted: 0, port: null, host: null, verbatim: true, wsFault: {}, ws: [] };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const refuse = (socket, status, code, extra = '') => {
    const body = JSON.stringify({ error: { code, message: 'simulated' } });
    socket.end('HTTP/1.1 ' + status + ' X\r\ncontent-type: application/json\r\ncontent-length: ' + Buffer.byteLength(body)
      + '\r\n' + extra + 'connection: close\r\n\r\n' + body);
  };
  const upgrade = (req, socket, head) => {
    const url = new URL(req.url, 'https://' + sim.host);
    const intent = url.searchParams.get('intent');
    const capability = intent === 'transcription' ? 'stt' : 'tts';
    const entry = { method: 'UPGRADE', path: url.pathname, search: url.search, capability, host: req.headers.host,
      auth: req.headers.authorization || null, events: [], sent: [], closed: false };
    sim.requests.push(entry);
    const fault = sim.wsFault[capability] || {};
    if (req.headers.host !== sim.host) return refuse(socket, 421, 'invalid_request_error');
    if (req.headers.origin !== undefined && fault.kind !== 'origin_accepted') return refuse(socket, 403, 'permission_denied');
    if (req.headers.authorization !== 'Bearer ' + sim.tokens[capability]) return refuse(socket, 401, 'authentication_error');
    if (url.pathname !== '/v1/realtime') return refuse(socket, 404, 'not_found');
    if (capability === 'tts' && url.searchParams.get('model') !== sim.models.tts) return refuse(socket, 400, 'invalid_request_error');
    if (fault.kind === 'upgrade_status') return refuse(socket, fault.status, fault.code);
    if (fault.kind === 'redirect') return refuse(socket, 307, 'moved', 'location: https://example.test/elsewhere\r\n');
    wss.handleUpgrade(req, socket, head, ws => realtime(ws, capability, entry, fault));
  };
  const realtime = (ws, capability, entry, fault) => {
    sim.ws.push(entry);
    let n = 0; const id = p => p + '_' + (++n);
    let cancelled = false;
    const emit = (type, fields = {}) => { if (ws.readyState !== 1) return; const e = { event_id: id('event'), type, ...fields };
      entry.sent.push(type); ws.send(JSON.stringify(e)); };
    ws.on('close', () => { entry.closed = true; });
    emit('session.created', { session: { type: capability === 'tts' ? 'realtime' : 'transcription' } });
    let item = null; let buffer = []; let committed = null; let responseId = null; let finished = false;
    ws.on('message', async (data, binary) => {
      let event; try { event = JSON.parse(data.toString()); } catch { return emit('error', { error: { code: 'invalid_json' } }); }
      entry.events.push(event);
      const refuseEvent = code => emit('error', { error: { type: 'invalid_request_error', code, message: 'simulated' } });
      if (event.type === 'session.update') {
        const s = event.session || {};
        if (capability === 'tts' && ((s.tools && s.tools.length) || (s.tool_choice && s.tool_choice !== 'none'))) return refuseEvent('tools_not_supported');
        if (capability === 'stt' && s.audio?.input?.turn_detection !== null) return refuseEvent('invalid_value');
        if (capability === 'stt' && s.audio?.input?.transcription?.model !== sim.models.stt) return refuseEvent('invalid_value');
        if (capability === 'tts' && s.audio?.output?.voice !== sim.voice) return refuseEvent('invalid_value');
        return emit('session.updated', { session: s });
      }
      if (capability === 'stt') {
        if (event.type === 'input_audio_buffer.append') { buffer.push(Buffer.from(event.audio, 'base64')); return; }
        if (event.type === 'input_audio_buffer.commit') {
          if (committed) return refuseEvent('invalid_request_error');
          const pcm = Buffer.concat(buffer); buffer = [];
          if (!pcm.length) return refuseEvent('input_audio_buffer_commit_empty');
          committed = id('item');
          emit('input_audio_buffer.committed', { item_id: committed, previous_item_id: null });
          if (fault.kind === 'error_event') return refuseEvent(fault.code);
          const text = await sim.transcript(pcm, entry);
          emit('conversation.item.input_audio_transcription.delta', { item_id: committed, content_index: 0, delta: text.slice(0, 3) });
          if (fault.kind === 'flood') for (let i = 0; i < fault.count; i++) emit('vendor.noise', { pad: 'x'.repeat(fault.size || 1) });
          if (fault.kind === 'close_mid') return ws.terminate();
          if (fault.kind === 'stall') await sleep(fault.delayMs);
          if (fault.kind === 'done_status') return emit('conversation.item.input_audio_transcription.failed',
            { item_id: committed, content_index: 0, error: { code: fault.code } });
          emit('conversation.item.input_audio_transcription.completed', { item_id: fault.kind === 'wrong_item' ? 'item_other' : committed,
            content_index: 0, transcript: text });
          return;
        }
        return refuseEvent('invalid_event');
      }
      if (event.type === 'conversation.item.create') {
        const text = event.item?.content?.[0]?.text;
        if (item || typeof text !== 'string' || !text) return refuseEvent('invalid_value');
        item = text; emit('conversation.item.added', { item: { id: id('item') } }); emit('conversation.item.done', { item: { id: 'x' } });
        return;
      }
      if (event.type === 'response.cancel') {
        // As the Mac service: no active response (none yet, or already done) is an error.
        if (!responseId || finished) return refuseEvent('response_cancel_not_active');
        cancelled = true; sim.cancels = (sim.cancels || 0) + 1;
        if (fault.kind === 'ignore_cancel') return;
        finished = true;
        emit('response.done', { response: { id: responseId, status: 'cancelled' } });
        if (fault.kind === 'late_after_cancel') for (let i = 0; i < 5; i++) emit('response.output_audio.delta', { response_id: responseId, delta: Buffer.alloc(100).toString('base64') });
        return;
      }
      if (event.type !== 'response.create') return refuseEvent('invalid_event');
      if (!item || responseId) return refuseEvent('invalid_request_error');
      responseId = id('resp');
      const index = sim.tts.length; sim.tts.push(item);
      const ids = { response_id: responseId, item_id: id('item'), output_index: 0, content_index: 0 };
      emit('response.created', { response: { id: responseId, status: 'in_progress' } });
      if (fault.kind === 'error_event') return refuseEvent(fault.code);
      if (fault.kind === 'function_call') {
        emit('response.output_item.added', { response_id: responseId, output_index: 0, item: { type: 'function_call', name: 'x' } });
        emit('response.function_call_arguments.delta', { response_id: responseId, delta: '{}' });
      }
      emit('response.output_item.added', { response_id: responseId, output_index: 0, item: { id: ids.item_id, type: 'message', role: 'assistant' } });
      emit('response.content_part.added', { ...ids, part: { type: 'audio', transcript: '' } });
      if (fault.kind === 'text_output') emit('response.output_text.delta', { ...ids, delta: 'hi' });
      if (fault.kind === 'oversize') emit('response.output_audio.delta', { ...ids, delta: 'A'.repeat(300 * 1024) });
      if (fault.kind === 'flood') for (let i = 0; i < fault.count; i++) emit('vendor.noise', { pad: 'x'.repeat(fault.size || 1) });
      const audio = sim.speech(item, index);
      for (let at = 0; at < audio.length; at += 2400) {
        if ((cancelled && fault.kind !== 'ignore_cancel') || ws.readyState !== 1) return;
        emit('response.output_audio.delta', { ...ids, delta: audio.subarray(at, at + 2400).toString('base64') });
        if (fault.kind === 'close_mid' && at >= 2400) return ws.terminate();
        if (fault.kind === 'stall' && at === 0) await sleep(fault.delayMs);
        if (fault.kind !== 'burst') await sleep(1);
      }
      if (cancelled) return;
      emit('response.output_audio.done', ids);
      const transcript = fault.kind === 'paraphrase' ? 'Something else entirely.' : item;
      if (fault.kind !== 'no_transcript') {
        emit('response.output_audio_transcript.delta', { ...ids, delta: transcript });
        emit('response.output_audio_transcript.done', { ...ids, transcript });
      }
      emit('response.content_part.done', { ...ids, part: { type: 'audio', transcript } });
      emit('response.output_item.done', { response_id: responseId, output_index: 0, item: { id: ids.item_id, type: 'message' } });
      if (fault.kind === 'done_status') return emit('response.done', { response: { id: responseId, status: fault.status,
        status_details: { error: { code: fault.code } } } });
      finished = true;
      emit('response.done', { response: { id: responseId, status: 'completed' } });
    });
  };
  const sockets = new Set();
  const error = (res, status, code) => { res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message: 'simulated' } })); };
  const handler = async (req, res) => {
    const url = new URL(req.url, 'https://' + sim.host);
    const capability = url.pathname === '/health/ready/stt' || url.pathname === '/v1/audio/transcriptions' ? 'stt'
      : url.pathname === '/health/ready/tts' || url.pathname === '/v1/audio/speech' ? 'tts' : null;
    const entry = { method: req.method, path: url.pathname, capability, host: req.headers.host, auth: req.headers.authorization || null };
    sim.requests.push(entry);
    const fault = capability && !url.pathname.startsWith('/health') ? sim.fault[capability] : null;
    if (fault?.kind === 'hang_upload') { req.on('close', () => sim.aborted++); return; }
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    // Exact Host (the approved name and port) and no browser Origin.
    if (req.headers.host !== sim.host) return error(res, 421, 'invalid_request_error');
    if (req.headers.origin !== undefined && !['cors', 'origin_accepted'].includes(fault?.kind)) return error(res, 403, 'permission_denied');
    if (!capability) return error(res, 404, 'not_found');
    if (req.headers.authorization !== 'Bearer ' + sim.tokens[capability]) return error(res, 401, 'authentication_error');
    if (url.pathname.startsWith('/health/')) {
      if (req.method !== 'GET') return error(res, 405, 'invalid_request_error');
      const h = sim.health[capability] || {};
      if (h.kind === 'missing_route') return error(res, 404, 'not_found');
      if (h.kind === 'unauthorized') return error(res, 401, 'authentication_error');
      if (h.kind === 'status') return error(res, h.status, h.code);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (h.kind === 'loading') return res.end(JSON.stringify({ protocol: 'pentacle-speech/1', capability, ready: false, reason: 'model_loading' }));
      if (h.kind === 'malformed') return res.end('{"protocol":"pentacle-speech/1",');
      const value = record(capability, sim);
      if (h.kind === 'revision') value.revision = 'rev-changed';
      if (h.kind === 'missing_field') delete value.max_concurrent_requests;
      if (h.kind === 'http_only') value.protocols = ['openai-http'];
      if (h.kind === 'oversize') value.padding = 'x'.repeat(17 * 1024);
      return res.end(JSON.stringify(value));
    }
    if (req.method !== 'POST') return error(res, 405, 'invalid_request_error');
    if (fault?.kind === 'status') return error(res, fault.status, fault.code);
    if (fault?.kind === 'redirect') { res.writeHead(307, { location: 'https://example.test/elsewhere' }); return res.end(); }
    if (fault?.kind === 'first_byte') await sleep(fault.delayMs);
    if (res.destroyed) return;
    sim.active++;
    try {
      if (capability === 'stt') {
        const fields = multipart(body, req.headers['content-type']);
        if (fault?.kind === 'multipart' || !fields || fields.model !== sim.models.stt || fields.response_format !== 'json'
            || !Buffer.isBuffer(fields.file)) return error(res, 400, 'invalid_request_error');
        const wav = fields.file;
        if (wav.subarray(0, 4).toString() !== 'RIFF' || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 24000
            || wav.readUInt16LE(34) !== 16) return error(res, 415, 'unsupported_format');
        const pcm = wav.subarray(44);
        const text = await sim.transcript(pcm, entry);
        res.writeHead(200, { 'content-type': 'application/json', ...(fault?.kind === 'cors' ? { 'access-control-allow-origin': '*' } : {}) });
        return res.end(JSON.stringify({ text }));
      }
      let input;
      try { input = JSON.parse(body); } catch { return error(res, 400, 'invalid_request_error'); }
      if (!input || input.model !== sim.models.tts || input.voice !== sim.voice || input.response_format !== 'pcm'
          || typeof input.input !== 'string' || !input.input || input.input.length > 1600) return error(res, 400, 'invalid_request_error');
      const index = sim.tts.length; sim.tts.push(input.input); entry.input = input.input;
      let audio = sim.speech(input.input, index);
      if (fault?.kind === 'odd_byte') audio = Buffer.concat([audio, Buffer.from([1])]);
      if (fault?.kind === 'short_eof') audio = audio.subarray(0, fault.bytes);
      res.writeHead(200, { 'content-type': 'audio/pcm', ...(fault?.kind === 'cors' ? { 'access-control-allow-origin': '*' } : {}) });
      let sent = 0;
      while (sent < audio.length) {
        if (res.destroyed) { sim.aborted++; return; }
        const size = Math.max(1, Math.floor(random() * 2400));
        const piece = audio.subarray(sent, sent + size);
        res.write(piece); sent += piece.length;
        if (fault?.kind === 'abort' && sent >= fault.afterBytes) { res.destroy(); return; }
        if (fault?.kind === 'stall' && sent >= fault.afterBytes) { await sleep(fault.delayMs); fault.kind = 'stalled'; }
        await sleep(1);
      }
      res.end();
    } finally { sim.active--; }
  };
  let server = null;
  const listen = port => new Promise((resolve, reject) => {
    server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => { handler(req, res).catch(() => res.destroy()); });
    server.on('upgrade', upgrade);
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
  const close = () => new Promise(r => { if (!server) return r(); for (const c of wss.clients) c.terminate(); for (const s of sockets) s.destroy(); server.close(() => r()); server = null; });
  // Each capability's token in its own private file, as the operator would.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-sim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  sim.tokenFile = {};
  for (const c of ['stt', 'tts']) {
    sim.tokenFile[c] = path.join(dir, c + '.token');
    fs.writeFileSync(sim.tokenFile[c], sim.tokens[c], { mode: 0o600 });
  }
  sim.port = await listen(0);
  sim.host = name + ':' + sim.port;
  sim.origin = 'https://' + sim.host;
  sim.sleep = close;                    // Mac asleep: connections refused
  sim.wake = () => listen(sim.port);    // recovery on the same address
  t.after(close);
  // A local profile object for this service, as the loader would produce.
  sim.profile = (capability, change = {}) => ({ id: 'mac-' + capability, capability, route: 'local', protocol: 'openai-http',
    origin: sim.origin, host: name, base: sim.origin + '/v1', model: sim.models[capability],
    voice: capability === 'tts' ? sim.voice : null, dialect: 'contract', credentialFile: sim.tokenFile[capability],
    credentialIdentity: 'sim:' + capability, enrolled: ['127.0.0.1'], ca: null, expectedRevision: sim.revision,
    receiptFile: null, ...change });
  sim.reset = () => { sim.fault = {}; sim.health = {}; sim.wsFault = {}; };
  return sim;
}

module.exports = { speechSimulator, multipart, seeded, NAMES, requestId: () => crypto.randomUUID() };
