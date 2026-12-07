'use strict';
// Local speech readiness (Wave 2a packet section 3) and the startup DNS check
// for cloud hosts (section 1). One Health per local profile, shared by every
// session of the host. Local is selectable only in `ready`.
//
// Precedence when several apply: unqualified > setup_needed > circuit_open >
// stale > not_ready > ready. `unqualified` is static for the process: a
// profile without a valid qualification receipt is never probed into use.
const { VoiceError } = require('../voice_config');
const { SpeechError, boundedBytes } = require('./contract');
const { readPrivate, credentialFor } = require('./profiles');
const { canonical } = require('./transport');

const PROBE_INTERVAL_MS = 5000;
const PROBE_DEADLINE_MS = 1000;
const PROBE_LIMIT = 16 * 1024;
const STALE_MS = PROBE_INTERVAL_MS + PROBE_DEADLINE_MS;
const CIRCUIT_WINDOW_MS = 30000;
const CIRCUIT_HOLD_MS = 15000;
const RECOVERY_PROBES = 3;
const NOT_READY_REASONS = new Set(['model_loading', 'model_unavailable', 'overloaded']);
const QUOTA_CODES = new Set(['quota_exceeded', 'insufficient_quota']);
const PROTOCOLS = new Set(['openai-http', 'openai-realtime-ws']);
const EMOTION_MODES = new Set(['instructions', 'styles', 'inline_tags', 'none']);

const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const shortText = (value, max = 40) => typeof value === 'string' && value.length > 0 && value.length <= max;
const sameSet = (a, b) => Array.isArray(a) && a.length === b.length
  && [...a].map(canonical).sort().join() === [...b].sort().join();

// ---- qualification receipt -------------------------------------------------
// Returns true only for a receipt that names exactly this profile. Any read or
// schema problem is simply "not qualified"; it is never a startup error.
// `context`: the loaded STT `policy` and the configured `reasoning`
// { provider, model }. Intent accuracy was measured through one reasoner, so
// an STT receipt qualifies only with that reasoner (Wave 2c section 4).
function qualified(profile, context = {}) {
  if (profile.route !== 'local') return true;
  let value;
  try { value = JSON.parse(readPrivate(profile.receiptFile, 16384).text); } catch { return false; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.receipt !== 'pentacle-speech-qualification/1' || value.capability !== profile.capability
      || value.model !== profile.model || value.revision !== profile.expectedRevision || value.origin !== profile.origin
      || !sameSet(value.enrolled_addresses, profile.enrolled) || value.contract_suite !== 'pass'
      || typeof value.created_at !== 'string' || Number.isNaN(Date.parse(value.created_at))) return false;
  // A receipt qualifies only its own protocol; receipts written before Wave 2b
  // carry no protocol and mean openai-http.
  if ((value.protocol ?? 'openai-http') !== profile.protocol) return false;
  if (profile.capability === 'tts') return true;
  const a = value.accuracy;
  // An operator may accept a sealed first attempt that missed the intent or
  // critical bars (local-only; see the accuracy run's --accept-failed). Size,
  // zero false dispatches and the reasoner binding are never waived.
  const accepted = !!a && a.decision === 'operator_accepted' && typeof a.accepted_at === 'string' && !Number.isNaN(Date.parse(a.accepted_at))
    && (context.policy ?? 'local-first') === 'local-only';
  return !!a && typeof a === 'object' && shortText(a.set_version, 100)
    && (a.decision === undefined || accepted)
    && Number.isInteger(a.utterances) && a.utterances >= 40
    && Number.isInteger(a.critical_cases) && a.critical_cases >= 20
    && typeof a.critical_preserved === 'boolean' && (a.critical_preserved || accepted) && a.false_dispatch === 0
    && finite(a.intent_rate) && a.intent_rate >= 0 && a.intent_rate <= 1 && (a.intent_rate >= 0.95 || accepted)
    && a.attempt === 1 && !!context.reasoning
    && a.reasoning_provider === context.reasoning.provider && a.reasoning_model === context.reasoning.model
    // Without a cloud route there is no baseline: local-only needs an
    // explicit "none"; a local-only receipt never qualifies local-first.
    && ((context.policy ?? 'local-first') === 'local-only'
      ? a.cloud_intent_rate === null && a.baseline === 'none'
      : finite(a.cloud_intent_rate) && a.cloud_intent_rate <= 1 && a.intent_rate >= a.cloud_intent_rate && a.baseline !== 'none');
}

