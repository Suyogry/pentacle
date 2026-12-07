#!/usr/bin/env node
'use strict';
// Client-side contract suite for one local speech profile (Wave 2a packet
// section 6; Realtime WebSocket profiles per Wave 2b packet section 5). Run it against the simulator in CI and against your own Mac
// speech service before Pentacle may route speech there:
//
//   node scripts/speech_contract_check.js --profiles FILE --profile ID --receipt-out PATH
//
// It loads FILE with the production profile loader and sends every request
// through the production transport (enrolled-address pinning, the profile's
// CA, credential binding). It prints the bounded request list first, makes only
// those requests, and never sends anything to a cloud profile. When every
// check passes it writes a qualification receipt (0600) with
// `contract_suite: "pass"` and `accuracy: null`: a local STT profile still
// needs the accuracy run before it is selected automatically.
//
// A clean but truncated short audio stream cannot be seen from the client; it
// is a service-side test item (see the Mac service contract).
const fs = require('node:fs');
const path = require('node:path');
const { loadProfiles, credentialFor } = require('../server/speech/profiles');
const { Transport, encodeForm } = require('../server/speech/transport');
const { OpenAISpeech } = require('../server/speech/openai');
const { RealtimeSpeech } = require('../server/speech/realtime');
const { classifyResponse } = require('../server/speech/readiness');
const { errorFrom, boundedBytes, wav, BYTES_PER_SECOND } = require('../server/speech/contract');
const { STT, TTS } = require('../server/speech/router');

const BAD_TOKEN = 'pentacle-contract-check-invalid-credential';
const FOREIGN_ORIGIN = 'https://contract-check.invalid';
const SAMPLE_TEXT = 'This is the Pentacle speech contract check.';
// Several sentences, so a sentence-at-a-time engine is still generating when
// the cancel arrives (a one-sentence reply can finish before it).
const CANCEL_TEXT = 'This is the Pentacle cancel check. It has several sentences. Each one takes the engine a moment to '
  + 'generate. The service should stop when asked. It must not keep speaking after a cancel. This is the last sentence.';
const REQUEST_MS = 5000;

// One second of a quiet 440 Hz tone, PCM16 mono 24 kHz.
function tone() {
  const pcm = Buffer.alloc(BYTES_PER_SECOND);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * 2000), i * 2);
  return pcm;
}

// The fixed, bounded list of requests for a profile's capability.
function plan(profile) {
  if (profile.protocol === 'openai-realtime-ws') return realtimePlan(profile);
  const c = profile.capability;
  const op = c === 'stt' ? 'POST /v1/audio/transcriptions' : 'POST /v1/audio/speech';
  return [
    { id: 'health', request: 'GET /health/ready/' + c, expect: 'a complete ready record for this model and revision' },
    { id: 'health_unauthenticated', request: 'GET /health/ready/' + c + ' without a credential', expect: '401 authentication_error' },
    { id: 'valid', request: op + (c === 'stt' ? ' (1 s WAV tone)' : ' ("' + SAMPLE_TEXT + '")'),
      expect: c === 'stt' ? 'a JSON transcript within 3 s' : 'streamed PCM16, first byte within 1.5 s' },
    { id: 'wrong_credential', request: op + ' with an invalid credential', expect: '401 authentication_error' },
    { id: 'invalid_input', request: op + (c === 'stt' ? ' without the model field' : ' with an unknown voice'), expect: '4xx input error' },
    { id: 'origin_refused', request: op + ' with a browser Origin header', expect: 'refused, no CORS allowance' },
  ];
}

// Realtime profiles (Wave 2b): readiness is still HTTP; every other check is
// one socket attempt on /v1/realtime.
function realtimePlan(profile) {
  const c = profile.capability;
  const socket = 'WSS /v1/realtime' + (c === 'stt' ? '?intent=transcription' : '?model=' + profile.model);
  const steps = [
    { id: 'health', request: 'GET /health/ready/' + c, expect: 'a complete ready record declaring openai-realtime-ws' },
    { id: 'health_unauthenticated', request: 'GET /health/ready/' + c + ' without a credential', expect: '401 authentication_error' },
    { id: 'valid', request: socket + (c === 'stt' ? ' (1 s tone, one commit)' : ' ("' + SAMPLE_TEXT + '")'),
      expect: c === 'stt' ? 'one completed transcription for the committed item' : 'audio, then a transcript equal to the input' },
    { id: 'wrong_credential', request: socket + ' with an invalid credential', expect: 'upgrade refused with 401' },
    { id: 'invalid_input', request: socket + (c === 'stt' ? ' with an unknown transcription model' : ' with an unknown voice'),
      expect: 'an error event' },
    { id: 'origin_refused', request: socket + ' with a browser Origin header', expect: 'upgrade refused' },
  ];
  if (c === 'tts') steps.push({ id: 'cancel', request: socket + ', response.cancel after the first audio',
    expect: 'response.done cancelled within 2 s' });
  return steps;
}

