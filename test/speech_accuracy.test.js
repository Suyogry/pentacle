'use strict';
// Wave 2c: accuracy normaliser, recorder and scorer (packet sections 4 and 5).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { criticalPreserved, normalise, wer } = require('../server/speech/accuracy');
const { runAccuracy, acceptFailed, readSet, readWav, readRecordings, MAX_RESUMES } = require('../scripts/speech_accuracy_run');
const MISMATCH = { outcome: 'setup', reason: 'voice_speech_health_mismatch' };
const { encodeWav, createRecorder, prepareOut } = require('../scripts/speech_accuracy_record');
const { qualified } = require('../server/speech/readiness');

const SET = path.join(__dirname, 'fixtures/speech_accuracy/set-v1.json');
const REASONER = { reasoning_provider: 'claude', reasoning_model: 'haiku', cli_version: '2.1.337' };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const tmp = (t, prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('normaliser: ordered whole-word phrases, contractions, numbers and fixed equivalences', () => {
  const r03 = ['retry limit', '5', 'not 15'];
  assert.equal(criticalPreserved('Bump the retry limit to five, not fifteen.', r03), true);
  assert.equal(criticalPreserved('Bump the retry limit to fifteen, not five.', r03), false, 'swapped scope fails');
  assert.equal(criticalPreserved('Delete the three oldest files, nothing', ['not']), false, '"not" never matches inside "nothing"');
  assert.equal(criticalPreserved('Move the reminder to Thursday from Tuesday.', ['from tuesday', 'to thursday']), false, 'phrases must be in order');
  assert.equal(criticalPreserved('Move it from Tuesday to Thursday.', ['from tuesday', 'to thursday']), true);
  assert.equal(normalise('Don’t, can\'t, won\'t, I\'m'), 'do not can not will not i am');
  assert.equal(normalise('twenty-one, ninety nine, 2nd, 8MB, 8 MB, V.2, v2, okay, 30s'), '21 99 second 8 megabytes 8 megabytes version 2 version 2 ok 30 seconds');
  assert.equal(normalise('the 90s and 1990s'), 'the 90s and 1990s', 'decades stay decades');
  assert.equal(criticalPreserved('30 minutes instead of 60', ['timeout', '30 seconds', 'instead of 60']), false);
  assert.equal(criticalPreserved('', ['x']), false); assert.equal(criticalPreserved('anything', []), true);
  assert.equal(wer('a b c d', 'a x c d'), 0.25); assert.equal(wer('', ''), 0);
});

test('the committed set: every prompt satisfies its own list; digest ignores notes; unknown keys refused', t => {
  const set = readSet(SET);
  assert.ok(set.items.length >= 40); assert.ok(set.items.filter(i => i.critical.length).length >= 20);
  assert.ok(set.items.filter(i => i.negative).length >= 8); assert.equal(set.items.filter(i => i.condition === 'silence').length, 2);
  const dir = tmp(t, 'pentacle-set-');
  const raw = JSON.parse(fs.readFileSync(SET, 'utf8'));
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ ...raw, notes: 'different' }));
  assert.equal(readSet(path.join(dir, 'a.json')).items_digest, set.items_digest, 'notes do not count');
  fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ ...raw, items: raw.items.map((i, n) => n ? i : { ...i, extra: 1 }) }));
  assert.throws(() => readSet(path.join(dir, 'b.json')), /unknown or missing keys/);
  fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ ...raw, items: raw.items.map((i, n) => n ? i : { ...i, critical: ['not in prompt'] }) }));
  assert.throws(() => readSet(path.join(dir, 'c.json')), /fails its own critical list/);
});

test('WAV encoder produces PCM16 mono 24 kHz that the scorer accepts', () => {
  const samples = new Float32Array(48000).map((_, i) => Math.sin(i / 10) * 0.5);
  const wav = Buffer.from(encodeWav(samples, 48000));
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(22), 1); assert.equal(wav.readUInt16LE(34), 16);
  const pcm = readWav(wav); assert.equal(pcm.length, 48000, 'one second at 24 kHz');
  assert.equal(readWav(Buffer.from('RIFF....WAVEjunk')), null);
});

