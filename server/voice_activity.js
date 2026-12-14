'use strict';
// Wave 2i: the canonical assistant's recent activity, read on request from its
// bound backend seat. Read-only. Steps, inputs, messages and prose are kept;
// successful tool output and reasoning are not. Every text is masked.
const { VoiceError } = require('./voice_config');

const PAGE = 64, PAGES = 3, WINDOW_MS = 24 * 3600000, TIMEOUT_MS = 5000, READ_MS = 8000;
const ACTIVITY_BYTES = 10000;
const HIDE = '[hidden]';

const SECRET_NAME = '[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|token|secret|passw(?:or)?d|pwd|credential|cookie)[A-Za-z0-9_.-]*';
const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDE],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, HIDE],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, HIDE],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, HIDE],
  [/\bAKIA[0-9A-Z]{16}\b/g, HIDE],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, HIDE],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ' + HIDE],
  [/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1' + HIDE + '@'],
  [/(\s-u\s+)[^\s:]+:\S+/g, '$1' + HIDE],
  [/(\bAuthorization:\s*[A-Za-z]+\s+)(?!\[hidden\])\S+/gi, '$1' + HIDE],
  [new RegExp('(' + SECRET_NAME + ')(["\']?\\s*[:=]\\s*)("[^"]*"|\'[^\']*\'|[^\\s,;&"\'}]+)', 'gi'), '$1$2' + HIDE],
  [new RegExp('(--?' + SECRET_NAME + ')(\\s+)("[^"]*"|\'[^\']*\'|[^\\s-]\\S*)', 'gi'), '$1$2' + HIDE],
];
// Opaque runs, split on '/': hidden when any segment is long hex, mixed-case
// with digits, or base64-like ('+' or '=' padding). Paths and names stay.
const OPAQUE = /[A-Za-z0-9+/=_-]{32,}/g;
// Mixed case needs four or more letter-digit alternations, so CamelCase names
// such as UserProfile2Card stay readable.
const alternations = s => (s.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g) || []).length;
const randomSegment = s => /[0-9a-f]{32,}/i.test(s) || /\+|=+$/.test(s)
  || (s.length >= 16 && /[A-Z]/.test(s) && /[a-z]/.test(s) && alternations(s) >= 4);

// Masks secrets in at most `max` characters (activity excerpts are short;
// memory documents pass their whole bounded text).
function mask(text, max = 4000) {
  let out = String(text ?? '').slice(0, max);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out.replace(OPAQUE, run => run.split('/').some(randomSegment) ? HIDE : run);
}
const clip = (text, max) => mask(text).replace(/\s+/g, ' ').trim().slice(0, max);
const firstLine = text => String(text ?? '').split('\n').find(line => line.trim()) || '';
// The command of a step: Claude `command`, or a Codex `arguments` JSON
// string whose command may be an argv array.
function command(input) {
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { return null; } }
  const value = input && typeof input === 'object' ? input.command ?? input.cmd : null;
  const text = Array.isArray(value) ? value.filter(v => typeof v === 'string').join(' ') : typeof value === 'string' ? value : '';
  return text.trim() ? firstLine(text) : null;
}
const NOTICE = /^\s*\[pentacle-notice:[^\]]*\]\s*/;

function age(ms) {
  const minutes = Math.floor(ms / 60000), hours = Math.floor(minutes / 60);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + (minutes === 1 ? ' minute ago' : ' minutes ago');
  return hours + (hours === 1 ? ' hour ago' : ' hours ago');
}

