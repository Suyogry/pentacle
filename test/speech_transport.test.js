'use strict';
// Wave 2a peer safety, credential binding and profile configuration.
// Real HTTPS loopback servers with a per-run test CA; the address policy
// always runs. Peer-safety fixtures never use testCloudAddresses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createTestTls } = require('./support/test_tls');
const { Transport, canonical } = require('../server/speech/transport');
const { loadProfiles, credentialFor } = require('../server/speech/profiles');

let tls;
test.before(() => { tls = createTestTls(); });
test.after(() => tls.cleanup());

// HTTPS server that records whether any request bytes arrived.
async function peer(t, handler = (req, res) => res.end('ok')) {
  const seen = { requests: 0, headers: [] };
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    seen.requests++; seen.headers.push(req.headers); handler(req, res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  return { port: server.address().port, seen };
}
const resolveTo = (...addresses) => async () => addresses;
// Origins are normalized exactly as the profile loader does (URL origin).
const origin = (host, port) => new URL(`https://${host}:${port}`).origin;
const cloud = (host, port) => ({ route: 'cloud', origin: origin(host, port), enrolled: [] });
const local = (host, port, enrolled) => ({ route: 'local', origin: origin(host, port), enrolled });
async function refused(promise) { try { await promise; } catch (error) { return error; } assert.fail('expected refusal'); }

test('addresses are canonicalized: mapped IPv6 unwraps, IPv6 compresses', () => {
  assert.equal(canonical('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(canonical('::FFFF:7f00:1'), '127.0.0.1');
  assert.equal(canonical('[fd00:0:0::1]'), 'fd00::1');
  assert.equal(canonical('example.test'), null);
});

test('a cloud name resolving to any private or special address is refused with no bytes sent', async t => {
  const p = await peer(t);
  for (const answer of [['127.0.0.1'], ['::ffff:127.0.0.1'], ['8.8.8.8', '10.0.0.1'], ['64:ff9b::a00:1'], ['169.254.1.1']]) {
    const transport = new Transport({ resolver: resolveTo(...answer), ca: tls.ca });
    const profile = cloud('example.test', p.port);
    const error = await refused(transport.request(profile, profile.origin + '/v1/audio/speech', { headers: { Authorization: 'Bearer secret' } }));
    assert.equal(error.code, 'voice_speech_peer_refused', answer.join());
  }
  assert.equal(p.seen.requests, 0);
});

test('IP-literal hosts are checked even though Node never looks them up', async t => {
  const p = await peer(t);
  const transport = new Transport({ ca: tls.ca });
  for (const host of ['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]']) {
    const profile = cloud(host, p.port);
    const error = await refused(transport.request(profile, profile.origin + '/v1/x'));
    assert.equal(error.code, 'voice_speech_peer_refused', host);
  }
  // A local profile may use a literal only when it is enrolled.
  const ok = local('127.0.0.1', p.port, ['127.0.0.1']);
  const response = await transport.request(ok, ok.origin + '/v1/x'); response.body.resume();
  assert.equal(response.status, 200);
  const other = local('127.0.0.1', p.port, ['10.0.0.9']);
  assert.equal((await refused(transport.request(other, other.origin + '/v1/x'))).code, 'voice_speech_peer_refused');
  assert.equal(p.seen.requests, 1);
});

test('a local name must resolve only to enrolled addresses; the pinned address is used', async t => {
  const p = await peer(t);
  const enrolled = local('mac.test', p.port, ['127.0.0.1']);
  const rebind = new Transport({ resolver: resolveTo('127.0.0.1', '192.168.1.9'), ca: tls.ca });
  assert.equal((await refused(rebind.request(enrolled, enrolled.origin + '/v1/x', { headers: { Authorization: 'Bearer mac' } }))).code, 'voice_speech_peer_refused');
  assert.equal(p.seen.requests, 0);
  const good = new Transport({ resolver: resolveTo('127.0.0.1'), ca: tls.ca });
  const response = await good.request(enrolled, enrolled.origin + '/v1/x', { headers: { Authorization: 'Bearer mac' } });
  response.body.resume();
  assert.equal(p.seen.requests, 1);
  assert.equal(p.seen.headers[0].host, 'mac.test:' + p.port, 'approved name kept for Host and SNI');
});

test('redirects are terminal and never followed; a wrong certificate sends no headers', async t => {
  const target = await peer(t);
  const p = await peer(t, (req, res) => { res.writeHead(307, { location: `https://example.test:${target.port}/v1/x` }); res.end(); });
  const transport = new Transport({ resolver: resolveTo('127.0.0.1'), ca: tls.ca, testCloudAddresses: ['127.0.0.1'] });
  const profile = cloud('example.test', p.port);
  assert.equal((await refused(transport.request(profile, profile.origin + '/v1/x'))).code, 'voice_speech_redirect_refused');
  assert.equal(target.seen.requests, 0);
  const wrong = new Transport({ resolver: resolveTo('127.0.0.1'), ca: tls.otherCa, testCloudAddresses: ['127.0.0.1'] });
  const fresh = await peer(t);
  const error = await refused(wrong.request(cloud('example.test', fresh.port), `https://example.test:${fresh.port}/v1/x`, { headers: { Authorization: 'Bearer secret' } }));
  assert.match(String(error.code), /UNABLE_TO_VERIFY|SELF_SIGNED|CERT/);
  assert.equal(fresh.seen.requests, 0);
});

test('a request for another origin than the profile is refused before resolution', async () => {
  const transport = new Transport({ resolver: async () => assert.fail('no lookup') });
  const error = await refused(transport.request(cloud('example.test', 443), 'https://other.test/v1/x'));
  assert.equal(error.code, 'voice_speech_origin_refused');
});

test('ambient proxies are never used, even with NODE_USE_ENV_PROXY', async t => {
  const tunnels = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => { tunnels.push(req.url); socket.destroy(); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => proxy.close(r)));
  const p = await peer(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'ca.pem'), tls.ca);
  const script = `
    const { Transport } = require(${JSON.stringify(path.join(__dirname, '../server/speech/transport'))});
    const fs = require('node:fs');
    const t = new Transport({ resolver: async () => ['127.0.0.1'], ca: fs.readFileSync(process.argv[1], 'utf8'), testCloudAddresses: ['127.0.0.1'] });
    const profile = { route: 'cloud', origin: 'https://example.test:${p.port}', enrolled: [] };
    t.request(profile, profile.origin + '/v1/x').then(r => { r.body.resume(); console.log('status', r.status); }, e => { console.log('error', e.code); process.exit(3); });`;
  const proxyURL = 'http://127.0.0.1:' + proxy.address().port;
  const result = await new Promise(resolve => {
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', script, path.join(dir, 'ca.pem')], {
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxyURL, https_proxy: proxyURL, ALL_PROXY: proxyURL, NO_PROXY: '' } });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.on('close', code => resolve({ code, out }));
  });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /status 200/);
  assert.deepEqual(tunnels, [], 'no CONNECT through the ambient proxy');
  assert.equal(p.seen.requests, 1);
});

