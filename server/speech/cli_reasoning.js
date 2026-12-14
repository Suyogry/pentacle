'use strict';
// One-shot Claude or Codex CLI reasoning (Wave 2c packet section 2). It
// implements exactly the `responses.create(...)` interface `converse` uses and
// returns Responses-shaped items, so tool fencing, call_id binding, limits and
// receipts stay in `converse` and the controller.
//
// The CLI runs with no tools: the flags remove them, and the event stream is
// checked as the authoritative guard. Operator speech, history and tool
// results go on stdin only; argv carries fixed flags and the public
// instructions.
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SpeechError } = require('./contract');
const { INSTRUCTIONS, SPOKEN_INSTRUCTIONS, TOOLS, TOOL_FIELDS } = require('./conversation');

const STDOUT_LIMIT = 256 * 1024;
const STDERR_LIMIT = 16 * 1024;
const TEXT_LIMIT = 2000;
const KILL_GRACE_MS = 2000;
const QUOTA_HOLD_MS = 15 * 60 * 1000;
const QUOTA_MAX_MS = 24 * 60 * 60 * 1000;
const ENV_KEYS = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
// Codex features reported by `codex features list` (0.172.0) that can reach
// tools. Re-verified against the installed version by the live check.
const CODEX_DISABLE = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external',
  'computer_use', 'image_generation', 'in_app_browser', 'view_image', 'sleep_tool', 'tool_suggest', 'skill_search'];
const CODEX_ITEMS = new Set(['agent_message', 'reasoning']);
// Every tool argument has its own field (Wave 2o: chat tools and adds_to_action were missing).
const FIELDS = ['action', 'text', 'tool', ...new Set(TOOLS.flatMap(tool => Object.keys(tool.parameters.properties)))];
const USAGE_LIMIT = /usage limit|hit your (?:usage )?limit|limit reached|out of (?:credits|usage)/i;
const AUTH = /not logged in|log ?in again|please (?:run )?\/?login|authenticat|unauthori[sz]ed|invalid (?:api )?key|token (?:has )?expired|\b401\b/i;
const BUSY = /\b429\b|rate.?limit|overloaded|\b529\b/i;

const fail = (kind, code, status) => new SpeechError(kind, code, status);
const refused = () => fail('protocol', 'voice_reasoning_tool_refused');
const incomplete = () => fail('protocol', 'voice_reasoning_incomplete');

function schema() {
  const names = TOOLS.map(tool => tool.name);
  const string = { type: 'string' };
  return { type: 'object', additionalProperties: false, required: FIELDS,
    properties: { action: { type: 'string', enum: ['reply', 'tool'] }, text: string,
      tool: { type: 'string', enum: ['none', ...names] },
      ...Object.fromEntries(FIELDS.filter(key => !['action', 'text', 'tool'].includes(key)).map(key => [key, string])) } };
}