// True only when this profile's valid receipt records that the contract suite
// checked verbatim Realtime output (transcript equal to the input).
function receiptVerbatim(profile, context = {}) {
  if (profile.route !== 'local' || profile.protocol !== 'openai-realtime-ws' || profile.capability !== 'tts' || !qualified(profile, context)) return false;
  try { return JSON.parse(readPrivate(profile.receiptFile, 16384).text).verbatim_tts === true; } catch { return false; }
}

// ---- probe classification --------------------------------------------------
// Optional capability fields are untrusted display data; out-of-bounds values
// make the record malformed. Returns the declared subset or null if invalid.
function declared(record, capability) {
  const out = {};
  if (record.protocols !== undefined) {
    if (!Array.isArray(record.protocols) || !record.protocols.length || record.protocols.length > 2
        || record.protocols.some(p => !PROTOCOLS.has(p)) || new Set(record.protocols).size !== record.protocols.length) return null;
    out.protocols = [...record.protocols];
  }
  for (const key of ['incremental_text_input', 'verbatim_tts']) {
    if (record[key] === undefined) continue;
    if (capability !== 'tts' || typeof record[key] !== 'boolean') return null;
    out[key] = record[key];
  }
  if (record.emotion !== undefined) {
    const e = record.emotion;
    if (capability !== 'tts' || !e || typeof e !== 'object' || Array.isArray(e) || !EMOTION_MODES.has(e.mode)) return null;
    const emotion = { mode: e.mode };
    if (e.styles !== undefined) {
      if (!Array.isArray(e.styles) || e.styles.length > 32 || e.styles.some(s => !shortText(s))) return null;
      emotion.styles = [...e.styles];
    }
    if (e.tag_format !== undefined) { if (!shortText(e.tag_format)) return null; emotion.tag_format = e.tag_format; }
    if (e.intensity !== undefined) {
      const i = e.intensity;
      if (!i || typeof i !== 'object' || !finite(i.min) || !finite(i.max) || i.min > i.max || i.max > 1) return null;
      emotion.intensity = { min: i.min, max: i.max };
    }
    out.emotion = emotion;
  }
  return out;
}

// A complete ready record for this profile, or null.
function readyRecord(record, profile) {
  const c = profile.capability;
  if (record.ready !== true || record.model !== profile.model || record.revision !== profile.expectedRevision
      || !Number.isInteger(record.max_concurrent_requests) || record.max_concurrent_requests < 1) return null;
  if (c === 'stt' && !(Array.isArray(record.input_formats) && record.input_formats.includes('wav-pcm16-mono-24000')
      && typeof record.max_audio_seconds === 'number' && record.max_audio_seconds >= 60 && finite(record.last_warmup_ms))) return null;
  if (c === 'tts' && !(Array.isArray(record.voices) && record.voices.includes(profile.voice)
      && Array.isArray(record.output_formats) && record.output_formats.includes('pcm16le-mono-24000')
      && record.streaming_output === true && finite(record.last_warmup_first_byte_ms)
      && finite(record.last_warmup_real_time_factor))) return null;
  const out = declared(record, c);
  // A Realtime profile needs the service to declare that protocol.
  if (out && profile.protocol === 'openai-realtime-ws' && !(out.protocols || []).includes('openai-realtime-ws')) return null;
  return out;
}

// Outcome of one completed probe: good | not_ready | transient | setup.
async function classifyResponse(response, profile) {
  const status = response.status;
  if (status === 200) {
    let record;
    try { record = JSON.parse((await boundedBytes(response.body, PROBE_LIMIT)).toString('utf8')); }
    catch { return { outcome: 'setup', reason: 'voice_speech_health_invalid' }; }
    if (!record || typeof record !== 'object' || Array.isArray(record)
        || record.protocol !== 'pentacle-speech/1' || record.capability !== profile.capability) {
      return { outcome: 'setup', reason: 'voice_speech_health_identity' };
    }
    if (record.ready === false) {
      return NOT_READY_REASONS.has(record.reason) ? { outcome: 'not_ready', reason: record.reason }
        : { outcome: 'setup', reason: 'voice_speech_health_invalid' };
    }
    const info = readyRecord(record, profile);
    return info ? { outcome: 'good', declared: info } : { outcome: 'setup', reason: 'voice_speech_health_mismatch' };
  }
  let code = null;
  try {
    const value = JSON.parse((await boundedBytes(response.body, 4096)).toString('utf8'));
    code = typeof value?.error?.code === 'string' ? value.error.code : null;
  } catch { /* status decides */ }
  if (status === 429) return QUOTA_CODES.has(code) ? { outcome: 'setup', reason: 'voice_speech_quota' } : { outcome: 'transient' };
  if (status >= 500) return { outcome: 'transient' };
  return { outcome: 'setup', reason: status === 401 || status === 403 ? 'voice_speech_auth' : 'voice_speech_health_unsupported' };
}