// A raw socket for the negative checks. One persistent listener collects
// every event (none can be lost between waits); `until(stop, ms)` resolves
// with the first collected event matching `stop`, or null on timeout/close.
async function rawSocket(transport, profile, headers) {
  const capability = profile.capability;
  const url = 'wss://' + profile.origin.slice('https://'.length) + '/v1/realtime'
    + (capability === 'stt' ? '?intent=transcription' : '?model=' + encodeURIComponent(profile.model));
  const ws = await transport.socket(profile, url, { headers, handshakeMs: REQUEST_MS, maxPayload: 256 * 1024 });
  const seen = []; let closed = false; let wake = null;
  ws.on('message', data => { let e; try { e = JSON.parse(data.toString()); } catch { return; } if (seen.length < 4096) seen.push(e); wake?.(); });
  ws.on('close', () => { closed = true; wake?.(); });
  ws.on('error', () => {});
  let read = 0;
  ws.until = async (stop, ms = REQUEST_MS) => {
    const deadline = Date.now() + ms;
    for (;;) {
      while (read < seen.length) { const e = seen[read++]; if (stop(e)) return e; }
      const left = deadline - Date.now();
      if (closed || left <= 0) return null;
      await new Promise(resolve => { const timer = setTimeout(resolve, left); wake = () => { clearTimeout(timer); wake = null; resolve(); }; });
    }
  };
  return ws;
}

async function realtimeCheck(id, { profile, loaded, transport }) {
  const c = profile.capability;
  const key = credentialFor(profile, loaded);
  if (id === 'valid') {
    // Held mode: the transcript must equal the input before any audio counts.
    const adapter = new RealtimeSpeech({ profile, loaded, transport, verbatim: () => false });
    if (c === 'stt') {
      try { const text = await adapter.transcribe(tone(), { timeoutMs: STT.localMs }); return typeof text === 'string' ? null : 'no transcript'; }
      catch (error) { return error.kind === 'empty' ? null : 'transcription failed: ' + (error.code || error.kind); }
    }
    let bytes = 0;
    try { for await (const pcm of adapter.synthesize(SAMPLE_TEXT, { firstByteMs: TTS.localFirstByteMs, stallMs: 2000, totalMs: 45000 })) bytes += pcm.length; }
    catch (error) { return 'synthesis failed: ' + (error.code || error.kind); }
    return bytes > 0 ? null : 'no audio';
  }
  if (id === 'wrong_credential' || id === 'origin_refused') {
    const headers = id === 'wrong_credential' ? bearer(BAD_TOKEN) : { ...bearer(key), Origin: FOREIGN_ORIGIN };
    try { const ws = await rawSocket(transport, profile, headers); ws.terminate(); return 'the upgrade was accepted'; }
    catch (error) {
      if (id === 'origin_refused') return error.kind && error.kind !== 'transport' ? null : 'request failed: ' + (error.code || error.message);
      return error.kind === 'auth' ? null : 'refused as ' + (error.kind || error.message);
    }
  }
  const ws = await rawSocket(transport, profile, bearer(key));
  try {
    const send = event => ws.send(JSON.stringify(event));
    if (id === 'invalid_input') {
      if (c === 'stt') send({ type: 'session.update', session: { type: 'transcription', audio: { input: {
        format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'pentacle-contract-check-unknown-model' }, turn_detection: null } } } });
      else send({ type: 'session.update', session: { type: 'realtime', tools: [], tool_choice: 'none',
        audio: { output: { voice: 'pentacle-contract-check-unknown-voice', format: { type: 'audio/pcm', rate: 24000 } } } } });
      const event = await ws.until(e => e.type === 'error' || e.type === 'session.updated');
      return event?.type === 'error' ? null : 'the invalid session was ' + (event ? 'accepted' : 'not answered');
    }
    if (id === 'cancel') {
      send({ type: 'session.update', session: { type: 'realtime', tools: [], tool_choice: 'none',
        audio: { output: { voice: profile.voice, format: { type: 'audio/pcm', rate: 24000 } } } } });
      send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: CANCEL_TEXT }] } });
      send({ type: 'response.create' });
      const first = await ws.until(e => e.type === 'response.output_audio.delta' || e.type === 'response.done' || e.type === 'error');
      if (first?.type !== 'response.output_audio.delta') return 'no audio before cancel';
      send({ type: 'response.cancel' });
      const done = await ws.until(e => e.type === 'response.done' || (e.type === 'error' && e.error?.code === 'response_cancel_not_active'), 2000);
      if (done?.type === 'error' || done?.response?.status === 'completed') return 'the response completed before the cancel arrived; cancellation was not observed';
      return done?.response?.status === 'cancelled' ? null : 'no cancelled response.done within 2 s';
    }
    throw new Error('unknown check ' + id);
  } finally { ws.terminate(); }
}