// Events (any order) to items, oldest first, within the window.
function project(events, { now, names = new Map() }) {
  const timed = events.map(e => ({ e, t: Date.parse(e.timestamp) }))
    .filter(({ t }) => Number.isFinite(t) && now - t <= WINDOW_MS)
    .sort((a, b) => a.t - b.t || (a.e.daemon_seq ?? 0) - (b.e.daemon_seq ?? 0));
  const results = new Map();
  for (const { e } of timed) if (e.kind === 'TOOL_RESULT' && e.raw?.tool_use_id) results.set(e.raw.tool_use_id, e);
  const items = [];
  for (const { e, t } of timed) {
    const base = { at: new Date(t).toISOString(), age: age(now - t) };
    const raw = e.raw || {};
    if (e.kind === 'USER') {
      const notice = NOTICE.test(e.text || '');
      items.push({ kind: notice ? 'notice' : 'input', ...base, text: clip(String(e.text || '').replace(NOTICE, ''), 300) });
    } else if (e.kind === 'TELL') {
      items.push({ kind: 'agent_message', ...base, from: names.get(raw.sender) || 'another agent', text: clip(e.text, 300) });
    } else if (e.kind === 'ASSIST_TEXT') {
      items.push({ kind: 'assistant_text', ...base, text: clip(e.text, 500) });
    } else if (e.kind === 'TOOL_USE') {
      const description = typeof raw.tool_input?.description === 'string' && raw.tool_input.description.trim();
      const step = { kind: 'step', ...base, tool: clip(raw.tool_name || 'tool', 60), what: clip(description || firstLine(e.text), 160) };
      const ran = command(raw.tool_input);
      if (ran) step.command = clip(ran, 160);
      const done = raw.tool_use_id && results.get(raw.tool_use_id);
      if (!done) step.status = 'no_result';
      else if (done.raw.is_error === true) Object.assign(step, { status: 'failed', error: clip(done.text, 300) });
      else step.status = done.raw.is_error === false ? 'ok' : 'finished';
      items.push(step);
    }
  }
  // Steps without a result after the last non-step item are still in progress.
  for (let i = items.length - 1; i >= 0 && items[i].kind === 'step'; i--) if (items[i].status === 'no_result') items[i].status = 'in_progress';
  return items;
}

// Reads the bound seat's recent events and returns the bounded projection.
// The whole read is bounded (READ_MS) so a slow daemon cannot exhaust the turn.
async function readActivity({ chat, assistant, now, assistantName = null, clock = Date.now }) {
  const unavailable = () => new VoiceError('voice_activity_unavailable', 503);
  const deadline = clock() + READ_MS;
  const budget = () => Math.min(TIMEOUT_MS, deadline - clock());
  let binding;
  try { binding = await chat.sendCommand({ type: 'assistant.binding' }, 'assistant.binding', { timeoutMs: TIMEOUT_MS }); }
  catch { throw unavailable(); }
  const seat = typeof binding?.stream_id === 'string' ? binding.stream_id : '';
  if (!seat || seat === assistant) throw unavailable();
  const events = [];
  let before, complete = true, earlier = false;
  for (let page = 0; page < PAGES; page++) {
    const timeoutMs = budget();
    if (timeoutMs <= 0) { if (page === 0) throw unavailable(); complete = false; break; }
    let reply;
    try {
      reply = await chat.sendCommand({ type: 'request_stream_events', stream_id: seat, limit: PAGE,
        ...(before === undefined ? {} : { before_daemon_seq: before }) }, 'request_stream_events', { timeoutMs });
    } catch {
      if (page === 0) throw unavailable();
      complete = false; break;
    }
    const got = (Array.isArray(reply?.events) ? reply.events : []).filter(e => e && e.stream_id === seat);
    events.push(...got);
    const seqs = got.map(e => Number(e.daemon_seq)).filter(Number.isFinite);
    const oldest = Math.min(...got.map(e => Date.parse(e.timestamp)).filter(Number.isFinite));
    if (got.length < PAGE || !seqs.length) break;
    if (now - oldest > WINDOW_MS) break;
    before = Math.min(...seqs);
    if (page === PAGES - 1) earlier = true;
  }
  const snapshot = chat.snapshot({ includeEvents: false });
  const sessions = snapshot.sessions || [];
  const names = new Map(sessions.filter(s => s?.stream_id).map(s => [s.stream_id, clip(s.title || s.session_name || '', 60) || 'another agent']));
  const session = sessions.find(s => s?.stream_id === seat) || {};
  const card = session.status_card == null ? null : clip(typeof session.status_card === 'string' ? session.status_card : JSON.stringify(session.status_card), 300);
  const out = { state: 'activity', observed_at: new Date(now).toISOString(), assistant_name: assistantName,
    phase: session.phase ? clip(session.phase, 60) : null, status: session.status ? clip(session.status, 60) : null,
    status_card: card, complete, earlier_available: earlier, items: project(events, { now, names }) };
  while (Buffer.byteLength(JSON.stringify(out)) > ACTIVITY_BYTES && out.items.length) { out.items.shift(); out.earlier_available = true; }
  return out;
}

module.exports = { mask, project, readActivity, ACTIVITY_BYTES };