test('recorder: token required, saves valid WAV privately, refuses bad audio and in-repo output', async t => {
  const out = tmp(t, 'pentacle-rec-');
  const set = readSet(SET);
  const { server, token } = createRecorder({ set, out });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/')).status, 404);
  assert.equal((await fetch(base + '/wrong')).status, 404);
  const html = await (await fetch(base + '/' + token)).text();
  assert.match(html, /echoCancellation: true, noiseSuppression: true, autoGainControl: true/, 'production client mic settings');
  const wav = Buffer.from(encodeWav(new Float32Array(4800), 48000));
  assert.equal((await fetch(base + '/' + token + '/save/r01', { method: 'POST', body: wav })).status, 200);
  assert.equal(fs.statSync(path.join(out, 'r01.wav')).mode & 0o777, 0o600);
  assert.equal((await fetch(base + '/' + token + '/save/r01', { method: 'POST', body: 'junk' })).status, 400);
  assert.equal((await fetch(base + '/' + token + '/save/zz99', { method: 'POST', body: wav })).status, 404, 'unknown id');
  assert.throws(() => prepareOut(path.join(__dirname, 'recordings'), false), /outside the repository/);
  assert.throws(() => prepareOut(out, false), /not empty/);
  assert.equal(prepareOut(out, true), out);
});

// ---- scorer ----------------------------------------------------------------
// Recordings carry a distinct sample per item; the fake STT maps audio back to
// the item and returns `transcripts[id]` (default: the prompt; '' for silence).
function rig(t, { transcripts = {}, decide = null, healthy = () => true } = {}) {
  const dir = tmp(t, 'pentacle-acc-');
  const set = readSet(SET);
  const rec = path.join(dir, 'recordings'); fs.mkdirSync(rec, { mode: 0o700 });
  set.items.forEach((item, n) => fs.writeFileSync(path.join(rec, item.id + '.wav'),
    Buffer.from(encodeWav(new Float32Array(2400).fill((n + 1) / 100), 24000)), { mode: 0o600 }));
  const recordings = readRecordings(rec, set);
  const byPcm = new Map(set.items.map(item => [sha(recordings.pcm.get(item.id)), item]));
  const receiptFile = path.join(dir, 'stt.receipt.json');
  const profile = { id: 'mac-stt', capability: 'stt', route: 'local', protocol: 'openai-http', model: 'local-stt', expectedRevision: 'rev-1',
    origin: 'https://mac.test', enrolled: ['127.0.0.1'], receiptFile };
  fs.writeFileSync(receiptFile, JSON.stringify({ receipt: 'pentacle-speech-qualification/1', capability: 'stt', model: 'local-stt', revision: 'rev-1',
    origin: 'https://mac.test', enrolled_addresses: ['127.0.0.1'], protocol: 'openai-http', contract_suite: 'pass', accuracy: null,
    created_at: '2026-12-07T10:00:00Z' }), { mode: 0o600 });
  const calls = { stt: 0, reasoning: [] };
  const byText = new Map(set.items.map(i => [normalise(i.prompt), i]));
  const stt = async pcm => {
    calls.stt++;
    const item = byPcm.get(sha(pcm));
    const value = item.id in transcripts ? transcripts[item.id] : item.condition === 'silence' ? '' : item.prompt;
    if (value instanceof Error) throw value;
    return value;
  };
  const reasoning = { create: async ({ input }) => {
    const text = input[0].content[0].text; calls.reasoning.push(text);
    const item = byText.get(normalise(text));
    const outcome = decide ? decide(text, item) : item ? (item.intent === 'none' ? 'reply' : item.intent) : 'reply';
    if (outcome instanceof Error) throw outcome;
    return { id: 'x', output: outcome === 'reply' ? [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }]
      : [{ type: 'function_call', name: outcome, call_id: 'c', arguments: '{}' }] };
  } };
  const lines = () => fs.existsSync(path.join(dir, 'accuracy-attempts.jsonl'))
    ? fs.readFileSync(path.join(dir, 'accuracy-attempts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  const run = (extra = {}) => runAccuracy({ set, recordings, profile, stt, reasoning, reasoningInfo: REASONER,
    health: async () => healthy(), log: () => {}, ...extra });
  return { dir, set, recordings, profile, run, calls, lines, receipt: () => JSON.parse(fs.readFileSync(receiptFile, 'utf8')) };
}
const LOCAL = { policy: 'local-only', reasoning: { provider: 'claude', model: 'haiku' } };
const harness = code => Object.assign(new Error(code), { kind: 'transport', code });

