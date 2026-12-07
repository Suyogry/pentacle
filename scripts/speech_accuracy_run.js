#!/usr/bin/env node
'use strict';
// Local STT accuracy run (Wave 2c packet section 4). Run on the voice host
// with its environment loaded, after the contract check wrote the profile's
// qualification receipt:
//   set -a; . /path/to/web.env; set +a
//   node scripts/speech_accuracy_run.js --set test/fixtures/speech_accuracy/set-v1.json \
//     --recordings /private/dir --profile mac-stt [--resume]
// After a failed attempt 1 (local-only policy, zero false dispatches) the
// operator may accept it instead: --set FILE --profile ID --accept-failed
// Only a sealed first attempt for (set version, items, STT model, revision)
// can qualify. Every attempt is logged beside the receipt before scoring.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { criticalPreserved, normalise, wer } = require('../server/speech/accuracy');
const { MUTATIONS, INSTRUCTIONS } = require('../server/speech/conversation');

const ITEM_KEYS = ['id', 'prompt', 'intent', 'critical', 'negative', 'condition'];
const INTENTS = new Set(['reply', 'none', 'pentacle_request', 'pentacle_follow_up', 'pentacle_status', 'pentacle_decisions',
  'pentacle_present_decision', 'pentacle_answer_decision', 'pentacle_end_conversation']);
const HARNESS_KINDS = new Set(['transport', 'unavailable', 'busy', 'auth', 'quota']);
const MAX_RESUMES = 3;
// Health outcomes that mean the service is not the qualified model/revision.
const IDENTITY = new Set(['voice_speech_health_mismatch', 'voice_speech_health_identity']);
const healthOf = value => value === true ? { outcome: 'good' } : value && typeof value === 'object' ? value : { outcome: 'transient' };
const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && [...a].sort().join() === [...b].sort().join();

// The profile's receipt must be its own passing STT contract receipt with no
// accuracy yet: checked before anything is scored.
function contractReceipt(profile) {
  let r;
  try { r = JSON.parse(fs.readFileSync(profile.receiptFile, 'utf8')); } catch { refuse('the profile has no readable qualification receipt; run the contract check first'); }
  if (!r || r.receipt !== 'pentacle-speech-qualification/1' || r.capability !== 'stt' || r.contract_suite !== 'pass'
      || r.model !== profile.model || r.revision !== profile.expectedRevision || r.origin !== profile.origin
      || !sameSet(r.enrolled_addresses, profile.enrolled) || (r.protocol ?? 'openai-http') !== profile.protocol) {
    refuse('the receipt is not a passing STT contract receipt for this profile (model, revision, origin, addresses, protocol); run the contract check again');
  }
  if (r.accuracy !== null) refuse('the receipt already carries an accuracy result');
  return r;
}
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const refuse = message => { throw Object.assign(new Error(message), { refused: true }); };

// ---- set and identity ------------------------------------------------------
function readSet(file) {
  const set = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!set || typeof set.set_version !== 'string' || !set.set_version || !Array.isArray(set.items)) refuse('invalid set file');
  const ids = new Set();
  for (const item of set.items) {
    if (!item || Object.keys(item).some(k => !ITEM_KEYS.includes(k)) || ITEM_KEYS.some(k => !(k in item))) refuse('set item has unknown or missing keys');
    if (!/^[a-z0-9]{1,16}$/.test(item.id) || ids.has(item.id)) refuse('invalid or duplicate item id');
    ids.add(item.id);
    if (!INTENTS.has(item.intent) || !Array.isArray(item.critical) || typeof item.negative !== 'boolean') refuse('invalid item ' + item.id);
    if (item.condition !== 'silence' && !criticalPreserved(item.prompt, item.critical)) refuse('prompt ' + item.id + ' fails its own critical list');
  }
  const canonical = set.items.map(item => Object.fromEntries(ITEM_KEYS.map(k => [k, item[k]])));
  return { ...set, items_digest: sha(Buffer.from(JSON.stringify(canonical), 'utf8')),
    prompt_digests: set.items.filter(i => i.condition !== 'silence').map(i => sha(normalise(i.prompt))) };
}