// The prompt on stdin: public tool list, then labelled data blocks. Data
// escapes "<" so it can never close or open a block tag.
const data = value => (typeof value === 'string' ? value : JSON.stringify(value)).replace(/</g, '\\u003c');
function prompt({ provider, context, input, instructions = INSTRUCTIONS }) {
  const lines = [];
  if (provider === 'codex') lines.push('<instructions>', instructions, '</instructions>', '');
  if (instructions === SPOKEN_INSTRUCTIONS) {
    // A listening rewrite: no tools, and the input is the assistant's reply as data.
    const reply = input.filter(item => item.role === 'user')
      .map(item => Array.isArray(item.content) ? item.content.map(part => part.text || '').join(' ') : String(item.content || '')).join('\n');
    lines.push('Answer with the structured output only: action "reply", tool "none", your spoken text in "text", other fields empty strings.', '',
      '<reply>', data({ assistant_reply: reply }), '</reply>');
    return lines.join('\n') + '\n';
  }
  lines.push('You can choose at most one tool per answer. Tools:');
  for (const tool of TOOLS) {
    const args = Object.keys(tool.parameters.properties);
    lines.push('- ' + tool.name + (args.length ? ' (arguments: ' + args.join(', ') + ')' : '') + ': ' + tool.description);
  }
  lines.push('', 'Answer with the structured output only: action "reply" with your spoken text and tool "none", '
    + 'or action "tool" with the tool name and its arguments (with a lookup tool, "text" may hold a short holding line; otherwise empty). '
    + 'Unused argument fields are empty strings.', '');
  if (context) lines.push('<history>', data(context.trim()), '</history>', '');
  lines.push('<turn>');
  for (const item of input) {
    if (item.role === 'user') {
      const text = Array.isArray(item.content) ? item.content.map(part => part.text || '').join(' ') : String(item.content || '');
      lines.push(data({ operator_speech: text }));
    } else if (item.type === 'function_call') {
      lines.push(data({ your_tool_call: { name: item.name, arguments: item.arguments } }));
    } else if (item.type === 'function_call_output') {
      lines.push(data({ tool_result: item.output }));
    }
    // Messages and reasoning items from earlier rounds are not rendered.
  }
  lines.push('</turn>');
  return lines.join('\n') + '\n';
}

function args(config, dir, instructions) {
  const model = config.reasoningModel, effort = config.reasoningEffort;
  if (config.reasoningProvider === 'claude') {
    return ['-p', '--model', model, ...(effort ? ['--effort', effort] : []), '--tools', '', '--strict-mcp-config',
      '--setting-sources', '', '--no-session-persistence', '--system-prompt', instructions,
      '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(schema())];
  }
  return ['exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '-s', 'read-only',
    '-C', dir, '-m', model, ...(effort ? ['-c', 'model_reasoning_effort=' + effort] : []),
    ...CODEX_DISABLE.flatMap(name => ['--disable', name]), '-c', 'web_search="disabled"',
    '--output-schema', path.join(dir, 'schema.json'), '-o', path.join(dir, 'out.json'), '--json', '-'];
}

function childEnv(env) {
  const out = {};
  for (const key of ENV_KEYS) if (typeof env[key] === 'string') out[key] = env[key];
  out.DISABLE_AUTOUPDATER = '1';
  return out;
}

// Validates the structured answer and maps it to Responses items.
function toOutput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join() !== [...FIELDS].sort().join()
      || FIELDS.some(key => typeof value[key] !== 'string')) throw incomplete();
  if (value.action === 'reply' && value.tool === 'none') {
    const text = value.text.trim();
    if (!text || text.length > TEXT_LIMIT) throw incomplete();
    return [{ type: 'message', id: 'msg_' + crypto.randomUUID(), role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text }] }];
  }
  if (value.action === 'tool' && TOOL_FIELDS[value.tool]) {
    const argsOut = Object.fromEntries(TOOL_FIELDS[value.tool].map(key => [key, value[key]]));
    // Text with a tool is a holding line; converse decides whether to speak it.
    const holding = value.text.trim();
    const said = holding && holding.length <= TEXT_LIMIT ? [{ type: 'message', id: 'msg_' + crypto.randomUUID(), role: 'assistant',
      status: 'completed', content: [{ type: 'output_text', text: holding }] }] : [];
    return [...said, { type: 'function_call', id: 'fc_' + crypto.randomUUID(), call_id: 'call_' + crypto.randomUUID(),
      name: value.tool, arguments: JSON.stringify(argsOut), status: 'completed' }];
  }
  throw incomplete();
}

function quotaError(resetsAt, now) {
  const error = fail('quota', 'voice_reasoning_quota');
  const reset = Number.isFinite(resetsAt) ? resetsAt * (resetsAt < 1e12 ? 1000 : 1) : NaN;
  error.until = Number.isFinite(reset) && reset > now && reset - now <= QUOTA_MAX_MS ? reset : now + QUOTA_HOLD_MS;
  return error;
}

