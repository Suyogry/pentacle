'use strict';
// OpenAI Realtime WebSocket schema used strictly as a speech endpoint (Wave 2b
// packet section 3). One socket per attempt, no tools, no provider turn
// detection, no retries. Same interface as OpenAISpeech.
const { VoiceError } = require('../voice_config');
const { Transport } = require('./transport');
const { credentialFor } = require('./profiles');
const { SpeechError, transportError, MAX_STT_BYTES, MAX_TRANSCRIPT, BYTES_PER_SECOND, MAX_TTS_SECONDS } = require('./contract');
const { watchdog } = require('./openai');
const { normalizeReadback: normalize } = require('./speaker');

const MAX_MESSAGE = 256 * 1024;
const MAX_UNKNOWN_EVENTS = 64;
const MAX_UNKNOWN_BYTES = 64 * 1024;
const MAX_INBOUND = { tts: 4 * 1024 * 1024, stt: 1024 * 1024 };
const APPEND_BYTES = 2 * BYTES_PER_SECOND;
const CLOSE_MS = 2000;
const PCM = { type: 'audio/pcm', rate: 24000 };
// Instruction to the speech model only: read the text, never answer it.
const READ_ALOUD = 'You are a text-to-speech voice. Read the user message aloud exactly as written, word for word, '
  + 'in a natural neutral voice. Do not answer it, add to it, omit anything or change any word.';

const TTS_EVENTS = new Set(['session.created', 'session.updated', 'conversation.item.added', 'conversation.item.done',
  'conversation.item.created', 'response.created', 'response.output_item.added', 'response.content_part.added',
  'response.output_audio.delta', 'response.output_audio.done', 'response.output_audio_transcript.delta',
  'response.output_audio_transcript.done', 'response.content_part.done', 'response.output_item.done', 'response.done',
  'rate_limits.updated', 'error']);
const STT_EVENTS = new Set(['session.created', 'session.updated', 'input_audio_buffer.committed', 'conversation.item.added',
  'conversation.item.done', 'conversation.item.created', 'conversation.item.input_audio_transcription.delta',
  'conversation.item.input_audio_transcription.completed', 'conversation.item.input_audio_transcription.failed',
  'rate_limits.updated', 'error']);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;


// Error codes carried by `error` events, failed responses and failed
// transcriptions, with the precedence of contract.js `classify`: refusal,
// quota, input, busy, unavailable. Anything else (including no code) means the
// request did not fit the endpoint: protocol, never a provider hop.
function eventError(code) {
  const c = typeof code === 'string' ? code : '';
  if (c === 'policy_refusal') return new SpeechError('policy_refusal', 'voice_speech_policy_refusal');
  if (c === 'insufficient_quota' || c === 'quota_exceeded') return new SpeechError('quota', 'voice_speech_quota');
  if (['invalid_request_error', 'audio_too_large', 'unsupported_format'].includes(c)) return new SpeechError('input', 'voice_speech_input');
  if (c === 'rate_limit_exceeded' || c === 'overloaded') return new SpeechError('busy', 'voice_speech_busy');
  if (['model_loading', 'model_unavailable', 'service_unavailable', 'server_error'].includes(c)) {
    return new SpeechError('unavailable', 'voice_speech_unavailable');
  }
  return new SpeechError('protocol', 'voice_speech_event_error');
}

// Held (not yet playable) Realtime audio across every attempt on this host
// counts toward the spec's 16MiB raw-audio buffer limit.
const HELD = { bytes: 0, limit: 16 * 1024 * 1024 };

function credential(profile, loaded) {
  try { return credentialFor(profile, loaded); }
  catch (error) { if (error instanceof VoiceError) throw error; throw new VoiceError('voice_api_key_unavailable', 503); }
}

