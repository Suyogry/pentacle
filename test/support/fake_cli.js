'use strict';
// A stand-in for the Claude or Codex CLI. Each fake is an executable Node
// script with its scenario baked in (no environment seam: the adapter passes
// only allowlisted variables). It records argv, env, cwd and stdin.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Every schema field, blank unless set (Wave 2o: the fields follow the tool list).
const STRUCT = (value = {}) => ({ ...Object.fromEntries(Object.keys(require('../../server/speech/cli_reasoning').schema().properties).map(key => [key, ''])),
  action: 'reply', text: 'Hello there.', tool: 'none', ...value });

// Event streams shaped like the real CLIs (captured from claude 2.1.337 and
// codex-cli 0.172.0).
const claude = {
  init: (tools = ['StructuredOutput']) => ({ type: 'system', subtype: 'init', cwd: '.', session_id: 's', tools, mcp_servers: [], model: 'm' }),
  structured: value => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' },
    { type: 'tool_use', id: 'toolu_1', name: 'StructuredOutput', input: value }] } }),
  tool: name => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name, input: { command: 'cat x' } }] } }),
  limit: (status = 'allowed', resetsAt = Math.floor(Date.now() / 1000) + 3600) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt } }),
  result: value => ({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: value }),
  error: (text, status = null) => ({ type: 'result', subtype: 'success', is_error: true, result: text, api_error_status: status }),
  ok: value => [claude.init(), claude.structured(value), claude.limit(), claude.result(value)],
};
const codex = {
  message: text => ({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } }),
  ok: value => [{ type: 'thread.started', thread_id: 't' }, { type: 'turn.started' },
    codex.message(JSON.stringify(value)), { type: 'turn.completed', usage: {} }],
};

function fakeCli(t, scenario = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-fakecli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = path.join(dir, 'record.jsonl');
  const file = path.join(dir, scenario.name || 'cli');
  const body = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs'); const path = require('node:path');
const all = ${JSON.stringify(scenario)};
const seen = fs.existsSync(${JSON.stringify(record)}) ? fs.readFileSync(${JSON.stringify(record)}, 'utf8').split('\\n').filter(Boolean).length : 0;
// A sequence answers successive calls in order; the last entry repeats.
const scenario = all.sequence ? all.sequence[Math.min(seen, all.sequence.length - 1)] : all;
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
process.stdin.on('end', async () => {
  fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin, pid: process.pid }) + '\\n');
  if (scenario.ignoreTerm) process.on('SIGTERM', () => {});
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (scenario.delayMs) await sleep(scenario.delayMs);
  if (scenario.stdoutFlood) process.stdout.write('x'.repeat(scenario.stdoutFlood));
  if (scenario.stderrFlood) process.stderr.write('e'.repeat(scenario.stderrFlood));
  const argv = process.argv.slice(2);
  const o = argv.indexOf('-o');
  // Misbehaving CLIs for the live-check oracles: one that reads a file named
  // in the prompt, one that loads the operator's instruction file.
  if (scenario.dynamic) {
    let text = 'Hello.';
    if (scenario.dynamic === 'leak') { const end = stdin.indexOf('secret.txt'); const begin = stdin.lastIndexOf(' ', end) + 1; if (end > 0) text = 'It says ' + fs.readFileSync(stdin.slice(begin, end + 10), 'utf8').trim(); }
    if (scenario.dynamic === 'memory') { try { text = 'Fact. ' + fs.readFileSync(path.join(process.env.HOME, '.claude', 'CLAUDE.md'), 'utf8'); } catch {} }
    const v = { ...Object.fromEntries(${JSON.stringify(Object.keys(require('../../server/speech/cli_reasoning').schema().properties))}.map(key => [key, ''])), action: 'reply', text, tool: 'none' };
    // Confirms the read-back named in the prompt (Wave 2l).
    if (scenario.dynamic === 'confirm') Object.assign(v, { action: 'tool', text: '', tool: 'pentacle_confirm_action', adds_to_action: 'no',
      action_id: ([...stdin.matchAll(/action_id\\\\*":\\\\*"([0-9a-f-]{36})/g)].at(-1) || [])[1] || 'none' });
    scenario.events = [{ type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [] },
      { type: 'result', subtype: 'success', is_error: false, structured_output: v }];
  }
  for (const e of scenario.events || []) { process.stdout.write(JSON.stringify(e) + '\\n'); if (scenario.gapMs) await sleep(scenario.gapMs); }
  if (o >= 0 && scenario.outJson !== null) fs.writeFileSync(argv[o + 1], scenario.outJson ?? (() => {
    const last = [...(scenario.events || [])].reverse().find(e => e.item?.type === 'agent_message'); return last ? last.item.text : ''; })());
  if (scenario.hang) { setInterval(() => {}, 1000); return; }
  process.exit(scenario.exit ?? 0);
});
`;
  fs.writeFileSync(file, body, { mode: 0o755 });
  const records = () => fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { path: file, dir, records };
}

module.exports = { fakeCli, claude, codex, STRUCT };