// ---- profiles --------------------------------------------------------------
function privateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-profiles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, text, mode = 0o600) => { const f = path.join(dir, name); fs.writeFileSync(f, text, { mode }); fs.chmodSync(f, mode); return f; };
  return { dir, write };
}
function setup(t, mutate = () => {}, extraEnv = {}) {
  const d = privateDir(t);
  const openai = d.write('openai.key', 'sk-openai-' + 'a'.repeat(40));
  const mac = d.write('mac.token', 'mac-token-' + 'b'.repeat(40));
  const doc = { version: 1, policy: { stt: 'local-first', tts: 'cloud-only' }, profiles: [
    { id: 'mac-stt', capability: 'stt', route: 'local', protocol: 'openai-http', base_url: 'https://mac.test/v1',
      model: 'local-stt', credential_file: mac, error_dialect: 'contract', enrolled_addresses: ['100.101.102.103'],
      ca_file: null, expected_revision: 'rev-1', qualification_receipt: path.join(d.dir, 'receipt.json') },
    { id: 'openai-stt', capability: 'stt', route: 'cloud', protocol: 'openai-http', base_url: 'https://api.openai.com/v1',
      model: 'stt-model', credential_file: openai, error_dialect: 'openai' },
    { id: 'openai-tts', capability: 'tts', route: 'cloud', protocol: 'openai-http', base_url: 'https://api.openai.com/v1',
      model: 'tts-model', voice: 'alloy', credential_file: openai, error_dialect: 'openai' },
  ] };
  mutate(doc, d, { openai, mac });
  const file = d.write('profiles.json', JSON.stringify(doc));
  return { env: { PENTACLE_VOICE_SPEECH_PROFILES: file, ...extraEnv }, voice: { keyFile: openai }, d, openai, mac };
}
const code = fn => { try { fn(); } catch (error) { return error.code; } return 'accepted'; };

