'use strict';
// OpenAI-compatible HTTP adapters. A speech adapter serves exactly one
// profile (cloud or local); the reasoning adapter uses the OpenAI origin.
// Every request goes through the speech Transport (address policy, pinning,
// no proxy, no redirects). Each call is a single attempt: no retries.
const crypto = require('node:crypto');
const { VoiceError } = require('../voice_config');
const { Transport, encodeForm } = require('./transport');
const { credentialFor, reasoningProfile } = require('./profiles');
const { SpeechError, errorFrom, transportError, boundedBytes, PcmFramer, wav,
  MAX_STT_BYTES, MAX_TRANSCRIPT, BYTES_PER_SECOND, MAX_TTS_SECONDS } = require('./contract');

const ORIGIN = 'https://api.openai.com';

// The credential is read at use time. A missing or unreadable file is a
// stable configuration code, never a raw filesystem error.
function credential(profile, loaded) {
  try { return credentialFor(profile, loaded); }
  catch (error) { if (error instanceof VoiceError) throw error; throw new VoiceError('voice_api_key_unavailable', 503); }
}

// Aborts the attempt when the first byte or any later byte is late. Each
// limit is independent of the caller's overall deadline signal.
function watchdog(signal, { firstByteMs, stallMs, totalMs }) {
  const controller = new AbortController();
  const expire = () => controller.abort(Object.assign(new Error('deadline'), { code: 'voice_speech_deadline' }));
  let idle = setTimeout(expire, firstByteMs);
  const total = setTimeout(expire, totalMs);
  const onAbort = () => controller.abort(signal.reason);
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  return {
    signal: controller.signal,
    progress() { clearTimeout(idle); idle = setTimeout(expire, stallMs); },
    done() { clearTimeout(idle); clearTimeout(total); signal?.removeEventListener('abort', onAbort); },
  };
}

class OpenAISpeech {
  constructor({ profile, loaded, transport = new Transport() }) {
    this.profile = profile; this.loaded = loaded; this.transport = transport;
  }
  headers(extra = {}) {
    return { Authorization: 'Bearer ' + credential(this.profile, this.loaded), ...extra };
  }
  post(path, options) { return this.transport.request(this.profile, this.profile.base + path, { method: 'POST', ...options }); }
  // One completed utterance -> its complete final transcript. Valid empty text
  // is a distinct `empty` failure: it never falls back and never dispatches.
  async transcribe(audio, { signal, timeoutMs = 12000 } = {}) {
    if (!Buffer.isBuffer(audio) || !audio.length || audio.length % 2 || audio.length > MAX_STT_BYTES) {
      throw new SpeechError('input', 'voice_speech_input_invalid');
    }
    if (this.profile.capability !== 'stt') throw new SpeechError('input', 'voice_speech_capability_invalid');
    const form = new FormData();
    form.set('model', this.profile.model);
    form.set('file', new Blob([wav(audio)], { type: 'audio/wav' }), 'utterance.wav');
    form.set('response_format', 'json');
    const guard = watchdog(signal, { firstByteMs: timeoutMs, stallMs: timeoutMs, totalMs: timeoutMs });
    try {
      let response;
      try {
        const encoded = await encodeForm(form);
        response = await this.post('/audio/transcriptions', { body: encoded.body,
          headers: this.headers({ 'Content-Type': encoded.contentType }), signal: guard.signal });
      } catch (error) { throw transportError(error, signal); }
      if (!response.ok) throw await errorFrom(response, this.profile.dialect);
      let value;
      try { value = JSON.parse((await boundedBytes(response.body, 64 * 1024)).toString('utf8')); }
      catch (error) { throw error instanceof SpeechError ? error : guard.signal.aborted ? transportError(error, signal) : new SpeechError('protocol'); }
      if (!value || typeof value.text !== 'string' || value.text.length > MAX_TRANSCRIPT) throw new SpeechError('protocol');
      if (!value.text.trim()) throw new SpeechError('empty', 'voice_speech_empty_transcript');
      return value.text;
    } catch (error) { throw transportError(error, signal); } finally { guard.done(); }
  }
  // Streams raw mono PCM16 24kHz. Yields only whole samples. A short clean EOF
  // is accepted as success; a reset, stall or odd trailing byte is a failure.
  async *synthesize(text, { signal, firstByteMs = 3000, stallMs = 2000, totalMs = 45000 } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 1600) throw new SpeechError('input', 'voice_speech_text_invalid');
    if (this.profile.capability !== 'tts') throw new SpeechError('input', 'voice_speech_capability_invalid');
    const guard = watchdog(signal, { firstByteMs, stallMs, totalMs });
    const framer = new PcmFramer();
    try {
      let response;
      try {
        response = await this.post('/audio/speech', { signal: guard.signal,
          headers: this.headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ model: this.profile.model, voice: this.profile.voice, input: text, response_format: 'pcm' }) });
      } catch (error) { throw transportError(error, signal); }
      if (!response.ok) throw await errorFrom(response, this.profile.dialect);
      if (!response.body) throw new SpeechError('protocol', 'voice_speech_audio_empty');
      const limit = BYTES_PER_SECOND * MAX_TTS_SECONDS;
      try {
        for await (const chunk of response.body) {
          guard.progress();
          const samples = framer.push(chunk);
          if (framer.bytes > limit) throw new SpeechError('protocol', 'voice_speech_audio_limit');
          if (samples.length) yield samples;
        }
      } catch (error) { throw transportError(error, signal); }
      framer.finish();
    } finally { guard.done(); }
  }
}