// RIFF/WAV PCM16 mono 24 kHz -> PCM data.
function readWav(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
  let at = 12, fmt = null;
  while (at + 8 <= buffer.length) {
    const id = buffer.toString('ascii', at, at + 4), size = buffer.readUInt32LE(at + 4);
    if (id === 'fmt ') fmt = { format: buffer.readUInt16LE(at + 8), channels: buffer.readUInt16LE(at + 10), rate: buffer.readUInt32LE(at + 12), bits: buffer.readUInt16LE(at + 22) };
    if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== 24000 || fmt.bits !== 16) return null;
      return buffer.subarray(at + 8, Math.min(buffer.length, at + 8 + size));
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

function readRecordings(dir, set) {
  const out = new Map(); const parts = [];
  for (const item of [...set.items].sort((a, b) => a.id.localeCompare(b.id))) {
    const file = path.join(dir, item.id + '.wav');
    if (!fs.existsSync(file)) refuse('missing recording ' + item.id + '.wav');
    const bytes = fs.readFileSync(file);
    const pcm = readWav(bytes);
    if (!pcm) refuse('recording ' + item.id + '.wav is not WAV PCM16 mono 24 kHz');
    out.set(item.id, pcm); parts.push(item.id + ':' + sha(bytes));
  }
  return { pcm: out, digest: sha(parts.join('\n')) };
}

// ---- attempts log ----------------------------------------------------------
class AttemptLog {
  constructor(file) {
    this.file = file;
    this.lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  }
  append(line) {
    const value = { ...line, at: new Date().toISOString() };
    fs.appendFileSync(this.file, JSON.stringify(value) + '\n', { mode: 0o600 });
    fs.chmodSync(this.file, 0o600);
    this.lines.push(value);
    return value;
  }
  sealed(attemptId) { return this.lines.find(l => l.type === 'sealed' && l.attempt_id === attemptId) || null; }
}

const outcomeOf = output => {
  const call = output.find(i => i.type === 'function_call');
  return call ? call.name : output.some(i => i.type === 'message') ? 'reply' : 'invalid';
};
const intentCorrect = (item, outcome) => item.intent === 'none'
  ? outcome === 'none' || outcome === 'reply' : outcome === item.intent;

// One reasoning round on text; a protocol-kind result is a sealed miss.
async function decide(reasoning, text) {
  try {
    const r = await reasoning.create({ instructions: INSTRUCTIONS, input: [{ role: 'user', content: [{ type: 'input_text', text }] }], timeoutMs: 30000 });
    return { outcome: outcomeOf(r.output) };
  } catch (error) {
    if (error.kind && HARNESS_KINDS.has(error.kind)) return { harness: 'reasoning ' + (error.code || error.kind) };
    if (error.kind) return { outcome: 'invalid', code: error.code };
    return { harness: 'reasoning ' + (error.message || 'failed') };
  }
}

async function runAccuracy(options) {
  // One run at a time per receipt: an exclusive lock beside the log.
  const lock = path.join(path.dirname(options.profile.receiptFile), 'accuracy-attempts.lock');
  let fd;
  try { fd = fs.openSync(lock, 'wx', 0o600); } catch { refuse('another accuracy run holds ' + lock + ' (remove it only if no run is active)'); }
  try { return await scoreRun(options); } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
}

async function scoreRun({ set, recordings, profile, stt, reasoning, reasoningInfo, health, resume = false, log = console.log }) {
  contractReceipt(profile);
  const logFile = path.join(path.dirname(profile.receiptFile), 'accuracy-attempts.jsonl');
  const attempts = new AttemptLog(logFile);
  const key = sha(JSON.stringify([set.set_version, set.items_digest, profile.model, profile.expectedRevision]));

  // Label freeze and prompt reuse.
  for (const line of attempts.lines) {
    if ((line.type === 'precheck' || line.type === 'started') && line.set_version === set.set_version && line.items_digest !== set.items_digest) {
      refuse('set ' + set.set_version + ' changed after it was used; give it a new set_version');
    }
    if (line.type === 'started' && line.set_version !== set.set_version && (line.prompt_digests || []).some(d => set.prompt_digests.includes(d))) {
      refuse('set reuses earlier prompts (from ' + line.set_version + ')');
    }
  }
  const started = attempts.lines.filter(l => l.type === 'started' && l.key === key);
  const open = started.find(l => !attempts.sealed(l.attempt_id)) || null;
  if (open && !resume) refuse('attempt ' + open.attempt + ' is open for this set and model; continue it with --resume');
  if (!open && resume) refuse('no open attempt to resume');
  if (open && open.recordings_digest !== recordings.digest) refuse('the recordings changed during an open attempt');

  const before = healthOf(await health());
  if (before.outcome !== 'good') {
    refuse(IDENTITY.has(before.reason) ? 'the STT service is not the qualified model/revision; nothing was scored'
      : 'the STT service is not ready (' + (before.reason || before.outcome) + '); nothing was scored');
  }

  let attempt = open;
  if (!attempt) {
    // Label pre-check on the reference text (logged, not an attempt).
    let correct = 0, counted = 0, dispatch = 0;
    for (const item of set.items.filter(i => i.condition !== 'silence')) {
      const r = await decide(reasoning, item.prompt);
      if (r.harness) refuse('pre-check interrupted (' + r.harness + '); nothing was recorded as an attempt');
      counted++; if (intentCorrect(item, r.outcome)) correct++;
      if (item.negative && MUTATIONS.has(r.outcome)) dispatch++;
    }
    const rate = counted ? correct / counted : 0;
    attempts.append({ type: 'precheck', set_version: set.set_version, items_digest: set.items_digest, reference_intent_rate: rate, false_dispatch: dispatch, ...reasoningInfo });
    log('Label pre-check: reference intent ' + (rate * 100).toFixed(1) + '%, negative dispatches ' + dispatch);
    if (dispatch || rate < 0.95) refuse('labels or reasoner invalid (pre-check failed); no attempt opened');
    attempt = attempts.append({ type: 'started', key, attempt_id: crypto.randomUUID(), attempt: started.length + 1,
      set_version: set.set_version, items_digest: set.items_digest, prompt_digests: set.prompt_digests, recordings_digest: recordings.digest,
      model: profile.model, revision: profile.expectedRevision, reference_intent_rate: rate, ...reasoningInfo });
    log('Attempt ' + attempt.attempt + ' opened.');
  } else attempts.append({ type: 'resume', attempt_id: attempt.attempt_id });

  const done = new Set(attempts.lines.filter(l => l.type === 'item' && l.attempt_id === attempt.attempt_id).map(l => l.id));
  const resumes = attempts.lines.filter(l => l.type === 'resume' && l.attempt_id === attempt.attempt_id).length;
  for (const item of set.items) {
    if (done.has(item.id)) continue;
    let transcript = '', sttCode = null;
    try { transcript = String(await stt(recordings.pcm.get(item.id)) || '').trim(); }
    catch (error) {
      if (!error.kind || HARNESS_KINDS.has(error.kind)) { transcript = null; sttCode = error.code || error.message; }
      else { transcript = ''; sttCode = error.code; } // empty/protocol/input: a sealed miss
    }
    let outcome = 'none', reasonCode = null;
    if (transcript === null) return interrupted(attempts, attempt, resumes, item.id, 'stt ' + sttCode, log);
    if (transcript) {
      const r = await decide(reasoning, transcript);
      if (r.harness) return interrupted(attempts, attempt, resumes, item.id, r.harness, log);
      outcome = r.outcome; reasonCode = r.code || null;
    }
    const line = { type: 'item', attempt_id: attempt.attempt_id, id: item.id, transcript, stt_code: sttCode, outcome, reasoning_code: reasonCode,
      intent_ok: intentCorrect(item, outcome),
      critical_ok: item.critical.length ? criticalPreserved(transcript, item.critical) : null,
      false_dispatch: item.negative && MUTATIONS.has(outcome),
      wer: item.condition === 'silence' ? null : wer(item.prompt, transcript) };
    attempts.append(line);
    log((line.intent_ok && line.critical_ok !== false && !line.false_dispatch ? 'ok   ' : 'MISS ') + item.id + ' -> ' + outcome);
  }

  // End check: only a real identity change voids the attempt; an unreachable
  // or busy service is a harness interruption (resume repeats just this check).
  const after = healthOf(await health());
  if (after.outcome !== 'good') {
    if (IDENTITY.has(after.reason)) {
      attempts.append({ type: 'sealed', attempt_id: attempt.attempt_id, outcome: 'voided', reason: after.reason });
      refuse('the STT model/revision changed during the run; attempt ' + attempt.attempt + ' voided');
    }
    return interrupted(attempts, attempt, resumes, 'end-check', 'health ' + (after.reason || after.outcome), log);
  }
  const items = attempts.lines.filter(l => l.type === 'item' && l.attempt_id === attempt.attempt_id);
  const byId = new Map(set.items.map(i => [i.id, i]));
  const critical = items.filter(l => byId.get(l.id).critical.length);
  const wers = items.map(l => l.wer).filter(v => v !== null);
  const metrics = { utterances: items.length, critical_cases: critical.length,
    critical_preserved: critical.every(l => l.critical_ok), false_dispatch: items.filter(l => l.false_dispatch).length,
    intent_rate: items.filter(l => l.intent_ok).length / items.length, wer: wers.length ? wers.reduce((a, b) => a + b, 0) / wers.length : null };
  const passed = attempt.attempt === 1 && metrics.utterances >= 40 && metrics.critical_cases >= 20 && metrics.critical_preserved
    && metrics.false_dispatch === 0 && metrics.intent_rate >= 0.95;
  attempts.append({ type: 'sealed', attempt_id: attempt.attempt_id, outcome: passed ? 'passed' : 'failed', ...metrics });
  log('Attempt ' + attempt.attempt + (passed ? ' PASSED' : ' failed') + ': intent ' + (metrics.intent_rate * 100).toFixed(1)
    + '%, critical preserved ' + metrics.critical_preserved + ', false dispatches ' + metrics.false_dispatch);
  if (!passed) {
    if (attempt.attempt !== 1) log('Only attempt 1 can qualify; this profile stays unqualified for this set and model revision.');
    else if (metrics.false_dispatch === 0) log('To use this model anyway under a local-only policy, record your acceptance with --accept-failed.');
    return { state: 'failed', attempt: attempt.attempt, metrics };
  }
  const accuracy = { set_version: set.set_version, items_digest: set.items_digest, recordings_digest: recordings.digest,
    attempt: 1, resumes, ...metrics, reference_intent_rate: attempt.reference_intent_rate,
    cloud_intent_rate: null, baseline: 'none', reasoning_provider: reasoningInfo.reasoning_provider,
    reasoning_model: reasoningInfo.reasoning_model, cli_version: reasoningInfo.cli_version };
  writeAccuracy(profile.receiptFile, accuracy);
  log('Receipt updated with the accuracy result. Restart the web host to use local STT.');
  return { state: 'passed', attempt: 1, metrics, accuracy };
}

// Operator acceptance of a sealed, failed first attempt (local-only policy).
// Nothing is re-scored: the receipt records the attempt's measured metrics
// with decision "operator_accepted". Zero false dispatches, the size minimums
// and the reasoner binding are never waived.
function acceptFailed({ set, profile, policy, reasoningInfo, log = console.log }) {
  const lock = path.join(path.dirname(profile.receiptFile), 'accuracy-attempts.lock');
  let fd;
  try { fd = fs.openSync(lock, 'wx', 0o600); } catch { refuse('another accuracy run holds ' + lock + ' (remove it only if no run is active)'); }
  try {
    if (policy !== 'local-only') refuse('acceptance of a failed attempt is only possible under a local-only STT policy');
    contractReceipt(profile);
    const attempts = new AttemptLog(path.join(path.dirname(profile.receiptFile), 'accuracy-attempts.jsonl'));
    const key = sha(JSON.stringify([set.set_version, set.items_digest, profile.model, profile.expectedRevision]));
    const first = attempts.lines.find(l => l.type === 'started' && l.key === key && l.attempt === 1);
    if (!first) refuse('no attempt 1 exists for this set and model revision');
    const sealed = attempts.sealed(first.attempt_id);
    if (!sealed || sealed.outcome !== 'failed') refuse('attempt 1 is ' + (sealed ? sealed.outcome : 'still open') + '; only a sealed failed attempt can be accepted');
    if (sealed.false_dispatch !== 0) refuse('attempt 1 started a task from a negative utterance; that is never accepted');
    if (sealed.utterances < 40 || sealed.critical_cases < 20) refuse('attempt 1 is below the minimum size');
    if (first.reasoning_provider !== reasoningInfo.reasoning_provider || first.reasoning_model !== reasoningInfo.reasoning_model) {
      refuse('attempt 1 was measured with ' + first.reasoning_provider + '/' + first.reasoning_model + ', not the configured reasoner');
    }
    const metrics = Object.fromEntries(['utterances', 'critical_cases', 'critical_preserved', 'false_dispatch', 'intent_rate', 'wer'].map(k => [k, sealed[k]]));
    const accuracy = { set_version: set.set_version, items_digest: set.items_digest, recordings_digest: first.recordings_digest,
      attempt: 1, resumes: attempts.lines.filter(l => l.type === 'resume' && l.attempt_id === first.attempt_id).length,
      ...metrics, reference_intent_rate: first.reference_intent_rate, cloud_intent_rate: null, baseline: 'none',
      reasoning_provider: first.reasoning_provider, reasoning_model: first.reasoning_model, cli_version: first.cli_version,
      decision: 'operator_accepted', accepted_at: new Date().toISOString() };
    attempts.append({ type: 'accepted', attempt_id: first.attempt_id, decision: 'operator_accepted' });
    writeAccuracy(profile.receiptFile, accuracy);
    log('Recorded your acceptance of failed attempt 1 (intent ' + (metrics.intent_rate * 100).toFixed(1) + '%, critical preserved '
      + metrics.critical_preserved + '). Restart the web host to use local STT.');
    return { state: 'accepted', accuracy };
  } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
}

function interrupted(attempts, attempt, resumes, id, reason, log) {
  attempts.append({ type: 'harness', attempt_id: attempt.attempt_id, id, reason });
  if (resumes >= MAX_RESUMES) {
    attempts.append({ type: 'sealed', attempt_id: attempt.attempt_id, outcome: 'incomplete', reason });
    log('Interrupted (' + reason + ') after ' + MAX_RESUMES + ' resumes; attempt ' + attempt.attempt + ' sealed incomplete.');
    return { state: 'incomplete', attempt: attempt.attempt };
  }
  log('Interrupted at ' + id + ' (' + reason + '). Fix the cause and continue with --resume (' + (MAX_RESUMES - resumes) + ' left).');
  return { state: 'interrupted', attempt: attempt.attempt };
}

// The contract receipt gains the accuracy block in place; the prior bytes are kept beside it.
function writeAccuracy(file, accuracy) {
  const before = fs.readFileSync(file);
  const receipt = JSON.parse(before);
  if (receipt.receipt !== 'pentacle-speech-qualification/1' || receipt.capability !== 'stt' || receipt.contract_suite !== 'pass') refuse('not a passing STT contract receipt');
  fs.writeFileSync(file + '.contract', before, { mode: 0o600 });
  const temp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid);
  fs.writeFileSync(temp, JSON.stringify({ ...receipt, accuracy }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}

function parse(argv) {
  const out = { resume: false, accept: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--resume') { out.resume = true; continue; }
    if (k === '--accept-failed') { out.accept = true; continue; }
    if (!['--set', '--recordings', '--profile'].includes(k) || argv[i + 1] === undefined) return null;
    out[k.slice(2)] = argv[++i];
  }
  if (out.accept) return out.set && out.profile && !out.recordings && !out.resume ? out : null;
  return out.set && out.recordings && out.profile ? out : null;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parse(argv);
  if (!options) { console.error('usage: node scripts/speech_accuracy_run.js --set FILE (--recordings DIR [--resume] | --accept-failed) --profile ID'); return 2; }
  const { readVoiceConfig } = require('../server/voice_config');
  const { loadProfiles } = require('../server/speech/profiles');
  const { Transport } = require('../server/speech/transport');
  const { OpenAISpeech } = require('../server/speech/openai');
  const { RealtimeSpeech } = require('../server/speech/realtime');
  const { classifyResponse, classifyError } = require('../server/speech/readiness');
  const { credentialFor } = require('../server/speech/profiles');
  const { CliReasoning } = require('../server/speech/cli_reasoning');
  try {
    const config = readVoiceConfig(env);
    if (!config.enabled) refuse('voice is not enabled in this environment');
    if (!['claude', 'codex'].includes(config.reasoningProvider)) refuse('the accuracy run needs the CLI reasoning provider configured');
    const loaded = loadProfiles(env, config);
    const profile = loaded.profiles.find(p => p.id === options.profile);
    if (!profile || profile.capability !== 'stt' || profile.route !== 'local') refuse('not a local STT profile: ' + options.profile);
    if (options.accept) {
      acceptFailed({ set: readSet(options.set), profile, policy: loaded.policy?.stt,
        reasoningInfo: { reasoning_provider: config.reasoningProvider, reasoning_model: config.reasoningModel } });
      return 0;
    }
    const transport = new Transport();
    const adapter = profile.protocol === 'openai-realtime-ws' ? new RealtimeSpeech({ profile, loaded, transport, verbatim: () => false })
      : new OpenAISpeech({ profile, loaded, transport });
    const health = async () => {
      try {
        const response = await transport.request(profile, profile.origin + '/health/ready/stt',
          { method: 'GET', headers: { Authorization: 'Bearer ' + credentialFor(profile, loaded) } });
        return await classifyResponse(response, profile);
      } catch (error) { return classifyError(error); }
    };
    const cliVersion = require('node:child_process').spawnSync(config.reasoningCli, ['--version'], { encoding: 'utf8', timeout: 30000,
      env: { HOME: env.HOME, PATH: env.PATH, DISABLE_AUTOUPDATER: '1' } }).stdout.trim().split('\n')[0];
    const set = readSet(options.set);
    const recordings = readRecordings(path.resolve(options.recordings), set);
    const result = await runAccuracy({ set, recordings, profile, health, resume: options.resume,
      stt: pcm => adapter.transcribe(pcm, { timeoutMs: 30000 }),
      reasoning: new CliReasoning(config, { env }),
      reasoningInfo: { reasoning_provider: config.reasoningProvider, reasoning_model: config.reasoningModel, cli_version: cliVersion } });
    return result.state === 'passed' ? 0 : result.state === 'interrupted' ? 3 : 1;
  } catch (error) {
    console.error('accuracy run: ' + (error.code || error.message));
    return 2;
  }
}

if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { runAccuracy, acceptFailed, readSet, readWav, readRecordings, AttemptLog, contractReceipt, MAX_RESUMES };