// Event-stream readers: return { answer } when done, or throw.
class ClaudeStream {
  constructor(now) { this.now = now; this.structured = undefined; this.result = null; this.rejected = null; }
  event(e) {
    if (e.type === 'system' && e.subtype === 'init') {
      if (!Array.isArray(e.tools) || e.tools.some(tool => tool !== 'StructuredOutput')) throw refused();
      if (Array.isArray(e.mcp_servers) && e.mcp_servers.length) throw refused();
    } else if (e.type === 'assistant') {
      for (const block of e.message?.content || []) {
        if (block?.type === 'tool_use' || block?.type === 'server_tool_use') {
          if (block.name !== 'StructuredOutput') throw refused();
          this.structured = block.input;
        }
      }
    } else if (e.type === 'rate_limit_event') {
      if (e.rate_limit_info?.status === 'rejected') this.rejected = e.rate_limit_info.resetsAt;
    } else if (e.type === 'result') this.result = e;
  }
  finish(code) {
    const r = this.result;
    if (this.rejected !== null) throw quotaError(this.rejected, this.now());
    if (r && r.subtype === 'success' && !r.is_error) {
      const value = r.structured_output !== undefined ? r.structured_output : this.structured;
      return toOutput(value);
    }
    const text = r ? String(r.result ?? '') + ' ' + String(r.api_error_status ?? '') : '';
    if (r && USAGE_LIMIT.test(text)) throw quotaError(NaN, this.now());
    if (r && AUTH.test(text)) throw fail('auth', 'voice_reasoning_auth');
    if (r && BUSY.test(text)) throw fail('busy', 'voice_reasoning_busy');
    if (r && r.subtype === 'success') throw incomplete();
    throw fail('unavailable', code === 0 ? 'voice_reasoning_incomplete' : 'voice_reasoning_failed');
  }
}

class CodexStream {
  constructor(now, dir) { this.now = now; this.dir = dir; this.last = null; this.failure = null; this.completed = false; }
  item(item) {
    if (!item || typeof item !== 'object') throw refused();
    if (item.type === 'error') {
      if (USAGE_LIMIT.test(String(item.message || ''))) { this.failure = quotaError(NaN, this.now()); return; }
      throw refused(); // An unknown setting or feature fails closed.
    }
    if (!CODEX_ITEMS.has(item.type)) throw refused();
  }
  event(e) {
    if (e.type === 'item.started' || e.type === 'item.updated') this.item(e.item);
    else if (e.type === 'item.completed') {
      this.item(e.item);
      if (e.item.type === 'agent_message' && typeof e.item.text === 'string') this.last = e.item.text;
    } else if (e.type === 'turn.completed') this.completed = true;
    else if (e.type === 'error' || e.type === 'turn.failed') {
      const message = String(e.message || e.error?.message || '');
      this.failure ||= USAGE_LIMIT.test(message) ? quotaError(NaN, this.now())
        : AUTH.test(message) ? fail('auth', 'voice_reasoning_auth')
          : BUSY.test(message) ? fail('busy', 'voice_reasoning_busy') : fail('unavailable', 'voice_reasoning_failed');
    }
  }
  finish(code) {
    if (this.failure) throw this.failure;
    if (code !== 0) throw fail('unavailable', 'voice_reasoning_failed');
    if (!this.completed || this.last === null) throw incomplete();
    let file;
    try { file = fs.readFileSync(path.join(this.dir, 'out.json'), 'utf8'); } catch { throw incomplete(); }
    if (file.trim() !== this.last.trim()) throw incomplete();
    let value;
    try { value = JSON.parse(this.last); } catch { throw incomplete(); }
    return toOutput(value);
  }
}