// Network outcome: a refused peer, origin or redirect is setup; everything
// else (timeout, refused or reset connection, TLS handshake) is transient.
function classifyError(error) {
  if (error instanceof SpeechError && ['voice_speech_peer_refused', 'voice_speech_origin_refused',
    'voice_speech_redirect_refused', 'voice_speech_response_limit'].includes(error.code)) {
    return { outcome: 'setup', reason: error.code };
  }
  if (error instanceof VoiceError && !(error instanceof SpeechError)) return { outcome: 'setup', reason: error.code };
  return { outcome: 'transient' };
}

// ---- state machine ---------------------------------------------------------
class Health {
  constructor(profile, { now = Date.now, context = {}, isQualified = p => qualified(p, context) } = {}) {
    this.profile = profile; this.now = now;
    this.unqualified = !isQualified(profile);
    // No good probe yet: stale until the first one completes.
    this.base = 'stale'; this.since = this.now();
    this.lastGood = null; this.good = 0; this.lastCounted = null;
    this.holdUntil = 0; this.transients = [];
    this.declared = null; this.reason = null;
  }
  state() {
    if (this.unqualified) return 'unqualified';
    if (this.base === 'ready' && (this.lastGood === null || this.now() - this.lastGood >= STALE_MS)) return 'stale';
    return this.base;
  }
  ready() { return this.state() === 'ready'; }
  enter(base, reason = null) {
    this.base = base; this.since = this.now(); this.good = 0; this.lastCounted = null;
    if (reason) this.reason = reason;
  }
  // A recovering state (setup_needed or circuit_open after its hold) needs
  // RECOVERY_PROBES consecutive good probes whose starts are each at least one
  // interval after the previous counted start.
  recover(result, startedAt) {
    if (result.outcome !== 'good') { this.good = 0; this.lastCounted = null; return; }
    if (this.lastCounted !== null && startedAt - this.lastCounted < PROBE_INTERVAL_MS) return;
    this.good++; this.lastCounted = startedAt; this.declared = result.declared;
    if (this.good >= RECOVERY_PROBES) { this.enter('ready'); this.reason = null; this.lastGood = this.now(); }
  }
  // One completed probe that started at `startedAt`.
  probe(result, startedAt) {
    if (this.unqualified) return;
    if (startedAt < this.since) return; // began before the last fencing transition
    const base = this.base;
    if (result.outcome === 'setup') {
      if (base === 'circuit_open' && startedAt < this.holdUntil) return;
      this.enter('setup_needed', result.reason);
      return;
    }
    if (base === 'setup_needed') return this.recover(result, startedAt);
    if (base === 'circuit_open') {
      if (startedAt < this.holdUntil) return;
      return this.recover(result, startedAt);
    }
    if (result.outcome === 'good') {
      this.lastGood = this.now(); this.declared = result.declared; this.reason = null;
      if (base !== 'ready') { this.base = 'ready'; }
    } else if (result.outcome === 'not_ready') {
      this.base = 'not_ready'; this.reason = result.reason;
    } else if (result.outcome === 'transient' && (base === 'ready' || base === 'not_ready')) {
      this.base = 'stale';
    }
  }
  // Outcome of a real STT/TTS request on this profile.
  request(kind) {
    if (this.unqualified) return;
    if (kind === 'setup' || kind === 'quota') {
      this.enter('setup_needed', kind === 'quota' ? 'voice_speech_quota' : 'voice_speech_auth');
      return;
    }
    if (kind !== 'transient') return;
    const state = this.state();
    if (!['ready', 'stale', 'not_ready'].includes(state)) return;
    const now = this.now();
    this.transients = this.transients.filter(t => now - t < CIRCUIT_WINDOW_MS);
    this.transients.push(now);
    if (this.transients.length >= 2) {
      this.transients = [];
      this.enter('circuit_open', 'voice_speech_circuit_open');
      this.holdUntil = now + CIRCUIT_HOLD_MS;
    }
  }
  view() {
    const p = this.profile;
    return { state: this.state(), model: p.model, revision: p.expectedRevision, declared: this.declared };
  }
}

