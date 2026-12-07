'use strict';
// Wave 2a contract-suite acceptance (packet section 6, fixture 12): the client
// suite passes the conformant simulator, fails every fault mode it can see,
// never touches a cloud profile, and the CLI writes a private receipt using
// only the production loader and transport.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { fakeCloud, tlsFor } = require('./support/fake_cloud');
const { speechSimulator } = require('./support/speech_simulator');
const { runContractCheck } = require('../scripts/speech_contract_check');

async function rig(t, protocol = 'openai-http') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'openai.key'); fs.writeFileSync(keyFile, 'sk-cloud-' + 'q'.repeat(40), { mode: 0o600 });
  const cloud = await fakeCloud(t, (req, res) => { res.writeHead(500); res.end(); });
  const sim = await speechSimulator(t);
  const base = cloud.profiles({ keyFile, cloudSttModel: 'cloud-stt', cloudTtsModel: 'cloud-tts', cloudTtsVoice: 'alloy' });
  const loaded = { ...base, policy: { stt: 'local-first', tts: 'local-first' }, profiles: [sim.profile('stt', { protocol }), sim.profile('tts', { protocol }), ...base.profiles] };
  const run = async profileId => { const lines = []; const result = await runContractCheck({ loaded, profileId, transport: cloud.transport, log: l => lines.push(l) }); return { ...result, lines }; };
  return { sim, cloud, loaded, run };
}

test('the conformant simulator passes both capabilities; requests are listed first and no cloud profile is touched', async t => {
  const r = await rig(t);
  for (const capability of ['stt', 'tts']) {
    const result = await r.run('mac-' + capability);
    assert.equal(result.pass, true, capability + ': ' + JSON.stringify(result.results.filter(x => !x.pass)));
    assert.match(result.lines[0], /^Requests \(all to https:\/\/mac\.test:\d+, enrolled 127\.0\.0\.1\):$/);
    assert.equal(result.lines.filter(l => /^  \w+: /.test(l)).length, 6);
    assert.ok(result.lines.findIndex(l => /^(PASS|FAIL) /.test(l)) > 6, 'the list precedes every request');
    assert.deepEqual(Object.keys(result.receipt).sort(), ['accuracy', 'capability', 'contract_suite', 'created_at', 'enrolled_addresses',
      'model', 'origin', 'protocol', 'receipt', 'revision']);
    assert.equal(result.receipt.protocol, 'openai-http');
    assert.equal(result.receipt.accuracy, null); assert.equal(result.receipt.contract_suite, 'pass');
    assert.equal(result.receipt.origin, r.sim.origin); assert.deepEqual(result.receipt.enrolled_addresses, ['127.0.0.1']);
  }
  const requests = r.sim.requests.filter(x => !x.path.startsWith('/health'));
  assert.equal(requests.length, 8, 'exactly the listed requests: 4 API and 2 health requests per capability');
  assert.equal(r.sim.requests.length, 12);
  assert.equal(r.cloud.requests.length, 0, 'no request to any cloud profile');
  await assert.rejects(r.run('openai-stt'), e => e.code === 'voice_speech_profile_cloud');
  assert.equal(r.cloud.requests.length, 0);
});

test('every observable fault mode fails the suite; a clean short EOF is the documented exception', async t => {
  const faults = {
    stt: [
      ['health', { kind: 'loading' }], ['health', { kind: 'revision' }], ['health', { kind: 'malformed' }], ['health', { kind: 'oversize' }],
      ['health', { kind: 'missing_field' }], ['health', { kind: 'unauthorized' }], ['health', { kind: 'missing_route' }],
      ['health', { kind: 'status', status: 503, code: 'service_unavailable' }],
      ['fault', { kind: 'first_byte', delayMs: 3500 }], ['fault', { kind: 'hang_upload' }], ['fault', { kind: 'redirect' }],
      ['fault', { kind: 'cors' }], ['fault', { kind: 'origin_accepted' }], ['fault', { kind: 'multipart' }],
      ['fault', { kind: 'status', status: 503, code: 'model_loading' }], ['fault', { kind: 'status', status: 429, code: 'rate_limit_exceeded' }],
      ['fault', { kind: 'status', status: 401, code: 'authentication_error' }], ['fault', { kind: 'status', status: 403, code: 'permission_denied' }],
      ['fault', { kind: 'status', status: 403, code: 'policy_refusal' }], ['fault', { kind: 'status', status: 429, code: 'quota_exceeded' }],
    ],
    tts: [
      ['health', { kind: 'loading' }], ['health', { kind: 'revision' }],
      ['fault', { kind: 'first_byte', delayMs: 2000 }], ['fault', { kind: 'stall', afterBytes: 2000, delayMs: 2500 }],
      ['fault', { kind: 'abort', afterBytes: 2000 }], ['fault', { kind: 'odd_byte' }], ['fault', { kind: 'redirect' }],
      ['fault', { kind: 'cors' }], ['fault', { kind: 'origin_accepted' }], ['fault', { kind: 'status', status: 503, code: 'overloaded' }],
      ['fault', { kind: 'status', status: 401, code: 'authentication_error' }],
    ],
  };
  const r = await rig(t);
  for (const [capability, list] of Object.entries(faults)) {
    for (const [where, fault] of list) {
      r.sim.reset();
      r.sim[where][capability] = { ...fault };
      const result = await r.run('mac-' + capability);
      assert.equal(result.pass, false, capability + ' ' + where + ' ' + JSON.stringify(fault));
      assert.equal(result.receipt, null);
    }
  }
  r.sim.reset();
  await r.sim.sleep();
  for (const capability of ['stt', 'tts']) assert.equal((await r.run('mac-' + capability)).pass, false, 'service asleep');
  await r.sim.wake();
  // Even-length short output with a clean end is indistinguishable from a
  // short reply on the client; the service-side suite owns this case.
  r.sim.fault.tts = { kind: 'short_eof', bytes: 2400 };
  assert.equal((await r.run('mac-tts')).pass, true, 'documented exception');
  assert.equal(r.cloud.requests.length, 0);
});