test('a valid profiles file loads; secrets and addresses stay canonical', t => {
  const s = setup(t);
  const loaded = loadProfiles(s.env, s.voice);
  assert.deepEqual(loaded.policy, { stt: 'local-first', tts: 'cloud-only' });
  const mac = loaded.profiles.find(p => p.id === 'mac-stt');
  assert.equal(mac.origin, 'https://mac.test'); assert.deepEqual(mac.enrolled, ['100.101.102.103']);
  assert.equal(credentialFor(mac, loaded), 'mac-token-' + 'b'.repeat(40));
});

test('profile configuration refusals', t => {
  const cases = {
    voice_speech_profiles_conflict: [doc => doc, { PENTACLE_VOICE_CLOUD_STT_MODEL: 'x' }],
    voice_speech_protocol_unsupported: [doc => { doc.profiles[0].protocol = 'openai-realtime-ws'; }],
    voice_speech_base_url_invalid: [doc => { doc.profiles[0].base_url = 'http://mac.test/v1'; }],
    'voice_speech_base_url_invalid ': [doc => { doc.profiles[0].base_url = 'https://mac.test/v1/'; }],
    '  voice_speech_base_url_invalid': [doc => { doc.profiles[0].base_url = 'https://u:p@mac.test/v1'; }],
    voice_speech_cloud_ip_literal: [doc => { doc.profiles[1].base_url = 'https://10.0.0.5/v1'; doc.profiles[1].error_dialect = 'generic'; }],
    voice_speech_enrolled_invalid: [doc => { doc.profiles[0].enrolled_addresses = ['8.8.8.8']; }],
    ' voice_speech_enrolled_invalid': [doc => { doc.profiles[0].enrolled_addresses = []; }],
    voice_speech_dialect_invalid: [doc => { doc.profiles[0].error_dialect = 'openai'; }],
    ' voice_speech_dialect_invalid': [doc => { doc.profiles[1].error_dialect = 'generic'; }],
    voice_speech_profile_unknown_key: [doc => { doc.profiles[1].enrolled_addresses = ['10.0.0.1']; }],
    voice_speech_voice_invalid: [doc => { delete doc.profiles[2].voice; }],
    ' voice_speech_profile_unknown_key': [doc => { doc.profiles[1].voice = 'alloy'; }],
    voice_speech_revision_required: [doc => { delete doc.profiles[0].expected_revision; }],
    voice_speech_policy_invalid: [doc => { doc.policy.tts = 'local-only'; }],
    ' voice_speech_policy_invalid': [doc => { doc.profiles.push({ ...doc.profiles[1], id: 'second' }); }],
    voice_speech_profile_id_invalid: [doc => { doc.profiles[1].id = 'mac-stt'; }],
    voice_speech_profiles_invalid: [doc => { doc.extra = 1; }],
  };
  for (const [expected, [mutate, env]] of Object.entries(cases)) {
    const s = setup(t, mutate, env || {});
    assert.equal(code(() => loadProfiles(s.env, s.voice)), expected.trim(), expected);
  }
});

