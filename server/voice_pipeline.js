'use strict';
// One live voice session's chained pipeline:
//   media endpointing -> STT -> committed turn group -> Responses rounds ->
//   existing controller tools -> TTS -> media playback.
// The media worker and speech providers return audio/text only; authority
// comes from committed turn groups and the companion's synchronous guards.
const crypto = require('node:crypto');
const { TurnGroups } = require('./speech/turns');
const { Speaker } = require('./speech/speaker');
const { converse } = require('./speech/conversation');
const { MAX_STT_BYTES, SpeechError } = require('./speech/contract');

// Wave 2l: a listener's "mm-hm" while the companion speaks does not take the
// floor. At most three words from this list; anything else is a turn.
const BACKCHANNEL = /^(?:(?:m+|m+h+m+|mhm|uh huh|uh-huh|yeah|yes|yep|okay|ok|right|sure|go on|i see|got it|cool|nice|wow)\s*)+$/;
const backchannel = text => {
  const plain = String(text || '').toLowerCase().replace(/[^a-z\- ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return !!plain && plain.split(' ').length <= 3 && BACKCHANNEL.test(plain);
};
const HOLD_MS = 700;
const ASKING = /\?|It asks:|It needs:/;

const SESSION_LIMITS = { stt: 120, tts: 300, responses: 120, groups: 120, summaries: 120 };
const REPEAT = 'I could not reliably hear that. Please say it again. No task was submitted.';
const QUOTA = 'Cloud speech quota is exhausted. Please continue on your phone or laptop.';
const CLI_QUOTA = 'Your Claude or Codex usage limit was reached. Please continue on your phone or laptop.';
// A quota block on listening or reasoning leaves the session unable to
// answer, so it stops every paid STT and Responses request; TTS is blocked
// only by its own quota.

class VoicePipeline {
  constructor({ runtime, companion, link, speech, responses, now = Date.now, limits = {} }) {
    this.r = runtime; this.companion = companion; this.link = link;
    this.speech = speech; this.responses = responses; this.now = now;
    this.limits = { ...SESSION_LIMITS, ...limits };
    this.counts = { stt: 0, tts: 0, responses: 0, groups: 0, summaries: 0 };
    this.turns = new TurnGroups({ now });
    this.speaker = new Speaker({ tts: speech, link, now, count: kind => this.count(kind),
      notify: (type, fields) => this.client({ type, ...fields }) });
    this.audio = new Map();   // utterance_id -> Buffer[] (memory only)
    this.conversing = null;   // snapshot being reasoned over
    this.reasoning = null;    // AbortController for the in-flight Responses round
    this.reasoned = new WeakSet(); // snapshots already sent to reasoning once
    this.fenced = null;       // snapshot whose reasoning ended only because the control lease lapsed
    this.lifetime = new AbortController();
    this.notices = [];
    this.reading = [];        // { text, resume } still to be spoken, in order
    this.readingNow = false;  // the id of the reading item being spoken, or false
    this.timer = null; this.closed = false;
  }
  listeningBlocked() { return this.companion.quotaBlocked('stt') || this.companion.quotaBlocked('reasoning'); }
  count(kind) {
    // A quota-blocked cloud profile makes no new paid request.
    if (['stt', 'responses'].includes(kind) && this.listeningBlocked()) return false;
    if (kind === 'tts' && this.companion.quotaBlocked('tts')) return false;
    if (kind === 'summaries' && this.companion.quotaBlocked('reasoning')) return false;
    if (this.counts[kind] >= this.limits[kind]) return false;
    this.counts[kind]++; return true;
  }
  live() { return !this.closed && !this.r.closing && this.now() - this.r.lastControl <= 20000; }
  client(event) { if (!this.closed && !this.link.closed()) { try { this.link.event(event); } catch { /* lost() handles */ } } }
  start() { this.client({ type: 'session.updated' }); }
  // ---- media events ----------------------------------------------------
  onMedia(event) {
    if (this.closed) return;
    // Playback is activity: a long reading must not reach the idle limit.
    if (event.type.startsWith('playback_')) { this.companion.touch(this.r); this.speaker.onMedia(event); return; }
    this.companion.touch(this.r);
    // A held utterance stays outside the turn groups until it is classified.
    const held = this.hold && this.hold.id === event.utterance_id ? this.hold : null;
    if (event.type === 'speech_started' && this.hold && !held) this.promote();
    if (event.type === 'speech_started' && this.canHold()) {
      this.hold = { id: event.utterance_id, chunks: [], bytes: 0, stopped: false,
        timer: setTimeout(() => { if (this.hold?.id === event.utterance_id && !this.hold.stopped) this.promote(); }, HOLD_MS) };
      this.hold.timer.unref?.();
      return;
    }
    if (held && event.type === 'utterance_audio') {
      held.chunks.push(event.audio); held.bytes += event.audio.length;
      if (held.bytes > MAX_STT_BYTES) this.promote();
      return;
    }
    if (held && event.type === 'speech_stopped') {
      clearTimeout(held.timer);
      if (event.reason === 'max_duration') this.promote();
      else { held.stopped = true; this.companion.track(this.classify(held)); return; }
    }
    this.media(event);
  }
  // Held only while the companion's own reply or a reading item plays and
  // nothing awaits the operator: no group, no decision, no pending action,
  // and the playing item asks nothing.
  canHold() {
    const d = this.r.decision;
    return !this.hold && this.speaker.speaking() && !this.conversing && !this.turns.pending() && !this.turns.speaking
      && !(d?.state === 'presenting') && !this.companion.pendingAction(this.r) && !ASKING.test(this.playing || '');
  }
  // One transcription decides: a backchannel is dropped; anything else, or a
  // failure, becomes a normal turn with the same utterance and transcript.
  async classify(held) {
    let text = null;
    if (this.count('stt')) {
      try { text = await this.speech.transcribe(Buffer.concat(held.chunks), { group: {}, signal: this.lifetime.signal }); }
      catch { text = null; }
    }
    if (this.closed || this.hold !== held) return;
    if (text && backchannel(text)) { this.hold = null; return; }
    this.promote(text);
  }
  // Replays the held utterance into the normal handling.
  promote(text = null) {
    const held = this.hold;
    if (!held) return;
    this.hold = null; clearTimeout(held.timer);
    this.media({ type: 'speech_started', utterance_id: held.id });
    for (const audio of held.chunks) this.media({ type: 'utterance_audio', utterance_id: held.id, audio });
    if (!held.stopped) return;
    if (!text) { this.media({ type: 'speech_stopped', utterance_id: held.id }); return; }
    const attempt = this.turns.stopped(held.id);
    if (attempt && typeof attempt === 'object') { this.failed(attempt.reason); return; }
    this.audio.delete(held.id);
    if (attempt) this.recognize(held.id, attempt, text);
  }
  media(event) {
    if (event.type === 'speech_started') {
      // Barge-in: new speech fences every older reply, readback and stream.
      if (this.speaker.speaking() || this.conversing) this.speaker.interrupt();
      // New speech supersedes the snapshot: stop paying for its reasoning.
      this.reasoning?.abort();
      const d = this.r.decision;
      if (d?.state === 'presenting' && !d.readback_finished) d.readback_interrupted = true;
      // A lease-fenced turn never joins new speech: its words are not reasoned again.
      if (this.fenced) { this.fenced = null; this.turns.fail('voice_control_lease_lapsed'); }
      this.erase();
      const result = this.turns.onset(event.utterance_id);
      if (result.failed) { this.failed(result.reason); return; }
      this.audio.set(event.utterance_id, []);
      this.client({ type: 'input_audio_buffer.speech_started', item_id: event.utterance_id });
    } else if (event.type === 'utterance_audio') {
      const chunks = this.audio.get(event.utterance_id);
      if (!chunks) return; // audio of a failed or superseded capture
      if (!this.turns.audio(event.utterance_id, event.audio.length)) {
        this.audio.delete(event.utterance_id);
        if (!this.turns.pending()) this.failed(this.turns.group?.reason || 'voice_capture_failed');
        return;
      }
      chunks.push(event.audio);
      if (chunks.reduce((n, c) => n + c.length, 0) > MAX_STT_BYTES) this.failed(this.turns.fail('voice_utterance_too_large')?.reason);
    } else if (event.type === 'speech_stopped') {
      if (event.reason === 'max_duration') { this.failed(this.turns.fail('voice_utterance_too_long')?.reason); return; }
      const attempt = this.turns.stopped(event.utterance_id);
      if (attempt && typeof attempt === 'object') { this.failed(attempt.reason); return; }
      if (attempt) this.companion.track(this.transcribe(event.utterance_id, attempt));
    }
  }
  erase(keep = null) {
    for (const id of [...this.audio.keys()]) if (!this.turns.slots.has(id) && id !== keep) this.audio.delete(id);
  }
  // ---- recognition -----------------------------------------------------
  async transcribe(utteranceId, attempt) {
    const audio = Buffer.concat(this.audio.get(utteranceId) || []);
    const group = this.turns.group || {};
    if (!this.count('stt')) {
      this.failed(this.turns.fail(this.listeningBlocked() ? 'voice_cloud_quota_exhausted' : 'voice_session_stt_limit')?.reason);
      return;
    }
    let text;
    // The router snapshots the group's route at its first transcription.
    try { text = await this.speech.transcribe(audio, { group, signal: this.lifetime.signal }); }
    catch (error) {
      if (this.closed) return;
      const failure = this.turns.fail(error.code || 'voice_stt_failed', utteranceId, attempt);
      if (failure) this.failed(failure.reason);
      return;
    } finally { this.audio.delete(utteranceId); }
    this.recognize(utteranceId, attempt, text);
  }
  recognize(utteranceId, attempt, text) {
    if (this.closed || !this.turns.recognized(utteranceId, attempt, text)) {
      if (!this.turns.pending() && this.turns.group?.reason === 'voice_transcript_empty') this.failed('voice_transcript_empty');
      return;
    }
    this.companion.recordInput(this.r, utteranceId, text);
    this.client({ type: 'conversation.item.input_audio_transcription.completed', item_id: utteranceId, transcript: text });
    this.tick();
  }
  failed(reason) {
    if (!reason || this.closed) return;
    this.erase();
    // Only a listening or reasoning block makes repetition pointless; with a
    // speech-only block the repeat prompt still applies (shown as text).
    if (reason === 'voice_cloud_quota_exhausted' || this.listeningBlocked()) {
      // Asking to repeat would only make another paid attempt. Say it once.
      // Said once per block: a CLI usage-limit block that expired and came
      // back is a new block and is announced again.
      const cli = this.companion.cliQuotaUntil > this.now();
      const key = cli ? 'cli:' + this.companion.cliQuotaUntil : 'cloud';
      if (this.quotaSaid !== key) {
        this.quotaSaid = key;
        this.companion.update(this.r, 'conversation', cli ? CLI_QUOTA : QUOTA, cli ? 'voice_reasoning_quota' : 'voice_cloud_quota_exhausted');
        this.say(cli ? CLI_QUOTA : QUOTA);
      }
      return;
    }
    this.companion.update(this.r, 'conversation', REPEAT, 'clarification');
    this.say(REPEAT);
  }
  // ---- commit and conversation -------------------------------------------
  // Called after every recognition and from the companion's 1 s sweep. The
  // quiet grace is enforced by TurnGroups.commit(); a short timer re-checks.
  tick() {
    if (this.closed) return;
    clearTimeout(this.timer);
    if (this.fenced) {
      // The turn's reasoning ended while the control lease was lapsed. When
      // control returns it fails with the repeat request; it is never
      // reasoned or dispatched again.
      if (!this.live()) return;
      this.fenced = null;
      this.failed(this.turns.fail('voice_control_lease_lapsed')?.reason);
      return;
    }
    const snapshot = this.turns.commit();
    if (!snapshot) {
      if (this.turns.pending() && !this.turns.speaking) { this.timer = setTimeout(() => this.tick(), 60); this.timer.unref?.(); }
      else this.flush(); // reading held back, for example by a decision that has since ended
      return;
    }
    if (this.conversing === snapshot) return;
    // Never automatically re-run paid reasoning for the same committed turn
    // (for example after the control lease lapsed and recovered).
    if (this.reasoned.has(snapshot)) return;
    this.reasoned.add(snapshot);
    if (!this.count('groups')) { this.failed(this.turns.fail('voice_session_turn_limit')?.reason); return; }
    this.r.quiet = false;
    this.conversing = snapshot;
    this.companion.track(this.respond(snapshot));
  }
  // The snapshot still owns the conversation: no speech since it committed,
  // same generation, live session and control lease.
  quiet(snapshot) {
    return this.live() && this.turns.epoch === snapshot.epoch && this.turns.generation === snapshot.generation && !this.turns.speaking;
  }
  turn(snapshot) {
    return { id: snapshot.id, text: snapshot.text, epoch: snapshot.epoch,
      live: () => this.quiet(snapshot),
      // Synchronous last guard immediately before a canonical mutation.
      // Resolving the group here makes later speech a new follow-up.
      admit: () => this.live() && this.turns.current(snapshot) && this.turns.resolve(snapshot) };
  }
  async respond(snapshot) {
    try { await this.reason(snapshot); } finally { this.flush(); }
  }
  async reason(snapshot) {
    const turn = this.turn(snapshot);
    // Stop Speaking fences speech for this turn: bind it to the playback epoch
    // in force when reasoning started. The task itself is not cancelled.
    const epoch = this.r.playbackEpoch;
    const audible = () => this.quiet(snapshot) && !this.r.quiet && this.r.playbackEpoch === epoch;
    const reasoning = this.reasoning = new AbortController();
    // Turn groups that reach reasoning: a read-back is confirmed in the next one.
    this.r.groupSeq = (this.r.groupSeq || 0) + 1;
    this.companion.beginGroup(this.r, turn);
    // A holding line is spoken while the lookup runs; the reply follows it.
    let holding = null;
    const onHolding = text => {
      if (!audible()) return;
      const id = 'hold_' + crypto.randomUUID();
      this.companion.recordReply(this.r, id, text);
      this.client({ type: 'response.output_text.done', response_id: id, item_id: id, text });
      holding = this.speak(id, text, audible);
    };
    let result;
    try {
      result = await converse({ responses: this.responses, snapshot, owner: this.r.record.owner, now: this.now, onHolding,
        context: this.companion.history(this.r), guard: () => this.quiet(snapshot),
        runTool: (name, args, call) => this.companion.voiceTool(this.r, turn, name, args, call),
        count: kind => this.count(kind), signal: AbortSignal.any([this.lifetime.signal, reasoning.signal]) });
    } finally {
      if (this.conversing === snapshot) this.conversing = null;
      if (this.reasoning === reasoning) this.reasoning = null;
    }
    if (result.kind === 'quota') this.companion.blockQuota('reasoning', result.until);
    if (!this.quiet(snapshot)) {
      // Fenced by the lease alone (no new speech, same session): hold for the
      // repeat request instead of leaving the turn pending.
      if (!this.closed && !this.r.closing && this.turns.epoch === snapshot.epoch && this.turns.generation === snapshot.generation
          && !this.turns.speaking && this.turns.current(snapshot)) this.fenced = snapshot;
      return;
    }
    if (this.turns.current(snapshot)) this.turns.resolve(snapshot);
    if (holding) await holding;
    if (!audible()) {
      // Stopped while reasoning: keep the text, speak nothing for this turn.
      if (result.state === 'reply' && !result.effect && result.text) {
        const id = 'reply_' + crypto.randomUUID();
        this.companion.recordReply(this.r, id, result.text);
        this.client({ type: 'response.output_text.done', response_id: id, item_id: id, text: result.text });
      } else if (result.state === 'presented' && this.r.decision?.decision_id === result.decision.decision_id) {
        this.r.decision.readback_interrupted = true;
        this.companion.update(this.r, 'decision', 'Speech was stopped before the question was read. Please answer it on your phone.', 'readback_stopped');
      }
      return;
    }
    if (result.state === 'reply') {
      // After an admitted effect, the receipt notice is server-rendered from
      // actual receipt state; the model's completion text is not spoken.
      if (result.effect || !result.text) return;
      const id = 'reply_' + crypto.randomUUID();
      this.companion.recordReply(this.r, id, result.text);
      this.client({ type: 'response.output_text.done', response_id: id, item_id: id, text: result.text });
      await this.speak(id, result.text, audible);
    } else if (result.state === 'presented') {
      await this.readback(result.decision.decision_id);
    } else if (result.state === 'failed' && result.kind === 'quota' && !result.effect && this.companion.cli) {
      // A CLI usage limit: asking to repeat is pointless while it holds, so
      // announce the block once. (OpenAI keeps its Wave 1 behaviour.)
      this.failed(result.reason);
    } else if (result.state === 'limit' || result.state === 'failed') {
      const line = result.effect ? 'I could not finish the reply. Your request was submitted; check its status before repeating it.'
        : 'I could not finish that reply. No new task was submitted. Please say it again.';
      this.companion.update(this.r, 'conversation', line, result.reason || 'response_failed');
      this.say(line);
    }
  }
  // Speaks text completely: an unspoken rest (length stop) is queued first.
  // A reading item interrupted by operator speech resumes from its unheard
  // rest; the companion's own interrupted replies are not resumed.
  async speak(id, text, guard = () => this.live(), { reading = false } = {}) {
    this.client({ type: 'response.created', response: { id, metadata: { voice_turn: id, voice_playback_epoch: String(this.r.playbackEpoch) } } });
    const epoch = this.r.readingEpoch;
    this.playing = text;
    let result;
    try { result = await this.speaker.reply({ id, text, guard }); }
    finally { if (this.playing === text) this.playing = null; }
    if (result.state === 'failed') {
      this.companion.update(this.r, 'speech', 'Speech unavailable; read the reply.', 'speech_unavailable');
      // The rest of the reading, including a summary still being written, is dropped.
      if (reading || this.reading.length) { this.r.readingEpoch++; this.r.summarizing?.abort(); this.clearReading(); }
    } else if (result.rest && !this.closed && !this.r.quiet && this.r.readingEpoch === epoch
        && (result.state === 'played' || reading)) this.reading.unshift({ text: result.rest, resume: reading });
    this.flush();
    return result;
  }
  // Assistant reply text, spoken in order one item per idle point.
  read(text) {
    if (this.closed || this.r.quiet || !text) return;
    this.reading.push({ text, resume: true });
    this.flush();
  }
  clearReading() { this.reading = []; }
  // Server-rendered lines (receipts, failures). Queued while the operator is
  // speaking, a group is pending, or output is active; dropped after Stop.
  say(text) {
    if (this.closed || this.r.quiet) return;
    this.notices.push(text); this.notices = this.notices.slice(-4);
    this.flush();
  }
  flush() {
    if (this.closed || this.r.quiet || (!this.notices.length && !this.reading.length) || this.turns.speaking || this.turns.pending()
        || this.conversing || this.speaker.speaking() || !this.live()) return;
    const id = 'notice_' + crypto.randomUUID();
    if (this.notices.length) {
      const text = this.notices.splice(0).join(' ');
      this.client({ type: 'response.output_text.done', response_id: id, item_id: id, text });
      this.companion.track(this.speak(id, text));
      return;
    }
    // Reading waits while a presented decision is read or awaits its answer.
    const d = this.r.decision;
    if (d?.state === 'presenting' && !d.readback_interrupted && d.expires_at > this.now()) return;
    const { text, resume } = this.reading.shift();
    this.client({ type: 'response.output_text.done', response_id: id, item_id: id, text });
    // speak() starts the next item before it settles, so only the item that
    // set readingNow may clear it.
    const item = this.readingNow = id;
    this.companion.track(this.speak(id, text, undefined, { reading: resume }).finally(() => { if (this.readingNow === item) this.readingNow = false; }));
  }
  // ---- spoken decisions -------------------------------------------------
  async readback(decisionId, regenerate = true) {
    const d = this.r.decision;
    if (!d || d.decision_id !== decisionId) return;
    const check = () => this.live() && this.r.decision === d && d.state === 'presenting' && !d.readback_interrupted
      && d.expires_at > this.now() && !this.turns.speaking;
    const result = await this.speaker.readback({ id: 'decision_' + d.decision_id, text: d.spoken_prompt, expiresAt: d.expires_at, check,
      release: () => this.companion.questionCurrent(d),
      verify: (audio, { timeoutMs }) => {
        if (!this.count('stt')) throw new SpeechError('protocol', 'voice_session_stt_limit');
        // Isolated verification: no expected wording is supplied to STT, and
        // the generated waveform never enters the operator-input path.
        // Both attempts (local, then cloud) fit the single verification budget.
        return this.speech.transcribe(audio, { group: {}, signal: this.lifetime.signal, budgetMs: timeoutMs });
      } });
    if (result.state === 'drained' && check()) {
      // Only a successful drained event arms the decision. Answer epoch must
      // be strictly later than this armed epoch.
      d.readback_finished = true; d.armed_epoch = this.turns.epoch; d.spoken_text = result.transcript;
      this.client({ type: 'response.output_text.done', response_id: 'decision_' + d.decision_id, item_id: 'decision_' + d.decision_id, text: d.spoken_prompt });
      return;
    }
    // One whole-readback regeneration after an eligible provider/transport
    // failure only; never after interruption, mismatch or expiry.
    // Auth and quota failures would fail again on the same provider; a local
    // auth failure that moved the readback to cloud is regenerated there.
    const eligible = ['busy', 'unavailable', 'transport'].includes(result.kind)
      || (result.kind === 'auth' && this.speech.moved?.('decision_' + d.decision_id));
    if (regenerate && ['failed', 'unverified'].includes(result.state) && eligible && check()) {
      this.speaker.interrupt();
      return this.readback(decisionId, false);
    }
    if (result.state === 'changed') d.state = 'stale';
    if (result.state !== 'interrupted') {
      d.readback_interrupted = true;
      this.companion.update(this.r, 'decision', 'The spoken question could not be verified. Please answer it on your phone.',
        result.state === 'changed' ? 'readback_changed' : 'readback_unverified');
    } else if (this.r.quiet && this.r.decision === d && !d.readback_finished) {
      // Stopped by the operator before the question was fully read.
      d.readback_interrupted = true;
      this.companion.update(this.r, 'decision', 'Speech was stopped before the question was read. Please answer it on your phone.', 'readback_stopped');
    }
  }
  // ---- controls -----------------------------------------------------------
  stop() {
    this.r.quiet = true; this.notices = []; this.clearReading();
    this.speaker.interrupt();
  }
  close() {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.timer);
    if (this.hold) { clearTimeout(this.hold.timer); this.hold = null; }
    this.turns.invalidate('voice_session_closed');
    this.lifetime.abort();
    try { this.speaker.interrupt(); } catch { /* link already gone */ }
    this.audio.clear(); this.notices = []; this.clearReading();
  }
}

module.exports = { VoicePipeline, SESSION_LIMITS, REPEAT };
