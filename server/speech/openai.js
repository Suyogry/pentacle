'use strict';
// Cloud speech and conversation adapters for the pinned OpenAI API origin.
// Each call is a single attempt: no SDK, HTTP or model retries, no redirects.
const crypto = require('node:crypto');
const { providerKey } = require('../voice_config');
const { SpeechError, errorFrom, transportError, boundedBytes, PcmFramer, wav,
  MAX_STT_BYTES, MAX_TRANSCRIPT, BYTES_PER_SECOND, MAX_TTS_SECONDS } = require('./contract');

const ORIGIN = 'https://api.openai.com';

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
  constructor(config, { fetchImpl = fetch, origin = ORIGIN } = {}) {
    this.config = config; this.fetch = fetchImpl; this.origin = origin;
  }
  headers(extra = {}) {
    return { Authorization: 'Bearer ' + providerKey(this.config), ...extra };
  }
  // One completed utterance -> its complete final transcript. Valid empty text
  // is a distinct `empty` failure: it never falls back and never dispatches.
  async transcribe(audio, { signal, timeoutMs = 12000 } = {}) {
    if (!Buffer.isBuffer(audio) || !audio.length || audio.length % 2 || audio.length > MAX_STT_BYTES) {
      throw new SpeechError('input', 'voice_speech_input_invalid');
    }
    const form = new FormData();
    form.set('model', this.config.cloudSttModel);
    form.set('file', new Blob([wav(audio)], { type: 'audio/wav' }), 'utterance.wav');
    form.set('response_format', 'json');
    const guard = watchdog(signal, { firstByteMs: timeoutMs, stallMs: timeoutMs, totalMs: timeoutMs });
    try {
      let response;
      try {
        response = await this.fetch(this.origin + '/v1/audio/transcriptions', { method: 'POST', body: form,
          headers: this.headers(), redirect: 'error', signal: guard.signal });
      } catch (error) { throw transportError(error, signal); }
      if (!response.ok) throw await errorFrom(response, 'openai');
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
    const guard = watchdog(signal, { firstByteMs, stallMs, totalMs });
    const framer = new PcmFramer();
    try {
      let response;
      try {
        response = await this.fetch(this.origin + '/v1/audio/speech', { method: 'POST', redirect: 'error', signal: guard.signal,
          headers: this.headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ model: this.config.cloudTtsModel, voice: this.config.cloudTtsVoice, input: text, response_format: 'pcm' }) });
      } catch (error) { throw transportError(error, signal); }
      if (!response.ok) throw await errorFrom(response, 'openai');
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
  constructor(config, { fetchImpl = fetch, origin = ORIGIN } = {}) {
    this.config = config; this.fetch = fetchImpl; this.origin = origin;
  }
  // One bounded Responses round. Returns only a `response.completed` result;
  // failed, incomplete or truncated streams throw and can never dispatch.
  async create({ instructions, input, tools = [], signal, timeoutMs = 10000, maxOutputTokens = 512, owner = '' }) {
    const body = JSON.stringify({ model: this.config.reasoningModel, instructions, input, tools,
      tool_choice: tools.length ? 'auto' : 'none', parallel_tool_calls: false, store: false, stream: true,
      max_output_tokens: maxOutputTokens, include: ['reasoning.encrypted_content'],
      // Keyed so the provider cannot link it to a known owner identity.
      safety_identifier: crypto.createHmac('sha256', providerKey(this.config)).update(String(owner)).digest('hex') });
    const guard = watchdog(signal, { firstByteMs: timeoutMs, stallMs: timeoutMs, totalMs: timeoutMs });
    try {
      let response;
      try {
        response = await this.fetch(this.origin + '/v1/responses', { method: 'POST', redirect: 'error', signal: guard.signal,
          headers: { Authorization: 'Bearer ' + providerKey(this.config), 'Content-Type': 'application/json' }, body });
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