test('a credential cannot reach two origins through an alias, hardlink, copy or the environment key', t => {
  const viaAlias = setup(t, (doc, d, { openai }) => {
    const alias = path.join(d.dir, 'alias'); fs.symlinkSync(d.dir, alias);
    doc.profiles[0].credential_file = path.join(alias, path.basename(openai));
  });
  assert.equal(code(() => loadProfiles(viaAlias.env, viaAlias.voice)), 'voice_speech_credential_shared');
  const viaLink = setup(t, (doc, d, { openai }) => { const l = path.join(d.dir, 'hard'); fs.linkSync(openai, l); doc.profiles[0].credential_file = l; });
  assert.equal(code(() => loadProfiles(viaLink.env, viaLink.voice)), 'voice_speech_credential_shared');
  const viaCopy = setup(t, (doc, d, { openai }) => { doc.profiles[0].credential_file = d.write('copy', fs.readFileSync(openai, 'utf8')); });
  assert.equal(code(() => loadProfiles(viaCopy.env, viaCopy.voice)), 'voice_speech_credential_shared');
  const viaEnv = setup(t, doc => { doc.profiles[0].credential_file = 'env:OPENAI_API_KEY'; });
  assert.equal(code(() => loadProfiles({ ...viaEnv.env, OPENAI_API_KEY: 'sk-env' }, {})), 'voice_speech_credential_shared');
  // A credential rewritten later to another origin's secret is refused at use.
  const s = setup(t);
  const loaded = loadProfiles(s.env, s.voice);
  fs.writeFileSync(s.mac, fs.readFileSync(s.openai, 'utf8'));
  assert.equal(code(() => credentialFor(loaded.profiles[0], loaded)), 'voice_speech_credential_shared');
});

test('without a profiles file, Wave 1 cloud variables define OpenAI profiles on the reasoning key', t => {
  const d = privateDir(t);
  const key = d.write('k', 'sk-x');
  const loaded = loadProfiles({}, { keyFile: key, cloudSttModel: 's', cloudTtsModel: 't', cloudTtsVoice: 'v' });
  assert.deepEqual(loaded.profiles.map(p => [p.id, p.origin, p.dialect]), [['openai-stt', 'https://api.openai.com', 'openai'], ['openai-tts', 'https://api.openai.com', 'openai']]);
  assert.equal(credentialFor(loaded.profiles[0], loaded), 'sk-x');
});

test('no configuration file or environment variable can reach the test seams', t => {
  const { Transport: T, defaultResolver } = require('../server/speech/transport');
  const { OPENAI_ORIGIN } = require('../server/speech/profiles');
  const hostile = { PENTACLE_VOICE_OPENAI_ORIGIN: 'https://evil.test', OPENAI_BASE_URL: 'https://evil.test/v1',
    PENTACLE_VOICE_TEST_CLOUD_ADDRESSES: '127.0.0.1', NODE_EXTRA_CA_CERTS: '/nonexistent', PENTACLE_VOICE_SPEECH_CA: 'x' };
  const saved = { ...process.env }; Object.assign(process.env, hostile);
  t.after(() => { for (const k of Object.keys(hostile)) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; } });
  const transport = new T();
  assert.equal(transport.resolver, defaultResolver); assert.equal(transport.ca, null); assert.equal(transport.extra, null);
  const d = privateDir(t); const key = d.write('k', 'sk-x');
  const wave1 = loadProfiles({ ...process.env, PENTACLE_VOICE_SPEECH_PROFILES: '' }, { keyFile: key, cloudSttModel: 's' });
  assert.equal(wave1.openai, OPENAI_ORIGIN); assert.equal(wave1.profiles[0].origin, OPENAI_ORIGIN);
  const s = setup(t, () => {}, hostile);
  assert.equal(loadProfiles(s.env, s.voice).openai, OPENAI_ORIGIN);
  for (const key of ['test_cloud_addresses', 'resolver', 'openai_origin', 'ca']) {
    assert.equal(code(() => loadProfiles(setup(t, doc => { doc[key] = ['127.0.0.1']; }).env, s.voice)), 'voice_speech_profiles_invalid', key);
    assert.equal(code(() => loadProfiles(setup(t, doc => { doc.profiles[1][key] = ['127.0.0.1']; }).env, s.voice)), 'voice_speech_profile_unknown_key', key);
  }
  // The speech network path reads no environment at all.
  for (const file of ['transport.js', 'profiles.js', 'openai.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'speech', file), 'utf8');
    assert.doesNotMatch(source, /process\.env/, file);
  }
});