class CliReasoning {
  constructor(config, { spawn = childProcess.spawn, tmpdir = os.tmpdir(), env = process.env, now = Date.now,
    killGraceMs = KILL_GRACE_MS, maxLive = 2, maxTerminating = 2 } = {}) {
    if (!['claude', 'codex'].includes(config.reasoningProvider)) throw new TypeError('CLI provider required');
    Object.assign(this, { config, spawn, tmpdir, env, now, killGraceMs, maxLive, maxTerminating });
    this.live = new Set(); this.terminating = new Set(); this.closed = false;
  }
  async create({ instructions, context = '', input, signal, timeoutMs = 10000 }) {
    const rewrite = instructions === SPOKEN_INSTRUCTIONS;
    if ((instructions !== INSTRUCTIONS && !rewrite) || !Array.isArray(input)) throw incomplete();
    if (signal?.aborted) throw fail('transport', 'voice_speech_cancelled', 409);
    if (this.closed) throw fail('unavailable', 'voice_reasoning_failed');
    if (this.live.size >= this.maxLive || this.live.size + this.terminating.size >= this.maxLive + this.maxTerminating) {
      throw fail('busy', 'voice_reasoning_busy');
    }
    const provider = this.config.reasoningProvider;
    const dir = fs.mkdtempSync(path.join(this.tmpdir, 'pentacle-voice-'));
    fs.chmodSync(dir, 0o700);
    if (provider === 'codex') fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify(schema()), { mode: 0o600 });
    let child;
    try {
      child = this.spawn(this.config.reasoningCli, args(this.config, dir, instructions),
        { cwd: dir, env: childEnv(this.env), shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
      throw fail('unavailable', 'voice_reasoning_cli_unavailable');
    }
    const run = { child, exited: false };
    this.live.add(run);
    const reader = provider === 'claude' ? new ClaudeStream(this.now) : new CodexStream(this.now, dir);
    return new Promise((resolve, reject) => {
      let settled = false, out = 0, err = 0, buffer = '', killTimer = null;
      const timer = setTimeout(() => stop(fail('transport', 'voice_reasoning_timeout')), timeoutMs);
      const onAbort = () => stop(fail('transport', 'voice_speech_cancelled', 409));
      signal?.addEventListener('abort', onAbort, { once: true });
      const settle = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(value);
      };
      const kill = sig => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
      // Ends the run early: the slot moves to `terminating` until the child exits.
      const stop = error => {
        if (!run.exited && this.live.delete(run)) {
          this.terminating.add(run);
          kill('SIGTERM');
          killTimer = setTimeout(() => kill('SIGKILL'), this.killGraceMs);
          killTimer.unref?.();
        }
        settle(error);
      };
      run.stop = () => stop(fail('unavailable', 'voice_reasoning_failed'));
      const line = text => {
        if (!text.trim()) return;
        let event;
        try { event = JSON.parse(text); } catch { return; } // Non-JSON log lines carry nothing we act on.
        try { reader.event(event); } catch (error) { stop(error); }
      };
      child.stdout.on('data', chunk => {
        if (settled) return;
        out += chunk.length;
        if (out > STDOUT_LIMIT) return stop(incomplete());
        buffer += chunk.toString('utf8');
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, at)); buffer = buffer.slice(at + 1); if (settled) return; }
      });
      child.stderr.on('data', chunk => { err += chunk.length; if (err > STDERR_LIMIT && !settled) stop(incomplete()); });
      child.on('error', () => stop(fail('unavailable', 'voice_reasoning_cli_unavailable')));
      child.on('close', code => {
        run.exited = true;
        clearTimeout(killTimer);
        this.live.delete(run); this.terminating.delete(run);
        if (!settled) {
          if (buffer) line(buffer);
          if (!settled) {
            try {
              const output = reader.finish(code);
              if (rewrite && output.some(item => item.type === 'function_call')) throw refused();
              settle(null, { id: 'cli_' + crypto.randomUUID(), output });
            }
            catch (error) { settle(error); }
          }
        }
        fs.rmSync(dir, { recursive: true, force: true });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt({ provider, context, input, instructions }));
    });
  }
  // True when starting a run still leaves one slot for an operator turn.
  spare() {
    return !this.closed && this.live.size + 1 < this.maxLive && this.live.size + this.terminating.size + 1 < this.maxLive + this.maxTerminating;
  }
  // Kills every live CLI and waits for exit.
  async close() {
    this.closed = true;
    const runs = [...this.live, ...this.terminating];
    for (const run of this.live) run.stop?.();
    await Promise.all(runs.map(run => run.exited ? null : new Promise(resolve => run.child.once('close', resolve))));
  }
}