// One socket's inbound events as an async queue with the per-attempt caps.
// Failures (caps, close, socket error) end the queue with a SpeechError.
class Events {
  constructor(ws, known, capability) {
    this.ws = ws; this.known = known; this.limit = MAX_INBOUND[capability];
    this.queue = []; this.waiter = null; this.error = null; this.bytes = 0; this.unknown = 0; this.unknownBytes = 0;
    this.onMessage = (data, binary) => this.receive(data, binary);
    this.onClose = () => this.fail(new SpeechError('transport', 'voice_speech_closed'));
    this.onError = error => this.fail(/Max payload/i.test(error?.message || '') || error?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
      ? new SpeechError('protocol', 'voice_speech_message_limit') : new SpeechError('transport', 'voice_speech_transport'));
    ws.on('message', this.onMessage); ws.on('close', this.onClose); ws.on('error', this.onError);
  }
  receive(data, binary) {
    const size = data.length;
    this.bytes += size;
    if (this.bytes > this.limit) return this.fail(new SpeechError('protocol', 'voice_speech_message_limit'));
    let event = null;
    if (!binary) { try { event = JSON.parse(data.toString('utf8')); } catch { event = null; } }
    if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string') return this.stray(size);
    if (/function_call|output_text/.test(event.type)) return this.fail(new SpeechError('protocol', 'voice_speech_unexpected_output'));
    if (!this.known.has(event.type)) return this.stray(size);
    this.push(event);
  }
  stray(size) {
    this.unknown++; this.unknownBytes += size;
    if (this.unknown > MAX_UNKNOWN_EVENTS || this.unknownBytes > MAX_UNKNOWN_BYTES) this.fail(new SpeechError('protocol', 'voice_speech_event_flood'));
  }
  push(event) { if (this.error) return; this.queue.push(event); this.wake(); }
  fail(error) { if (this.error) return; this.error = error; this.wake(); }
  wake() { const w = this.waiter; this.waiter = null; w?.(); }
  async next() {
    while (!this.queue.length) {
      if (this.error) throw this.error;
      await new Promise(resolve => { this.waiter = resolve; });
    }
    return this.queue.shift();
  }
  detach() {
    this.ws.off('message', this.onMessage); this.ws.off('close', this.onClose); this.ws.off('error', this.onError);
    this.ws.on('error', () => {}); // a late socket error after detach is not an unhandled exception
  }
}