// Minimal Server-Sent Events reader for the Responses stream. Bounded total
// size; incomplete trailing events are discarded with the failed stream.
async function* sse(body, maximum) {
  let buffer = ''; let total = 0;
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    total += chunk.length;
    if (total > maximum) throw new SpeechError('protocol', 'voice_reasoning_response_limit');
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, index); buffer = buffer.slice(index + 2);
      const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      let event; try { event = JSON.parse(data); } catch { throw new SpeechError('protocol', 'voice_reasoning_stream_invalid'); }
      yield event;
    }
  }
}

class OpenAIResponses {
  constructor(config, { loaded, transport = new Transport() }) {
    this.config = config; this.loaded = loaded; this.transport = transport; this.profile = reasoningProfile(loaded);
  }
  // One bounded Responses round. Returns only a `response.completed` result;
  // failed, incomplete or truncated streams throw and can never dispatch.
  async create({ instructions, context = '', input, tools = [], signal, timeoutMs = 10000, maxOutputTokens = 512, owner = '' }) {
    const key = credential(this.profile, this.loaded);
    const body = JSON.stringify({ model: this.config.reasoningModel, instructions: instructions + context, input, tools,
      tool_choice: tools.length ? 'auto' : 'none', ...(tools.length ? { parallel_tool_calls: false } : {}), store: false, stream: true,
      max_output_tokens: maxOutputTokens, include: ['reasoning.encrypted_content'],
      // Keyed so the provider cannot link it to a known owner identity.
      safety_identifier: crypto.createHmac('sha256', key).update(String(owner)).digest('hex') });
    const guard = watchdog(signal, { firstByteMs: timeoutMs, stallMs: timeoutMs, totalMs: timeoutMs });
    try {
      let response;
      try {
        response = await this.transport.request(this.profile, this.profile.base + '/responses', { method: 'POST', signal: guard.signal,
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body });
      } catch (error) { throw transportError(error, signal); }
      if (!response.ok) throw await errorFrom(response, 'openai');
      let id = null; let completed = null;
      try {
        for await (const event of sse(response.body, 1024 * 1024)) {
          guard.progress();
          if (event.type === 'response.created' && typeof event.response?.id === 'string') id = event.response.id;
          else if (event.type === 'response.completed') completed = event.response;
          else if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
            throw new SpeechError('protocol', 'voice_reasoning_incomplete');
          }
        }
      } catch (error) { throw transportError(error, signal); }
      if (!completed || completed.status !== 'completed' || !Array.isArray(completed.output)
          || typeof completed.id !== 'string' || (id && completed.id !== id)) {
        throw new SpeechError('protocol', 'voice_reasoning_incomplete');
      }
      return { id: completed.id, output: completed.output };
    } finally { guard.done(); }
  }
}

module.exports = { OpenAISpeech, OpenAIResponses, ORIGIN, sse, watchdog };