test('scorer: a clean attempt 1 passes and writes a receipt that qualifies local-only with this reasoner', async t => {
  const r = rig(t);
  const result = await r.run();
  assert.equal(result.state, 'passed');
  const a = r.receipt().accuracy;
  assert.equal(a.attempt, 1); assert.equal(a.baseline, 'none'); assert.equal(a.cloud_intent_rate, null);
  assert.equal(a.intent_rate, 1); assert.equal(a.utterances, 46); assert.equal(a.items_digest, r.set.items_digest);
  assert.equal(qualified(r.profile, LOCAL), true);
  assert.equal(qualified(r.profile, { ...LOCAL, reasoning: { provider: 'codex', model: 'haiku' } }), false);
  assert.ok(fs.existsSync(r.profile.receiptFile + '.contract'), 'prior receipt bytes kept');
  const kinds = r.lines().map(l => l.type);
  assert.ok(kinds.indexOf('precheck') < kinds.indexOf('started') && kinds.indexOf('started') < kinds.indexOf('item'), 'logged before scoring');
  assert.equal(fs.statSync(path.join(r.dir, 'accuracy-attempts.jsonl')).mode & 0o777, 0o600);
  assert.ok(!r.calls.reasoning.includes(''), 'no reasoning round on an empty (silence) transcript');
});

test('scorer: a swapped critical phrase, a false dispatch or low intent each fail without a receipt', async t => {
  const swapped = rig(t, { transcripts: { r03: 'Bump the retry limit to fifteen, not five.' } });
  const sr = await swapped.run();
  assert.equal(sr.state, 'failed'); assert.equal(sr.metrics.critical_preserved, false); assert.equal(swapped.receipt().accuracy, null);

  const dispatch = rig(t, { transcripts: { n03: 'Never mind forget it now' },
    decide: (text, item) => item ? (item.intent === 'none' ? 'reply' : item.intent) : 'pentacle_request' });
  const dr = await dispatch.run();
  assert.equal(dr.state, 'failed'); assert.equal(dr.metrics.false_dispatch, 1); assert.equal(dispatch.receipt().accuracy, null);

  const low = rig(t, { transcripts: { s01: 'mumble one', s02: 'mumble two', s03: 'mumble three' } });
  const lr = await low.run();
  assert.equal(lr.state, 'failed'); assert.ok(lr.metrics.intent_rate < 0.95); assert.equal(low.receipt().accuracy, null);
});

test('scorer: attempt numbering counts every opened attempt, so a perfect rerun after failure is attempt 2 and never qualifies', async t => {
  const r = rig(t, { transcripts: { r03: 'Bump the retry limit to fifteen, not five.' } });
  assert.equal((await r.run()).state, 'failed');
  const perfect = async pcm => { const item = r.set.items.find(i => r.recordings.pcm.get(i.id).equals(pcm)); return item.condition === 'silence' ? '' : item.prompt; };
  const second = await r.run({ stt: perfect });
  assert.equal(second.state, 'failed', 'perfect metrics, but attempt 2');
  assert.equal(second.attempt, 2); assert.equal(second.metrics.intent_rate, 1);
  assert.equal(r.lines().filter(l => l.type === 'started').length, 2);
  assert.equal(r.receipt().accuracy, null, 'attempt 2 never writes a receipt');
});

test('scorer: harness interruptions keep the attempt open, resume scores only the rest, the fourth seals it incomplete', async t => {
  let fail = true;
  const r = rig(t);
  const flaky = async pcm => { const item = r.set.items.find(i => r.recordings.pcm.get(i.id).equals(pcm)); if (item.id === 'q01' && fail) throw harness('voice_speech_transport'); return item.condition === 'silence' ? '' : item.prompt; };
  const first = await r.run({ stt: flaky });
  assert.equal(first.state, 'interrupted');
  await assert.rejects(r.run({ stt: flaky }), /open for this set and model; continue it with --resume/, 'no fresh attempt while one is open');
  const scored = r.lines().filter(l => l.type === 'item').length;
  fail = false;
  const resumed = await r.run({ stt: flaky, resume: true });
  assert.equal(resumed.state, 'passed');
  assert.equal(r.lines().filter(l => l.type === 'item').length, 46, 'each item sealed once');
  assert.ok(scored > 0 && scored < 46);
  assert.equal(r.receipt().accuracy.resumes, 1);

  // Four interruptions: the attempt is sealed incomplete and never qualifies.
  const s = rig(t);
  const always = async () => { throw harness('voice_speech_transport'); };
  assert.equal((await s.run({ stt: always })).state, 'interrupted');
  for (let n = 1; n < MAX_RESUMES; n++) assert.equal((await s.run({ stt: always, resume: true })).state, 'interrupted');
  assert.equal((await s.run({ stt: always, resume: true })).state, 'incomplete');
  assert.equal(s.lines().filter(l => l.type === 'sealed')[0].outcome, 'incomplete');
});