function bearer(token) { return { Authorization: 'Bearer ' + token }; }
function cors(response) { return response.headers.get('access-control-allow-origin'); }
async function drain(response) { try { await boundedBytes(response.body, 64 * 1024); } catch { /* bounded */ } }

// A raw request with its own deadline, through the production transport.
async function raw(transport, profile, pathname, options) {
  const signal = AbortSignal.timeout(REQUEST_MS);
  return transport.request(profile, profile.origin + pathname, { ...options, signal });
}

async function sttForm(profile, { model = true } = {}) {
  const form = new FormData();
  if (model) form.set('model', profile.model);
  form.set('file', new Blob([wav(tone())], { type: 'audio/wav' }), 'utterance.wav');
  form.set('response_format', 'json');
  return encodeForm(form);
}

async function expectStatus(response, kinds, dialect = 'contract') {
  if (cors(response)) { await drain(response); return 'response allows cross-origin access (' + cors(response) + ')'; }
  if (response.ok) { await drain(response); return 'accepted (' + response.status + ')'; }
  const error = await errorFrom(response, dialect);
  return kinds.includes(error.kind) ? null : 'status ' + response.status + ' classified as ' + error.kind;
}

async function check(id, { profile, loaded, transport }) {
  const c = profile.capability;
  if (profile.protocol === 'openai-realtime-ws' && !['health', 'health_unauthenticated'].includes(id)) {
    return realtimeCheck(id, { profile, loaded, transport });
  }
  const key = credentialFor(profile, loaded);
  const opPath = c === 'stt' ? '/v1/audio/transcriptions' : '/v1/audio/speech';
  const body = async (credential, extra = {}) => {
    if (c === 'stt') {
      const form = await sttForm(profile, extra);
      return { method: 'POST', body: form.body, headers: { ...bearer(credential), 'Content-Type': form.contentType } };
    }
    return { method: 'POST', headers: { ...bearer(credential), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: profile.model, voice: extra.voice || profile.voice, input: SAMPLE_TEXT, response_format: 'pcm' }) };
  };
  if (id === 'health') {
    const response = await raw(transport, profile, '/health/ready/' + c, { method: 'GET', headers: bearer(key) });
    if (cors(response)) { await drain(response); return 'health allows cross-origin access'; }
    const result = await classifyResponse(response, profile);
    return result.outcome === 'good' ? null : 'health ' + result.outcome + (result.reason ? ' (' + result.reason + ')' : '');
  }
  if (id === 'health_unauthenticated') {
    return expectStatus(await raw(transport, profile, '/health/ready/' + c, { method: 'GET' }), ['auth']);
  }
  if (id === 'valid') {
    const adapter = new OpenAISpeech({ profile, loaded, transport });
    if (c === 'stt') {
      try { const text = await adapter.transcribe(tone(), { timeoutMs: STT.localMs }); return typeof text === 'string' ? null : 'no transcript'; }
      catch (error) { return error.kind === 'empty' ? null : 'transcription failed: ' + (error.code || error.kind); }
    }
    let bytes = 0, pieces = 0;
    try {
      for await (const pcm of adapter.synthesize(SAMPLE_TEXT, { firstByteMs: TTS.localFirstByteMs, stallMs: 2000, totalMs: 45000 })) {
        bytes += pcm.length; pieces++;
      }
    } catch (error) { return 'synthesis failed: ' + (error.code || error.kind); }
    return bytes > 0 && pieces > 0 ? null : 'no audio';
  }
  if (id === 'wrong_credential') return expectStatus(await raw(transport, profile, opPath, await body(BAD_TOKEN)), ['auth']);
  if (id === 'invalid_input') {
    const request = c === 'stt' ? await body(key, { model: false }) : await body(key, { voice: 'pentacle-contract-check-unknown-voice' });
    return expectStatus(await raw(transport, profile, opPath, request), ['input']);
  }
  if (id === 'origin_refused') {
    const request = await body(key);
    request.headers.Origin = FOREIGN_ORIGIN;
    const response = await raw(transport, profile, opPath, request);
    if (cors(response)) { await drain(response); return 'response allows cross-origin access (' + cors(response) + ')'; }
    await drain(response);
    return response.ok ? 'a request with a browser Origin was accepted' : null;
  }
  throw new Error('unknown check ' + id);
}

