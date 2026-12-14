'use strict';
// Speech routing (Wave 2a packet section 4). Chooses local or cloud per STT
// group and per TTS reply, falls back once on an eligible failure, keeps
// per-profile quota blocks, and feeds request outcomes into local Health.
//
// STT: the group's route is snapshotted at its first transcription; local may
// be dropped within a group, never added. At most local then cloud, never
// raced. TTS: route chosen at a reply's first segment; a later local segment
// re-checks readiness. Losing readiness applies at once; regaining it applies
// only from the next group or reply.
const { OpenAISpeech } = require('./openai');
const { RealtimeSpeech } = require('./realtime');
const { SpeechError } = require('./contract');
const { requestClass, receiptVerbatim } = require('./readiness');

const STT = { overallMs: 15000, localMs: 3000, cloudMs: 12000, cloudFloorMs: 1500 };
const TTS = { localFirstByteMs: 1500, cloudFirstByteMs: 3000 };
const REPLY_MEMORY = 256;

class Router {
  constructor({ loaded, transport, health = new Map(), now = Date.now, adapter }) {
    this.loaded = loaded; this.health = health; this.now = now;
    // Adapter by protocol. Realtime TTS plays progressively only while the
    // local profile's current ready record declares verbatim_tts.
    const make = adapter || (profile => profile.protocol === 'openai-realtime-ws'
      ? new RealtimeSpeech({ profile, loaded, transport,
        verbatim: (checked => () => checked && !!this.health.get(profile.id)?.ready()
          && this.health.get(profile.id)?.declared?.verbatim_tts === true)(receiptVerbatim(profile)) })
      : new OpenAISpeech({ profile, loaded, transport }));
    this.routes = {};
    for (const capability of ['stt', 'tts']) {
      const pick = route => loaded.profiles.find(p => p.capability === capability && p.route === route) || null;
      const local = pick('local'), cloud = pick('cloud');
      this.routes[capability] = { policy: loaded.policy[capability], local, cloud,
        localAdapter: local && make(local), cloudAdapter: cloud && make(cloud) };
    }
    this.blocked = new Set();   // cloud profile ids blocked by terminal quota until restart
    this.verified = new Set();  // profile ids with at least one successful request
    this.groups = new WeakMap(); // STT group -> { local }
    this.messageGroups = new WeakMap(); // Wave 2p: voice message group -> route
    this.replies = new Map();   // TTS reply id -> { route, moved }
  }
  // ---- eligibility ------------------------------------------------------
  localUsable(capability) {
    const r = this.routes[capability];
    return !!r.local && r.policy !== 'cloud-only' && !!this.health.get(r.local.id)?.ready();
  }
  cloudUsable(capability) {
    const r = this.routes[capability];
    return !!r.cloud && r.policy !== 'local-only' && !this.blocked.has(r.cloud.id);
  }
  eligible(capability) { return this.localUsable(capability) || this.cloudUsable(capability); }
  // No route only because the cloud profile hit its quota.
  quotaBlocked(capability) {
    const r = this.routes[capability];
    return !!r.cloud && this.blocked.has(r.cloud.id) && !this.localUsable(capability);
  }
  // A local request outcome feeds the shared readiness state; a cloud quota
  // failure blocks that cloud profile until restart.
  record(profile, error) {
    // A caller cancellation (Stop, barge-in, End) says nothing about the provider.
    if (error?.code === 'voice_speech_cancelled') return;
    if (!error) this.verified.add(profile.id);
    if (profile.route === 'local') this.health.get(profile.id)?.request(requestClass(error));
    else if (error?.kind === 'quota') this.blocked.add(profile.id);
  }
  unavailable(capability) {
    const r = this.routes[capability];
    if (r.cloud && this.blocked.has(r.cloud.id)) return new SpeechError('quota', 'voice_cloud_quota_exhausted');
    if (!r.local && !r.cloud) return new SpeechError('input', 'voice_speech_profile_missing');
    return new SpeechError('unavailable', 'voice_speech_' + capability + '_unavailable');
  }
  // ---- STT --------------------------------------------------------------
  async transcribe(audio, { group = {}, signal, budgetMs = STT.overallMs } = {}) {
    const r = this.routes.stt;
    const started = this.now();
    const overall = Math.min(STT.overallMs, budgetMs);
    const left = () => overall - (this.now() - started);
    let snap = this.groups.get(group);
    if (!snap) { snap = { local: this.localUsable('stt') }; this.groups.set(group, snap); }
    if (snap.local && !this.localUsable('stt')) snap.local = false; // dropped, never re-added
    if (snap.local) {
      try {
        const text = await r.localAdapter.transcribe(audio, { signal, timeoutMs: Math.max(1, Math.min(STT.localMs, left())) });
        this.record(r.local, null);
        return text;
      } catch (error) {
        this.record(r.local, error);
        snap.local = false;
        if (signal?.aborted || !error.fallback || !this.cloudUsable('stt')) throw error;
      }
    }
    if (!this.cloudUsable('stt')) throw this.unavailable('stt');
    if (left() < STT.cloudFloorMs) throw new SpeechError('transport', 'voice_speech_deadline');
    try {
      const text = await r.cloudAdapter.transcribe(audio, { signal, timeoutMs: Math.min(STT.cloudMs, left()) });
      this.record(r.cloud, null);
      return text;
    } catch (error) { this.record(r.cloud, error); throw error; }
  }
  // Wave 2p: one chunk of a recorded voice message. The route is chosen once
  // per message and never falls back inside it; nothing is recorded, so a
  // message can never change local Health, the verified set or the cloud quota
  // block that live turns depend on. The daemon falls back to Whisper instead.
  async transcribeMessage(audio, { group = {}, signal, timeoutMs = STT.localMs } = {}) {
    let route = this.messageGroups.get(group);
    if (!route) {
      route = this.localUsable('stt') ? 'local' : this.cloudUsable('stt') ? 'cloud' : null;
      if (!route) throw this.unavailable('stt');
      this.messageGroups.set(group, route);
    }
    const adapter = route === 'local' ? this.routes.stt.localAdapter : this.routes.stt.cloudAdapter;
    try { return { text: await adapter.transcribe(audio, { signal, timeoutMs }), route }; }
    catch (error) { if (error && typeof error === 'object') error.route = route; throw error; }
  }
  // ---- TTS --------------------------------------------------------------
  replyState(reply) {
    let state = this.replies.get(reply);
    if (!state) {
      state = { route: this.localUsable('tts') ? 'local' : 'cloud', moved: false };
      this.replies.set(reply, state);
      if (this.replies.size > REPLY_MEMORY) this.replies.delete(this.replies.keys().next().value);
    }
    return state;
  }
  // True once a reply has moved from local to cloud.
  moved(reply) { return !!this.replies.get(reply)?.moved; }
  release(reply) { this.replies.delete(reply); }
  // Streams one segment of `reply`. A local failure before any audio falls
  // back to cloud inside this call (when `fallback` is allowed and `attempt()`
  // grants another provider attempt). A local failure after audio throws with
  // `partial: true`; the Speaker re-fences and restarts the segment, which is
  // then routed to cloud.
  async *synthesize(text, { reply = {}, signal, stallMs, totalMs, fallback = true, attempt = () => true } = {}) {
    const r = this.routes.tts;
    const state = this.replyState(reply);
    if (state.route === 'local' && !this.localUsable('tts')) { state.route = 'cloud'; state.moved = true; }
    if (state.route === 'cloud' && !this.cloudUsable('tts')) throw this.unavailable('tts');
    const run = async function* (route) {
      const profile = route === 'local' ? r.local : r.cloud;
      const adapter = route === 'local' ? r.localAdapter : r.cloudAdapter;
      const firstByteMs = route === 'local' ? TTS.localFirstByteMs : TTS.cloudFirstByteMs;
      try {
        yield* adapter.synthesize(text, { signal, firstByteMs, stallMs, totalMs });
        this.record(profile, null);
      } catch (error) { this.record(profile, error); throw error; }
    }.bind(this);
    if (state.route === 'cloud') { yield* run('cloud'); return; }
    let audio = false;
    try {
      for await (const pcm of run('local')) { audio = true; yield pcm; }
    } catch (error) {
      if (signal?.aborted || !error.fallback || !this.cloudUsable('tts')) throw error;
      // The reply adopts cloud from here on.
      state.route = 'cloud'; state.moved = true;
      if (audio) { error.partial = true; throw error; }
      if (!fallback || !attempt()) throw error;
      yield* run('cloud');
    }
  }
  // ---- status -----------------------------------------------------------
  view(capability) {
    const r = this.routes[capability];
    const route = this.localUsable(capability) ? 'local' : this.cloudUsable(capability) ? 'cloud' : 'unavailable';
    return { policy: r.policy, route,
      local: r.local ? { ...(this.health.get(r.local.id)?.view() || {}), protocol: r.local.protocol, verified: this.verified.has(r.local.id) } : null,
      cloud: r.cloud ? { protocol: r.cloud.protocol, state: this.blocked.has(r.cloud.id) ? 'quota_blocked' : this.verified.has(r.cloud.id) ? 'verified'
        : 'configured_unverified', model: r.cloud.model } : null,
      fallback: r.policy === 'local-first' && !!r.cloud };
  }
}

module.exports = { Router, STT, TTS };