test('Realtime profiles: the conformant simulator passes; each Realtime fault fails; the receipt records protocol and verbatim', async t => {
  const r = await rig(t, 'openai-realtime-ws');
  for (const capability of ['stt', 'tts']) {
    const result = await r.run('mac-' + capability);
    assert.equal(result.pass, true, capability + ': ' + JSON.stringify(result.results.filter(x => !x.pass)));
    assert.equal(result.results.length, capability === 'tts' ? 7 : 6);
    assert.equal(result.receipt.protocol, 'openai-realtime-ws');
    assert.equal(result.receipt.verbatim_tts, capability === 'tts' ? true : undefined);
  }
  const upgrades = r.sim.requests.filter(x => x.method === 'UPGRADE');
  assert.equal(upgrades.length, 4 + 5, 'stt: valid, wrong credential, invalid input, origin; tts adds cancel');
  assert.equal(r.sim.requests.filter(x => x.method !== 'UPGRADE' && !x.path.startsWith('/health')).length, 0, 'no HTTP speech request');
  const faults = {
    stt: [['health', { kind: 'http_only' }], ['wsFault', { kind: 'wrong_item' }], ['wsFault', { kind: 'origin_accepted' }],
      ['wsFault', { kind: 'upgrade_status', status: 503, code: 'model_loading' }], ['wsFault', { kind: 'flood', count: 70 }],
      ['wsFault', { kind: 'redirect' }]],
    tts: [['health', { kind: 'http_only' }], ['wsFault', { kind: 'paraphrase' }], ['wsFault', { kind: 'function_call' }],
      ['wsFault', { kind: 'text_output' }], ['wsFault', { kind: 'oversize' }], ['wsFault', { kind: 'ignore_cancel' }],
      ['wsFault', { kind: 'origin_accepted' }], ['wsFault', { kind: 'no_transcript' }], ['wsFault', { kind: 'burst' }]],
  };
  for (const [capability, list] of Object.entries(faults)) {
    for (const [where, fault] of list) {
      r.sim.reset();
      r.sim[where][capability] = { ...fault };
      const result = await r.run('mac-' + capability);
      assert.equal(result.pass, false, capability + ' ' + where + ' ' + JSON.stringify(fault));
      assert.equal(result.receipt, null);
    }
  }
  assert.equal(r.cloud.requests.length, 0);
});

function cli(args, env) {
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'speech_contract_check.js'), ...args], { env },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

test('the CLI uses only the production loader and transport and writes a private receipt', async t => {
  // An IP-literal local service with its own CA file: no resolver or address seam.
  const sim = await speechSimulator(t, { name: '127.0.0.1' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-contract-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text, { mode: 0o600 }); return f; };
  const caFile = write('ca.pem', tlsFor(t).ca);
  const local = (capability, extra) => ({ id: 'mac-' + capability, capability, route: 'local', protocol: 'openai-http',
    base_url: sim.origin + '/v1', model: sim.models[capability], credential_file: sim.tokenFile[capability], error_dialect: 'contract',
    enrolled_addresses: ['127.0.0.1'], ca_file: caFile, expected_revision: sim.revision,
    qualification_receipt: path.join(dir, capability + '.receipt.json'), ...extra });
  const profiles = write('profiles.json', JSON.stringify({ version: 1, policy: { stt: 'local-only', tts: 'local-only' },
    profiles: [local('stt'), local('tts', { voice: sim.voice })] }));
  const env = { PATH: process.env.PATH, HOME: dir };
  const receipt = path.join(dir, 'stt.receipt.json');
  const ok = await cli(['--profiles', profiles, '--profile', 'mac-stt', '--receipt-out', receipt], env);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^Requests \(all to https:\/\/127\.0\.0\.1:\d+, enrolled 127\.0\.0\.1\):/);
  assert.match(ok.stdout, /receipt written/);
  assert.equal(fs.statSync(receipt).mode & 0o777, 0o600);
  const written = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.equal(written.contract_suite, 'pass'); assert.equal(written.accuracy, null); assert.equal(written.revision, 'rev-1');
  // A receipt carrying an accuracy result (attempt 1 only) is never overwritten.
  const qualifiedBytes = JSON.stringify({ ...written, accuracy: { attempt: 1, intent_rate: 1 } });
  fs.writeFileSync(receipt, qualifiedBytes, { mode: 0o600 });
  const kept = await cli(['--profiles', profiles, '--profile', 'mac-stt', '--receipt-out', receipt], env);
  assert.equal(kept.code, 2); assert.match(kept.stderr, /carries an accuracy result/);
  assert.equal(fs.readFileSync(receipt, 'utf8'), qualifiedBytes, 'accuracy preserved');
  // A failing service writes no receipt.
  sim.health.tts = { kind: 'revision' };
  const failed = await cli(['--profiles', profiles, '--profile', 'mac-tts', '--receipt-out', path.join(dir, 'tts.receipt.json')], env);
  assert.equal(failed.code, 1); assert.ok(!fs.existsSync(path.join(dir, 'tts.receipt.json')));
  assert.equal((await cli(['--profiles', profiles, '--profile', 'nope', '--receipt-out', receipt], env)).code, 2);
  assert.equal((await cli(['--profiles', profiles], env)).code, 2);
});