// Runs the suite. `transport` is a module-API seam for the simulator tests.
async function runContractCheck({ loaded, profileId, transport = new Transport(), log = console.log }) {
  const profile = loaded.profiles.find(p => p.id === profileId);
  if (!profile) throw Object.assign(new Error('profile not found: ' + profileId), { code: 'voice_speech_profile_unknown' });
  if (profile.route !== 'local') throw Object.assign(new Error('only local profiles are checked; ' + profileId + ' is cloud'), { code: 'voice_speech_profile_cloud' });
  const steps = plan(profile);
  log('Requests (all to ' + profile.origin + ', enrolled ' + profile.enrolled.join(', ') + '):');
  for (const step of steps) log('  ' + step.id + ': ' + step.request + ' -> expect ' + step.expect);
  const results = [];
  for (const step of steps) {
    let problem;
    try { problem = await check(step.id, { profile, loaded, transport }); }
    catch (error) { problem = 'request failed: ' + (error.code || error.message); }
    results.push({ id: step.id, pass: !problem, problem: problem || null });
    log((problem ? 'FAIL ' : 'PASS ') + step.id + (problem ? ': ' + problem : ''));
  }
  const pass = results.every(r => r.pass);
  const receipt = pass ? { receipt: 'pentacle-speech-qualification/1', capability: profile.capability, model: profile.model,
    revision: profile.expectedRevision, origin: profile.origin, enrolled_addresses: [...profile.enrolled],
    protocol: profile.protocol, contract_suite: 'pass', accuracy: null,
    // A Realtime TTS pass proved the transcript equals the input (held mode).
    ...(profile.protocol === 'openai-realtime-ws' && profile.capability === 'tts' ? { verbatim_tts: true } : {}),
    created_at: new Date().toISOString() } : null;
  return { pass, results, receipt };
}

function writeReceipt(file, receipt) {
  const temp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid);
  fs.writeFileSync(temp, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (!['--profiles', '--profile', '--receipt-out'].includes(key) || value === undefined) return null;
    out[key.slice(2)] = value;
  }
  return out.profiles && out.profile && out['receipt-out'] ? out : null;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const options = args(argv);
  if (!options) {
    console.error('usage: node scripts/speech_contract_check.js --profiles FILE --profile ID --receipt-out PATH');
    return 2;
  }
  const receiptOut = path.resolve(options['receipt-out']);
  let loaded;
  try {
    loaded = loadProfiles({ ...env, PENTACLE_VOICE_SPEECH_PROFILES: path.resolve(options.profiles) },
      { keyFile: env.PENTACLE_VOICE_OPENAI_KEY_FILE || null });
  } catch (error) { console.error('profiles refused: ' + (error.code || error.message)); return 2; }
  let result;
  try { result = await runContractCheck({ loaded, profileId: options.profile }); }
  catch (error) { console.error(error.code || error.message); return 2; }
  if (!result.pass) { console.log('Contract check failed; no receipt written.'); return 1; }
  // An accuracy result is bound to attempt 1 and cannot be re-earned: never
  // overwrite a receipt that carries one.
  try {
    if (JSON.parse(fs.readFileSync(receiptOut, 'utf8')).accuracy != null) {
      console.error('The existing receipt carries an accuracy result; write the new receipt to another path.'); return 2;
    }
  } catch { /* absent or unreadable: nothing to keep */ }
  writeReceipt(receiptOut, result.receipt);
  console.log('Contract check passed; receipt written to ' + receiptOut + ' (accuracy: null).');
  return 0;
}

if (require.main === module) main().then(code => { process.exitCode = code; });

module.exports = { runContractCheck, plan, main };
