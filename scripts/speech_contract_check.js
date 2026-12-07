#!/usr/bin/env node
'use strict';
// Client-side contract suite for one local speech profile (Wave 2a packet
// section 6). Run it against the simulator in CI and against your own Mac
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
const { classifyResponse } = require('../server/speech/readiness');
const { errorFrom, boundedBytes, wav, BYTES_PER_SECOND } = require('../server/speech/contract');
const { STT, TTS } = require('../server/speech/router');

const BAD_TOKEN = 'pentacle-contract-check-invalid-credential';
const FOREIGN_ORIGIN = 'https://contract-check.invalid';
const SAMPLE_TEXT = 'This is the Pentacle speech contract check.';
const REQUEST_MS = 5000;

// One second of a quiet 440 Hz tone, PCM16 mono 24 kHz.
function tone() {
  const pcm = Buffer.alloc(BYTES_PER_SECOND);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * 2000), i * 2);
  return pcm;
}

// The fixed, bounded list of requests for a profile's capability.
function plan(profile) {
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
    contract_suite: 'pass', accuracy: null, created_at: new Date().toISOString() } : null;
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
  writeReceipt(receiptOut, result.receipt);
  console.log('Contract check passed; receipt written to ' + receiptOut + ' (accuracy: null).');
  return 0;
}

if (require.main === module) main().then(code => { process.exitCode = code; });

module.exports = { runContractCheck, plan, main };