class RealtimeSpeech {
  // `verbatim()` is true only while the profile's current readiness record
  // declares `verbatim_tts: true` (local profiles only; see the router).
  constructor({ profile, loaded, transport = new Transport(), verbatim = () => false }) {
    this.profile = profile; this.loaded = loaded; this.transport = transport; this.verbatim = verbatim;
  }
  url(capability) {
    const base = 'wss://' + this.profile.origin.slice('https://'.length) + '/v1/realtime';
    return capability === 'stt' ? base + '?intent=transcription' : base + '?model=' + encodeURIComponent(this.profile.model);
  }
  // Opens the attempt's socket, or rejects when `aborted` wins. A socket that
  // still opens after losing that race is terminated at once.
  async open(capability, signal, handshakeMs, aborted) {
    const headers = { Authorization: 'Bearer ' + credential(this.profile, this.loaded) };
    const opening = this.transport.socket(this.profile, this.url(capability), { headers, signal, maxPayload: MAX_MESSAGE, handshakeMs });
    let lost = false;
    opening.then(ws => { if (lost) { ws.on('error', () => {}); ws.terminate(); } }, () => {});
    try { return await Promise.race([opening, aborted]); } catch (error) { lost = true; throw error; }
  }
  // Ends the socket: optional response.cancel, close, terminate after 2s.
  // Listeners are removed first so later events are discarded with it.
  static finish(ws, events, cancel) {
    if (!ws) return;
    events?.detach();
    try { if (cancel && ws.readyState === 1) ws.send(JSON.stringify({ type: 'response.cancel' })); } catch { /* closing */ }
    try { ws.close(1000); } catch { /* closed */ }
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* gone */ } }, CLOSE_MS);
    timer.unref?.();
    ws.once('close', () => clearTimeout(timer));
  }
  static send(ws, event) {
    if (ws.readyState !== 1) throw new SpeechError('transport', 'voice_speech_closed');
    ws.send(JSON.stringify(event));
  }

  async transcribe(audio, { signal, timeoutMs = 12000 } = {}) {
    if (!Buffer.isBuffer(audio) || !audio.length || audio.length % 2 || audio.length > MAX_STT_BYTES) {
      throw new SpeechError('input', 'voice_speech_input_invalid');
    }
    if (this.profile.capability !== 'stt') throw new SpeechError('input', 'voice_speech_capability_invalid');
    const guard = watchdog(signal, { firstByteMs: timeoutMs, stallMs: timeoutMs, totalMs: timeoutMs });
    let ws = null, events = null;
    const aborted = new Promise((_, reject) => {
      const stop = () => reject(guard.signal.reason || new Error('aborted'));
      if (guard.signal.aborted) stop(); else guard.signal.addEventListener('abort', stop, { once: true });
    });
    aborted.catch(() => {});
    try {
      ws = await this.open('stt', guard.signal, timeoutMs, aborted);
      events = new Events(ws, STT_EVENTS, 'stt');
      const next = () => Promise.race([events.next(), aborted]);
      RealtimeSpeech.send(ws, { type: 'session.update', session: { type: 'transcription', audio: { input: { format: PCM,
        transcription: { model: this.profile.model }, turn_detection: null } } } });
      for (;;) {
        const event = await next();
        if (event.type === 'error') throw eventError(event.error?.code);
        if (event.type === 'session.updated') break;
      }
      for (let at = 0; at < audio.length; at += APPEND_BYTES) {
        RealtimeSpeech.send(ws, { type: 'input_audio_buffer.append', audio: audio.subarray(at, at + APPEND_BYTES).toString('base64') });
      }
      RealtimeSpeech.send(ws, { type: 'input_audio_buffer.commit' });
      let item = null;
      for (;;) {
        const event = await next();
        if (event.type === 'error') throw eventError(event.error?.code);
        if (event.type === 'input_audio_buffer.committed') {
          if (item || typeof event.item_id !== 'string') throw new SpeechError('protocol', 'voice_speech_item_invalid');
          item = event.item_id; continue;
        }
        if (event.type === 'conversation.item.input_audio_transcription.failed') {
          if (!item || event.item_id !== item) throw new SpeechError('protocol', 'voice_speech_item_invalid');
          throw eventError(event.error?.code);
        }
        if (event.type !== 'conversation.item.input_audio_transcription.completed') continue; // deltas and bookkeeping
        if (!item || event.item_id !== item) throw new SpeechError('protocol', 'voice_speech_item_invalid');
        const text = event.transcript;
        if (typeof text !== 'string' || text.length > MAX_TRANSCRIPT) throw new SpeechError('protocol');
        if (!text.trim()) throw new SpeechError('empty', 'voice_speech_empty_transcript');
        return text;
      }
    } catch (error) {
      throw transportError(error, signal);
    } finally {
      RealtimeSpeech.finish(ws, events, false);
      guard.done();
    }
  }

  // Streams raw PCM16 24kHz for one segment. Progressive only in verbatim
  // mode; otherwise all audio is held until success with a matching transcript.
  async *synthesize(text, { signal, firstByteMs = 3000, stallMs = 2000, totalMs = 45000 } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 1600) throw new SpeechError('input', 'voice_speech_text_invalid');
    if (this.profile.capability !== 'tts') throw new SpeechError('input', 'voice_speech_capability_invalid');
    const progressive = this.profile.route === 'local' && this.verbatim() === true;
    const guard = watchdog(signal, { firstByteMs, stallMs, totalMs });
    let ws = null, events = null, active = false;
    const aborted = new Promise((_, reject) => {
      const stop = () => reject(guard.signal.reason || new Error('aborted'));
      if (guard.signal.aborted) stop(); else guard.signal.addEventListener('abort', stop, { once: true });
    });
    aborted.catch(() => {});
    const held = []; let bytes = 0; let reserved = 0;
    const limit = BYTES_PER_SECOND * MAX_TTS_SECONDS;
    try {
      try {
        ws = await this.open('tts', guard.signal, firstByteMs, aborted);
        events = new Events(ws, TTS_EVENTS, 'tts');
        RealtimeSpeech.send(ws, { type: 'session.update', session: { type: 'realtime', output_modalities: ['audio'],
          instructions: READ_ALOUD, tools: [], tool_choice: 'none', audio: { output: { voice: this.profile.voice, format: PCM } } } });
        RealtimeSpeech.send(ws, { type: 'conversation.item.create', item: { type: 'message', role: 'user',
          content: [{ type: 'input_text', text }] } });
        RealtimeSpeech.send(ws, { type: 'response.create' });
      } catch (error) { throw transportError(error, signal); }
      let response = null, item = null, audioDone = false, transcript = null, deltas = '';
      for (;;) {
        let event;
        try { event = await Promise.race([events.next(), aborted]); } catch (error) { throw transportError(error, signal); }
        const type = event.type;
        if (type === 'error') throw eventError(event.error?.code);
        if (type === 'response.created') {
          if (response || typeof event.response?.id !== 'string') throw new SpeechError('protocol', 'voice_speech_response_invalid');
          response = event.response.id; active = true; continue;
        }
        if (type.startsWith('response.') && type !== 'response.created' && response === null) {
          throw new SpeechError('protocol', 'voice_speech_response_invalid');
        }
        const own = event.response_id === undefined || event.response_id === response;
        if (type === 'response.output_item.added') {
          if (!own || item || event.item?.type !== 'message') throw new SpeechError('protocol', 'voice_speech_unexpected_output');
          item = event.item.id ?? true; continue;
        }
        if (type === 'response.content_part.added' || type === 'response.content_part.done') {
          if (!own || event.part?.type !== 'audio') throw new SpeechError('protocol', 'voice_speech_unexpected_output');
          continue;
        }
        if (type === 'response.output_audio.delta') {
          if (!own || !item || audioDone || typeof event.delta !== 'string' || !BASE64.test(event.delta)) {
            throw new SpeechError('protocol', 'voice_speech_audio_invalid');
          }
          const pcm = Buffer.from(event.delta, 'base64');
          if (pcm.length % 2) throw new SpeechError('protocol', 'voice_speech_audio_odd');
          bytes += pcm.length;
          if (bytes > limit) throw new SpeechError('protocol', 'voice_speech_audio_limit');
          guard.progress();
          if (!pcm.length) continue;
          if (progressive) yield pcm; else {
            if (HELD.bytes + pcm.length > HELD.limit) throw new SpeechError('protocol', 'voice_speech_buffer_limit');
            HELD.bytes += pcm.length; reserved += pcm.length; held.push(pcm);
          }
          continue;
        }
        if (type === 'response.output_audio.done') { if (!own) throw new SpeechError('protocol'); audioDone = true; continue; }
        if (type === 'response.output_audio_transcript.delta') {
          if (!own) throw new SpeechError('protocol');
          if (typeof event.delta === 'string' && deltas.length + event.delta.length <= 8000) deltas += event.delta;
          continue;
        }
        if (type === 'response.output_audio_transcript.done') {
          if (!own || typeof event.transcript !== 'string' || event.transcript.length > MAX_TRANSCRIPT) throw new SpeechError('protocol');
          transcript = event.transcript; continue;
        }
        if (type === 'response.done') {
          if (event.response?.id !== undefined && event.response.id !== response) throw new SpeechError('protocol');
          active = false;
          const status = event.response?.status;
          if (status === 'failed') throw eventError(event.response?.status_details?.error?.code);
          if (status !== 'completed') throw new SpeechError('transport', 'voice_speech_interrupted');
          if (!audioDone || !bytes) throw new SpeechError('protocol', 'voice_speech_audio_empty');
          const said = transcript ?? (deltas || null);
          if (said === null || normalize(said) !== normalize(text)) {
            throw new SpeechError('protocol', 'voice_speech_transcript_mismatch');
          }
          break;
        }
        // session/conversation bookkeeping, output_item.done, rate limits
      }
      RealtimeSpeech.finish(ws, events, false); ws = null;
      // The held budget is released in `finally`, after the last chunk.
      if (!progressive) for (const pcm of held) yield pcm;
    } finally {
      HELD.bytes -= reserved;
      RealtimeSpeech.finish(ws, events, active);
      guard.done();
    }
  }
}

module.exports = { RealtimeSpeech, eventError, HELD, READ_ALOUD, MAX_MESSAGE, MAX_UNKNOWN_EVENTS, MAX_UNKNOWN_BYTES };