// ---- CLI identity and trust (packet section 1) ---------------------------
// A "user private group" (the common umask 002 setup): the host user's own
// primary group, with no listed members other than that user and no other
// account using it as a primary group. Group write on such a group grants
// nobody else anything. Read from /etc/group and /etc/passwd; anything
// unreadable or unusual (for example directory-service accounts) is "no".
function privateGroup(gid, { groupFile = '/etc/group', passwdFile = '/etc/passwd' } = {}) {
  if (!process.getgid || gid !== process.getgid()) return false;
  try {
    const uid = process.getuid();
    const users = fs.readFileSync(passwdFile, 'utf8').split('\n').filter(Boolean).map(l => l.split(':'));
    const me = users.find(u => Number(u[2]) === uid);
    if (!me || users.some(u => Number(u[3]) === gid && Number(u[2]) !== uid)) return false;
    const groups = fs.readFileSync(groupFile, 'utf8').split('\n').filter(Boolean).map(l => l.split(':'));
    const group = groups.filter(g => Number(g[2]) === gid);
    if (group.length !== 1) return false;
    return (group[0][3] || '').split(',').filter(Boolean).every(name => name === me[0]);
  } catch { return false; }
}

// Synchronous and cheap: no CLI invocation. `options.stopAt` is a test seam
// reachable only through this module API (never configuration): the parent
// walk stops below that directory, so fixtures in a shared temp root work.
function cliTrusted(file, options = {}) {
  let real;
  try { real = fs.realpathSync(file); } catch { return null; }
  const uid = process.getuid ? process.getuid() : null;
  const ok = stat => uid === null || stat.uid === uid || stat.uid === 0;
  // World-writable is always refused; group-writable only for the user's own
  // private group (and only on entries the user owns).
  const writable = stat => (stat.mode & 0o002) !== 0
    || ((stat.mode & 0o020) !== 0 && !(stat.uid === uid && privateGroup(stat.gid, options)));
  try {
    const stat = fs.statSync(real);
    if (!stat.isFile() || !ok(stat) || writable(stat)) return null;
    fs.accessSync(real, fs.constants.X_OK);
    for (let dir = path.dirname(real); dir !== options.stopAt; dir = path.dirname(dir)) {
      const d = fs.statSync(dir);
      // Sticky world-writable roots such as /tmp are refused too.
      if (!ok(d) || writable(d)) return null;
      if (dir === path.dirname(dir)) break;
    }
    return { real, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch { return null; }
}

// Full identity (hashes the binary): at host start and in the live check.
function cliIdentity(file, options = {}) {
  const trusted = cliTrusted(file, options);
  if (!trusted) return null;
  const hash = crypto.createHash('sha256'), chunk = Buffer.alloc(1024 * 1024), fd = fs.openSync(trusted.real, 'r');
  try { let n; while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  const sha256 = hash.digest('hex');
  let packageFile = null, version = null;
  for (let dir = path.dirname(trusted.real); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      try { version = JSON.parse(fs.readFileSync(candidate, 'utf8')).version ?? null; packageFile = candidate; } catch { /* ignore */ }
      break;
    }
  }
  return { realpath: trusted.real, sha256, package_file: packageFile, package_version: version };
}
const IDENTITY_FILE = 'reasoning-cli.json';

module.exports = { CliReasoning, cliTrusted, cliIdentity, privateGroup, IDENTITY_FILE, schema, prompt, args, childEnv, toOutput,
  CODEX_DISABLE, STDOUT_LIMIT, STDERR_LIMIT, TEXT_LIMIT, QUOTA_HOLD_MS };