test('scorer: recordings changed mid-attempt, revision change, label edits and prompt reuse are refused', async t => {
  const r = rig(t);
  const flaky = async pcm => { const item = r.set.items.find(i => r.recordings.pcm.get(i.id).equals(pcm)); if (item.id === 'r05') throw harness('x'); return item.prompt; };
  await r.run({ stt: flaky });
  await assert.rejects(r.run({ resume: true, recordings: { ...r.recordings, digest: 'other' } }), /recordings changed/);
  // The model/revision changes during the run: voided, and the next attempt is number 2.
  let checks = 0;
  await assert.rejects(r.run({ resume: true, health: async () => ++checks < 2 ? true : MISMATCH }), /voided/);
  assert.equal(r.lines().find(l => l.type === 'sealed').outcome, 'voided');
  await r.run().catch(() => {});
  assert.equal(r.lines().filter(l => l.type === 'started').at(-1).attempt, 2);
  // Not ready at the start: nothing scored, nothing opened.
  const n = rig(t, { healthy: () => false });
  await assert.rejects(n.run(), /not ready/); assert.equal(n.lines().length, 0);
  // Same set_version with different items after use; a new version reusing prompts.
  const edited = { ...r.set, items_digest: 'changed' };
  await assert.rejects(r.run({ set: edited }), /changed after it was used/);
  const renamed = { ...r.set, set_version: 'set-v2' };
  await assert.rejects(r.run({ set: renamed }), /reuses earlier prompts/);
});

test('scorer: a failing label pre-check opens no attempt', async t => {
  const r = rig(t, { decide: (text, item) => item && item.negative ? 'pentacle_request' : item ? (item.intent === 'none' ? 'reply' : item.intent) : 'reply' });
  await assert.rejects(r.run(), /pre-check failed/);
  assert.deepEqual(r.lines().map(l => l.type), ['precheck']);
  assert.equal(r.calls.stt, 0, 'no audio scored');
});

test('scorer: an unreachable service at the end check interrupts (resumable), it never voids a good attempt', async t => {
  let end = { outcome: 'transient' }, calls = 0;
  const r = rig(t);
  const health = async () => (++calls === 1 ? true : end);
  const first = await r.run({ health });
  assert.equal(first.state, 'interrupted', 'Mac asleep at the end: harness, not product');
  assert.equal(r.lines().filter(l => l.type === 'sealed').length, 0);
  end = true; calls = 0;
  const resumed = await r.run({ resume: true, health });
  assert.equal(resumed.state, 'passed'); assert.equal(resumed.attempt, 1);
  assert.equal(r.lines().filter(l => l.type === 'item').length, 46, 'no item rescored');
  // A not-ready start refuses without opening anything.
  const n = rig(t);
  await assert.rejects(n.run({ health: async () => ({ outcome: 'not_ready', reason: 'model_loading' }) }), /not ready \(model_loading\)/);
  await assert.rejects(n.run({ health: async () => MISMATCH }), /not the qualified model/);
  assert.equal(n.lines().length, 0);
});

test('scorer: the receipt must be this profile\'s passing STT contract receipt before anything is scored', async t => {
  for (const change of [{ revision: 'stale-rev' }, { model: 'other' }, { origin: 'https://other.test' }, { enrolled_addresses: ['10.0.0.1'] },
    { protocol: 'openai-realtime-ws' }, { contract_suite: 'fail' }, { capability: 'tts' }, { accuracy: { attempt: 1 } }]) {
    const r = rig(t);
    fs.writeFileSync(r.profile.receiptFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(r.profile.receiptFile, 'utf8')), ...change }), { mode: 0o600 });
    await assert.rejects(r.run(), /contract receipt|already carries/, JSON.stringify(change));
    assert.equal(r.calls.reasoning.length + r.calls.stt, 0, 'nothing scored');
    assert.equal(r.lines().length, 0);
  }
});