// Request outcome class for a SpeechError from a real call.
function requestClass(error) {
  if (!error) return 'success';
  if (error.kind === 'auth') return 'setup';
  if (error.kind === 'quota') return 'quota';
  if (['busy', 'unavailable', 'transport'].includes(error.kind)) return 'transient';
  return 'terminal';
}

// ---- probe loop ------------------------------------------------------------
// Fixed rate: a probe starts every interval from the previous start. A probe
// still running at the next start is not overlapped; that start is skipped.
class Prober {
  constructor({ health, loaded, transport, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { health, loaded, transport, now, setTimer, clearTimer });
    this.timer = null; this.running = null; this.closed = false; this.controller = null;
  }
  start() {
    if (this.health.unqualified || this.closed) return;
    this.tick();
  }
  tick() {
    if (this.closed) return;
    const started = this.now();
    if (!this.running) this.running = this.once(started).finally(() => { this.running = null; });
    this.timer = this.setTimer(() => this.tick(), PROBE_INTERVAL_MS);
    this.timer?.unref?.();
  }
  async once(started) {
    const { profile } = this.health;
    const controller = new AbortController(); this.controller = controller;
    const deadline = this.setTimer(() => controller.abort(new Error('probe deadline')), PROBE_DEADLINE_MS);
    deadline?.unref?.();
    let result;
    try {
      const key = credentialFor(profile, this.loaded);
      const response = await this.transport.request(profile, profile.origin + '/health/ready/' + profile.capability,
        { method: 'GET', headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' }, signal: controller.signal });
      result = await classifyResponse(response, profile);
    } catch (error) {
      result = classifyError(error);
    } finally { this.clearTimer(deadline); this.controller = null; }
    if (!this.closed) this.health.probe(result, started);
    return result;
  }
  close() {
    this.closed = true; this.clearTimer(this.timer); this.controller?.abort(new Error('closed'));
  }
}

// ---- cloud host check ------------------------------------------------------
// Every cloud host must resolve to permitted addresses before voice is ready.
// A forbidden address is permanent; a DNS failure retries every 10s for at
// most 5 minutes, then stays failed until restart.
class CloudCheck {
  constructor({ profiles, transport, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    retryMs = 10000, windowMs = 5 * 60 * 1000 }) {
    Object.assign(this, { transport, now, setTimer, clearTimer, retryMs, windowMs });
    const seen = new Map();
    for (const p of profiles) if (p.route === 'cloud' && !seen.has(p.host)) seen.set(p.host, p);
    this.pending = [...seen.values()];
    this.reason = this.pending.length ? 'voice_speech_cloud_dns_pending' : null;
    this.started = this.now(); this.timer = null; this.closed = false;
    this.settled = this.pending.length ? new Promise(resolve => { this.resolve = resolve; }) : Promise.resolve();
  }
  start() { if (this.pending.length) void this.attempt(); return this.settled; }
  finish(reason) { this.reason = reason; this.pending = []; this.resolve?.(); }
  async attempt() {
    const remaining = [];
    for (const profile of this.pending) {
      try { await this.transport.addresses(profile, profile.host); }
      catch (error) {
        if (this.closed) return;
        if (error instanceof SpeechError && error.code === 'voice_speech_peer_refused') {
          return this.finish('voice_speech_cloud_private_address');
        }
        remaining.push(profile);
      }
    }
    if (this.closed) return;
    this.pending = remaining;
    if (!remaining.length) return this.finish(null);
    if (this.now() - this.started + this.retryMs > this.windowMs) return this.finish('voice_speech_cloud_dns_failed');
    this.timer = this.setTimer(() => void this.attempt(), this.retryMs);
    this.timer?.unref?.();
  }
  close() { this.closed = true; this.clearTimer(this.timer); this.resolve?.(); }
}

module.exports = { receiptVerbatim, Health, Prober, CloudCheck, qualified, classifyResponse, classifyError, requestClass, declared,
  PROBE_INTERVAL_MS, PROBE_DEADLINE_MS, STALE_MS, CIRCUIT_HOLD_MS, CIRCUIT_WINDOW_MS };
