'use strict';
// Spoken output for one session: sentence segmentation, bounded streamed
// synthesis into the media worker and generation fencing. A permission
// readback is a separate whole-utterance path with independent verification.
const crypto = require('node:crypto');
const { SpeechError, BYTES_PER_SECOND, MAX_TTS_SECONDS } = require('./contract');

const LIMITS = { segments: 8, segmentChars: 400, totalChars: 1600, ttsAttempts: 16, replyMs: 60000,
  firstByteMs: 3000, stallMs: 2000, attemptMs: 45000, verifyMs: 10000, heldMs: 12000, drainSlackMs: 5000 };
const FRAME = 960;

const normalizeReadback = text => text.normalize('NFC').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');

// Splits completed text into at most 8 sentence segments of <=400 chars and
// <=1600 chars in total. Overlong sentences split at a word boundary. Text
// past the limits is returned as `out.rest` for the caller to speak next.
// Speaking weight: a digit takes about as long to say as nine letters.
const weight = text => text.length + 8 * (text.match(/\d/g) || []).length;
function segments(text, limits = LIMITS) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?]+(?:[.!?]+["')\]]*|$)/g).map(s => s.trim()).filter(Boolean);
  const out = []; let total = 0;
  for (let index = 0; index < sentences.length; index++) {
    let sentence = sentences[index];
    while (sentence) {
      let piece = sentence;
      if (piece.length > limits.segmentChars) {
        const cut = piece.lastIndexOf(' ', limits.segmentChars);
        piece = piece.slice(0, cut > 0 ? cut : limits.segmentChars);
      }
      if (out.length >= limits.segments || total + piece.length > limits.totalChars) {
        out.rest = [sentence, ...sentences.slice(index + 1)].join(' ');
        return out;
      }
      sentence = sentence.slice(piece.length).trim();
      out.push(piece); total += piece.length;
    }
  }
  return out;
}

class Speaker {
  // `notify(type, fields)` emits passive client events and failures.
  constructor({ tts, link, notify, now = Date.now, limits = {}, count = () => true }) {
    this.tts = tts; this.link = link; this.notify = notify; this.now = now;
    this.limits = { ...LIMITS, ...limits }; this.count = count;
    this.generation = 0; this.controller = new AbortController();
    this.waiting = new Map(); // segment_id -> { resolve, generation }
    this.active = null;       // reply/readback id currently owning output
  }
  // Stop, barge-in, End: fence ALL old output regardless of route.
  interrupt() {
    this.generation++;
    this.controller.abort(new SpeechError('transport', 'voice_speech_cancelled', 409));
    this.controller = new AbortController();
    for (const [, waiter] of this.waiting) waiter.resolve(null);
    this.waiting.clear();
    const wasActive = !!this.active; this.active = null;
    // A failed clear means the link is lost; its own lost() path ends the call.
    try { if (!this.link.closed()) this.link.clear(this.generation); } catch { /* link lost */ }
    if (wasActive) this.notify('output_audio_buffer.cleared', {});
    return this.generation;
  }
  // Reply-internal re-fence after a partial local failure: advances the
  // generation and clears queued audio, but keeps the reply's ownership,
  // budget and controller. Stop, barge-in and End still win via interrupt().
  refence(id) {
    if (!this.active || this.active.id !== id) return null;
    this.generation++;
    for (const [, waiter] of this.waiting) waiter.resolve(null);
    this.waiting.clear();
    try { if (!this.link.closed()) this.link.clear(this.generation); } catch { /* link lost */ }
    return this.generation;
  }
  speaking() { return !!this.active; }
  onMedia(event) {
    if (event.type === 'playback_started' && event.generation === this.generation && this.active && !this.active.started) {
      this.active.started = true; this.notify('output_audio_buffer.started', { response_id: this.active.id });
    } else if (event.type === 'playback_finished') {
      const waiter = this.waiting.get(event.segment_id);
      if (waiter && waiter.generation === event.generation) { this.waiting.delete(event.segment_id); waiter.resolve(event); }
    }
  }
  drained(segmentId, generation) {
    return new Promise(resolve => this.waiting.set(segmentId, { resolve, generation }));
  }
  // A worker that never reports playback_finished must not hold output
  // forever: allow the queued audio's duration plus slack, then fail.
  async finished(promise, audioBytes) {
    let timer;
    const limit = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), audioBytes / BYTES_PER_SECOND * 1000 + this.limits.drainSlackMs); timer.unref?.(); });
    try { return await Promise.race([promise, limit]); } finally { clearTimeout(timer); }
  }
  current(generation, signal, guard) { return generation === this.generation && !signal.aborted && guard(); }
  // Streams one segment. Returns the number of PCM bytes sent; throws a
  // SpeechError on synthesis failure. Never retries the same provider.
  async stream(text, segmentId, generation, signal, guard, budget, reply) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, budget.until - this.now()))]);
    let bytes = 0;
    for await (const pcm of this.tts.synthesize(text, { reply, signal: deadline, firstByteMs: this.limits.firstByteMs,
      stallMs: this.limits.stallMs, totalMs: this.limits.attemptMs,
      attempt: () => ++budget.attempts <= this.limits.ttsAttempts })) {
      budget.audio += pcm.length;
      if (budget.audio > BYTES_PER_SECOND * MAX_TTS_SECONDS) throw new SpeechError('protocol', 'voice_speech_audio_limit');
      if (!(await this.link.play(segmentId, generation, pcm, false, () => this.current(generation, signal, guard)))) return null;
      bytes += pcm.length;
    }
    if (!(await this.link.play(segmentId, generation, Buffer.alloc(0), true, () => this.current(generation, signal, guard)))) return null;
    return bytes;
  }
  // Speaks a completed reply. Resolves { state: 'played' | 'interrupted' |
  // 'failed' }. A failure fences queued audio; canonical text survives.
  // `rest` is the text not yet heard: after a length stop, or from the first
  // segment whose playback had not finished when it was interrupted.
  async reply({ id, text, guard = () => true }) {
    const parts = segments(text, this.limits);
    if (!parts.length) return { state: 'played' };
    // A readback owns output exclusively from synthesis start to drain.
    if (this.active?.readback) return { state: 'interrupted', rest: parts.concat(parts.rest || []).join(' ') };
    let generation = this.generation; const signal = this.controller.signal;
    this.active = { id, started: false };
    const budget = { until: this.now() + this.limits.replyMs, audio: 0, attempts: 0 };
    let last = null, chars = 0, heard = 0, cut = parts.length;
    const rest = from => [...parts.slice(from), parts.rest].filter(Boolean).join(' ') || undefined;
    const stopped = () => ({ state: 'interrupted', rest: rest(heard) });
    const cap = BYTES_PER_SECOND * MAX_TTS_SECONDS;
    try {
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        if (!this.current(generation, signal, guard)) return stopped();
        // End between sentences when the next one, at this reply's measured
        // rate per speaking weight plus 15%, would pass the reply audio cap.
        if (chars && budget.audio + budget.audio / chars * weight(part) * 1.15 > cap) { cut = index; break; }
        if (++budget.attempts > this.limits.ttsAttempts || !this.count('tts')) throw new SpeechError('protocol', 'voice_speech_limit');
        let segmentId = crypto.randomUUID();
        const track = promise => promise.then(event => { if (event && heard === index) heard = index + 1; return event; });
        last = track(this.drained(segmentId, generation));
        let sent;
        try { sent = await this.stream(part, segmentId, generation, signal, guard, budget, id); }
        catch (error) {
          // Partial local audio then failure: re-fence once and restart this
          // sentence (routed to cloud). Completed sentences are not replayed.
          if (!error.partial || !this.current(generation, signal, guard) || ++budget.attempts > this.limits.ttsAttempts) throw error;
          generation = this.refence(id);
          if (generation === null) return stopped();
          segmentId = crypto.randomUUID();
          last = track(this.drained(segmentId, generation));
          sent = await this.stream(part, segmentId, generation, signal, guard, budget, id);
        }
        if (sent === null) return stopped();
        chars += weight(part);
      }
      const finished = await this.finished(last, budget.audio);
      if (finished === 'timeout') throw new SpeechError('transport', 'voice_playback_timeout');
      if (!finished || !this.current(generation, signal, guard)) return stopped();
      this.active = null;
      this.notify('output_audio_buffer.stopped', { response_id: id });
      const left = rest(cut);
      return left ? { state: 'played', rest: left } : { state: 'played' };
    } catch (error) {
      if (!this.current(generation, signal, () => true)) return stopped();
      this.interrupt();
      return { state: 'failed', reason: error.code || 'voice_speech_failed', kind: error.kind };
    } finally {
      if (this.active?.id === id) this.active = null;
      this.tts.release?.(id);
    }
  }
  // Whole-prompt readback: synthesize completely (T0 = valid EOF), verify with
  // isolated STT inside 10 s, release within the 12 s held TTL, then wait for
  // the dedicated drained event with every frame transmitted.
  // `check()` re-validates question/lease/epoch after every await.
  async readback({ id, text, verify, check, expiresAt, release = async () => true }) {
    // Exclusive output: fence anything already playing, then hold the output
    // slot through synthesis and verification so no other reply can start.
    if (this.active) this.interrupt();
    this.active = { id, started: false, readback: true };
    try { return await this.readbackOwned({ id, text, verify, check, expiresAt, release }); }
    finally { if (this.active?.id === id) this.active = null; }
  }
  async readbackOwned({ id, text, verify, check, expiresAt, release }) {
    const generation = this.generation, signal = this.controller.signal;
    const live = () => this.current(generation, signal, check) && this.active?.id === id;
    if (!this.count('tts')) return { state: 'failed', reason: 'voice_speech_limit' };
    const chunks = []; let bytes = 0;
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.limits.replyMs)]);
      // One whole segment; a local failure is handled by the caller's single
      // regeneration (routed to cloud), not by an in-call fallback.
      for await (const pcm of this.tts.synthesize(text, { reply: id, fallback: false, signal: deadline,
        firstByteMs: this.limits.firstByteMs, stallMs: this.limits.stallMs, totalMs: this.limits.attemptMs })) {
        bytes += pcm.length;
        if (bytes > BYTES_PER_SECOND * MAX_TTS_SECONDS) throw new SpeechError('protocol', 'voice_speech_audio_limit');
        chunks.push(pcm);
      }
    } catch (error) {
      return live() ? { state: 'failed', reason: error.code || 'voice_speech_failed', kind: error.kind } : { state: 'interrupted' };
    }
    if (!live()) return { state: 'interrupted' };
    const t0 = this.now(), audio = Buffer.concat(chunks);
    let transcript;
    try { transcript = await verify(audio, { timeoutMs: this.limits.verifyMs }); }
    catch (error) { return live() ? { state: 'unverified', reason: error.code || 'voice_readback_unverified', kind: error.kind } : { state: 'interrupted' }; }
    if (!live()) return { state: 'interrupted' };
    if (normalizeReadback(transcript) !== normalizeReadback(text)) return { state: 'mismatch' };
    // The question must still be exactly the one that was synthesized.
    let current = false;
    try { current = await release(); } catch { current = false; }
    if (!live()) return { state: 'interrupted' };
    if (!current) return { state: 'changed' };
    const durationMs = audio.length / BYTES_PER_SECOND * 1000;
    if (this.now() - t0 > this.limits.verifyMs || this.now() - t0 >= this.limits.heldMs
        || this.now() + durationMs + 1000 >= expiresAt) return { state: 'expired' };
    // Release accepted: from here the held TTL no longer governs playback.
    const segmentId = crypto.randomUUID();
    const drained = this.drained(segmentId, generation);
    if (!(await this.link.play(segmentId, generation, audio, true, live))) return { state: 'interrupted' };
    const finished = await this.finished(drained, audio.length);
    if (!finished || finished === 'timeout' || !live() || finished.frames !== Math.ceil(audio.length / FRAME)) return { state: 'interrupted' };
    this.active = null;
    this.notify('output_audio_buffer.stopped', { response_id: id });
    return { state: 'drained', transcript, generation };
  }
}

module.exports = { Speaker, segments, normalizeReadback, LIMITS };