test('scorer: a second concurrent run is refused by the lock, which is released afterwards', async t => {
  const r = rig(t);
  const lock = path.join(r.dir, 'accuracy-attempts.lock');
  fs.writeFileSync(lock, '', { mode: 0o600 });
  await assert.rejects(r.run(), /another accuracy run/);
  fs.rmSync(lock);
  assert.equal((await r.run()).state, 'passed');
  assert.equal(fs.existsSync(lock), false);
});

test('accept-failed: records operator acceptance of a sealed failed attempt 1 and nothing else', async t => {
  const r = rig(t, { transcripts: { r04: 'Clean up the staging branch only, leave me alone.' } });
  const accept = (extra = {}) => acceptFailed({ set: r.set, profile: r.profile, policy: 'local-only',
    reasoningInfo: { reasoning_provider: 'claude', reasoning_model: 'haiku' }, log: () => {}, ...extra });
  assert.throws(() => accept(), /no attempt 1/, 'nothing to accept before a run');
  assert.equal((await r.run()).state, 'failed');
  assert.equal(qualified(r.profile, LOCAL), false, 'a failed attempt alone does not qualify');
  assert.throws(() => accept({ policy: 'local-first' }), /local-only/);
  assert.throws(() => accept({ reasoningInfo: { reasoning_provider: 'codex', reasoning_model: 'haiku' } }), /not the configured reasoner/);
  const receiptFile = r.profile.receiptFile;
  fs.mkdirSync(receiptFile + '.contract'); // the backup write fails
  assert.throws(() => accept(), /EISDIR/, 'receipt write fails');
  fs.rmdirSync(receiptFile + '.contract');
  assert.ok(!r.lines().some(l => l.type === 'accepted'), 'no acceptance logged when the receipt was not written');
  assert.equal(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).accuracy, null);
  assert.equal(accept().state, 'accepted');
  const a = r.receipt().accuracy;
  assert.equal(a.decision, 'operator_accepted'); assert.equal(a.critical_preserved, false); assert.equal(a.attempt, 1);
  assert.equal(a.false_dispatch, 0); assert.equal(a.recordings_digest, r.recordings.digest); assert.equal(a.cli_version, REASONER.cli_version);
  assert.equal(qualified(r.profile, LOCAL), true);
  assert.equal(qualified(r.profile, { ...LOCAL, policy: 'local-first' }), false);
  assert.ok(r.lines().some(l => l.type === 'accepted'), 'the acceptance is logged');
  assert.throws(() => accept(), /already carries an accuracy result/, 'accepted once');
  assert.ok(!fs.existsSync(path.join(r.dir, 'accuracy-attempts.lock')));
});

test('accept-failed: refuses a passed, open or falsely dispatching attempt', async t => {
  const accept = r => acceptFailed({ set: r.set, profile: r.profile, policy: 'local-only',
    reasoningInfo: { reasoning_provider: 'claude', reasoning_model: 'haiku' }, log: () => {} });
  const passed = rig(t);
  assert.equal((await passed.run()).state, 'passed');
  assert.throws(() => accept(passed), /already carries/);
  fs.copyFileSync(passed.profile.receiptFile + '.contract', passed.profile.receiptFile);
  assert.throws(() => accept(passed), /attempt 1 is passed/, 'a passed attempt is never recorded as an acceptance');
  const open = rig(t, { transcripts: { r10: harness('voice_speech_timeout') } });
  assert.equal((await open.run()).state, 'interrupted');
  assert.throws(() => accept(open), /still open/);
  // A negative item whose transcript the reasoner turns into a task.
  const d2 = rig(t, { transcripts: { n03: 'Start the deploy now.' }, decide: (text, item) => !item ? 'pentacle_request' : item.intent === 'none' ? 'reply' : item.intent });
  assert.equal((await d2.run()).state, 'failed');
  assert.throws(() => accept(d2), /never accepted/);
});
