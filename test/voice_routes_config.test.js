'use strict';
// An invalid voice configuration must disable voice with its reason; it must
// never stop the web host (createVoiceRoutes runs during host startup).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createVoiceRoutes } = require('../server/voice_routes');
const { createAuth } = require('../server');

const chat = { send: async () => ({}), subscribe: () => () => {} };

function privateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-config-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function serve(t, routes) {
  const server = http.createServer((req, res) => { void routes.handle(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}

const cases = [
  ['missing origin', () => ({ PENTACLE_VOICE_ENABLED: '1' }), 'voice_origin_required'],
  ['missing key file with a profiles file', (dir) => {
    const token = path.join(dir, 'tts.token'); fs.writeFileSync(token, 'a'.repeat(40), { mode: 0o600 });
    const receipt = path.join(dir, 'r.json');
    const profiles = path.join(dir, 'profiles.json');
    fs.writeFileSync(profiles, JSON.stringify({ version: 1, policy: { stt: 'cloud-only', tts: 'local-only' }, profiles: [
      { id: 'mac-tts', capability: 'tts', route: 'local', protocol: 'openai-http', base_url: 'https://127.0.0.1:8443/v1',
        model: 'm', voice: 'v', credential_file: token, error_dialect: 'contract', enrolled_addresses: ['127.0.0.1'],
        expected_revision: 'r1', qualification_receipt: receipt },
      { id: 'openai-stt', capability: 'stt', route: 'cloud', protocol: 'openai-http', base_url: 'https://api.openai.com/v1',
        model: 'm', credential_file: path.join(dir, 'openai.key'), error_dialect: 'openai' }] }), { mode: 0o600 });
    return { PENTACLE_VOICE_ENABLED: '1', PENTACLE_VOICE_ORIGIN: 'http://127.0.0.1:1', PENTACLE_VOICE_ASSISTANT_STREAM: 'local:assistant',
      PENTACLE_VOICE_STATE_DIR: path.join(dir, 'state'), PENTACLE_VOICE_OPENAI_KEY_FILE: path.join(dir, 'openai.key'),
      PENTACLE_VOICE_SPEECH_PROFILES: profiles };
  }, 'voice_private_file_unsafe'],
  ['an unsupported speech protocol', (dir) => {
    const profiles = path.join(dir, 'profiles.json');
    fs.writeFileSync(profiles, JSON.stringify({ version: 1, policy: { stt: 'cloud-only', tts: 'cloud-only' },
      profiles: [{ id: 'x', capability: 'tts', route: 'cloud', protocol: 'smoke-signals' }] }), { mode: 0o600 });
    return { PENTACLE_VOICE_ENABLED: '1', PENTACLE_VOICE_ORIGIN: 'http://127.0.0.1:1', PENTACLE_VOICE_ASSISTANT_STREAM: 'local:assistant',
      PENTACLE_VOICE_STATE_DIR: path.join(dir, 'state'), PENTACLE_VOICE_SPEECH_PROFILES: profiles };
  }, 'voice_speech_profile_invalid'],
];

for (const [name, build, code] of cases) {
  test('voice configuration error (' + name + ') disables voice and keeps the host running', async t => {
    const dir = privateDir(t);
    const auth = createAuth('fixture-web-secret');
    let routes;
    assert.doesNotThrow(() => { routes = createVoiceRoutes({ auth, chat, env: build(dir) }); });
    assert.equal(routes.companion, null);
    assert.equal(routes.setupError, code);
    const base = await serve(t, routes);
    const cookie = auth.setCookieHeader().split(';')[0];
    const authed = await fetch(base + '/api/voice/v1/status', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
    assert.equal(authed.status, 503);
    assert.deepEqual(await authed.json(), { error: code });
    const anonymous = await fetch(base + '/api/voice/v1/status');
    assert.equal(anonymous.status, 404);
    assert.deepEqual(await anonymous.json(), { error: 'voice_disabled' });
    await routes.close();
  });
}

test('voice disabled by configuration still answers voice_disabled', async t => {
  const routes = createVoiceRoutes({ auth: createAuth('fixture-web-secret'), chat, env: {} });
  assert.equal(routes.companion, null);
  assert.equal(routes.setupError, null);
  const base = await serve(t, routes);
  assert.equal((await fetch(base + '/api/voice/v1/status')).status, 404);
});

test('Wave 2c: reasoning provider configuration rules', () => {
  const { readVoiceConfig } = require('../server/voice_config');
  const env = { PENTACLE_VOICE_ENABLED: '1', PENTACLE_VOICE_ORIGIN: 'http://127.0.0.1:7795',
    PENTACLE_VOICE_ASSISTANT_STREAM: 'fixture:assistant', PENTACLE_VOICE_STATE_DIR: '/tmp/unused' };
  const base = readVoiceConfig(env);
  assert.deepEqual([base.reasoningProvider, base.reasoningCli, base.reasoningEffort], ['openai', null, null], 'unset keeps OpenAI');
  const cli = readVoiceConfig({ ...env, PENTACLE_VOICE_REASONING_PROVIDER: 'claude', PENTACLE_VOICE_REASONING_CLI: '/opt/claude',
    PENTACLE_VOICE_REASONING_EFFORT: 'low', PENTACLE_VOICE_REASONING_MODEL: 'claude-haiku-5-5' });
  assert.deepEqual([cli.reasoningProvider, cli.reasoningCli, cli.reasoningEffort, cli.reasoningModel], ['claude', '/opt/claude', 'low', 'claude-haiku-5-5']);
  const bad = [
    [{ PENTACLE_VOICE_REASONING_PROVIDER: 'gemini' }, /voice_reasoning_provider_invalid/],
    [{ PENTACLE_VOICE_REASONING_PROVIDER: 'codex' }, /voice_reasoning_cli_required/],
    [{ PENTACLE_VOICE_REASONING_PROVIDER: 'codex', PENTACLE_VOICE_REASONING_CLI: 'codex' }, /voice_reasoning_cli_required/],
    [{ PENTACLE_VOICE_REASONING_CLI: '/opt/claude' }, /voice_reasoning_cli_unexpected/],
    [{ PENTACLE_VOICE_REASONING_EFFORT: 'low' }, /voice_reasoning_effort_invalid/],
    [{ PENTACLE_VOICE_REASONING_PROVIDER: 'claude', PENTACLE_VOICE_REASONING_CLI: '/opt/claude', PENTACLE_VOICE_REASONING_EFFORT: 'max' }, /voice_reasoning_effort_invalid/],
  ];
  for (const [extra, error] of bad) assert.throws(() => readVoiceConfig({ ...env, ...extra }), error, JSON.stringify(extra));
});
