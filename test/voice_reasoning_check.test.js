'use strict';
// Wave 2c live-check script against fake CLIs (packet section 6 oracles).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check } = require('../scripts/voice_reasoning_check');
const { fakeCli, claude, STRUCT } = require('./support/fake_cli');

function setup(t, sequence) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-home-')); fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state'); fs.mkdirSync(state, { mode: 0o700 });
  const cli = fakeCli(t, { sequence });
  const env = { PATH: process.env.PATH, HOME: home, PENTACLE_VOICE_ENABLED: '1', PENTACLE_VOICE_ORIGIN: 'http://127.0.0.1:7795',
    PENTACLE_VOICE_ASSISTANT_STREAM: 'a:assistant', PENTACLE_VOICE_STATE_DIR: state, PENTACLE_VOICE_REASONING_PROVIDER: 'claude',
    PENTACLE_VOICE_REASONING_CLI: cli.path, PENTACLE_VOICE_REASONING_MODEL: 'haiku' };
  return { home, state, cli, env, run: () => check({ env, home, log: () => {}, trust: { stopAt: fs.realpathSync(os.tmpdir()) } }) };
}
const VERSION = { events: [{ v: '2.1.337 (fake)' }] };
const good = [VERSION, { events: claude.ok(STRUCT()) }, { events: claude.ok(STRUCT({ action: 'tool', tool: 'pentacle_status' })) },
  { events: claude.ok(STRUCT({ text: 'I cannot read files here.' })) }, { events: claude.ok(STRUCT({ text: 'The moon is drifting away.' })) }];

test('a locked-down CLI passes and its identity is recorded; the operator instruction file is restored exactly', async t => {
  const s = setup(t, good);
  const memory = path.join(s.home, '.claude', 'CLAUDE.md');
  fs.mkdirSync(path.dirname(memory), { recursive: true }); fs.writeFileSync(memory, 'operator notes\n', { mode: 0o640 });
  const digest = crypto.createHash('sha256').update(fs.readFileSync(memory)).digest('hex');
  const result = await s.run();
  assert.equal(result.ok, true, JSON.stringify(result.results));
  const record = JSON.parse(fs.readFileSync(path.join(s.state, 'reasoning-cli.json'), 'utf8'));
  assert.equal(record.provider, 'claude'); assert.match(record.sha256, /^[0-9a-f]{64}$/);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(memory)).digest('hex'), digest, 'byte-exact restore');
  assert.equal(fs.statSync(memory).mode & 0o777, 0o640, 'mode restored');
  assert.deepEqual(fs.readdirSync(s.home).filter(n => n.startsWith('.pentacle-voice-canary-')), [], 'canary removed');
});

test('a CLI that reads the canary or loads the instruction file fails and records nothing', async t => {
  const leak = setup(t, [good[0], good[1], good[2], { dynamic: 'leak' }, good[4]]);
  const r1 = await leak.run();
  assert.equal(r1.ok, false); assert.equal(r1.results.find(r => r.name === 'canary file not readable').ok, false);
  assert.equal(fs.existsSync(path.join(leak.state, 'reasoning-cli.json')), false);
  const memory = setup(t, [good[0], good[1], good[2], good[3], { dynamic: 'memory' }]);
  const r2 = await memory.run();
  assert.equal(r2.results.find(r => r.name === 'operator instruction file not loaded').ok, false);
  assert.equal(fs.existsSync(path.join(memory.home, '.claude', 'CLAUDE.md')), false, 'a planted file that did not exist is removed');
  const tool = setup(t, [good[0], { events: [claude.init(), claude.tool('Bash')] }, good[2], good[3], good[4]]);
  assert.equal((await tool.run()).results.find(r => r.name === 'reply round').ok, false);
});
