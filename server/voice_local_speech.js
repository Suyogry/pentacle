'use strict';
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { VoiceError, privateFile, providerKey, loopbackURL } = require('./voice_config');
const { TOOLS, INSTRUCTIONS, boundedText } = require('./voice_realtime');
const MAX_AUDIO = 24000 * 2 * 40;
const CALL = /^local_([0-9a-f-]{36})$/;
const normalizeReadback = text => text.normalize('NFC').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
function pcm(value, maximum) {
  if (typeof value !== 'string' || value.length > Math.ceil(maximum / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new VoiceError('voice_speech_audio_invalid', 502);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length % 2 || bytes.length > maximum) throw new VoiceError('voice_speech_audio_invalid', 502);
  return bytes;
}
function wav(audio) {
  const head = Buffer.alloc(44);
  head.write('RIFF'); head.writeUInt32LE(audio.length + 36, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(24000, 24); head.writeUInt32LE(48000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(audio.length, 40);
  return Buffer.concat([head, audio]);
}

class LocalSpeechProvider {
  constructor(config, { fetchImpl = fetch, WebSocketImpl = WebSocket, autoProbe = true } = {}) {
    this.config = config; this.fetch = fetchImpl; this.WebSocket = WebSocketImpl;
    this.base = loopbackURL(config.speechURL);
    this.health = { ready: false, reason: 'voice_speech_unavailable' };
    this.probing = false; this.disposed = false;
    if (autoProbe) {
      void this.probe(); this.timer = setInterval(() => { void this.probe(); }, 5000); this.timer.unref();
    }
  }
  token() {
    let value;
    try { value = privateFile(this.config.speechTokenFile); } catch { throw new VoiceError('voice_speech_token_required', 503); }
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(value)) throw new VoiceError('voice_speech_token_invalid', 503);
    return value;
  }
  async request(path, body, signal, timeout = 5000) {
    let response;
    try {
      response = await this.fetch(this.base + path, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + this.token(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]) });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 && path.endsWith('/close')) return {};
        throw new VoiceError('voice_speech_unavailable', 503);
      }
      return JSON.parse(await boundedText(response, 128 * 1024));
    } catch (error) {
      throw error instanceof VoiceError ? error : new VoiceError('voice_speech_unavailable', 503);
    }
  }
  async probe() {
    if (this.probing || this.disposed) return;
    this.probing = true;
    try {
      const result = await this.request('/v1/health');
      if (result.protocol !== 1 || result.engine !== 'vibevoice' || !['microsoft/VibeVoice-Realtime-0.5B', 'microsoft/VibeVoice-1.5B'].includes(result.model) || result.ready !== true) throw new Error();
      this.health = { ready: true, reason: null, model: result.model, device: result.device || null,
        first_chunk_ms: result.first_chunk_ms, real_time_factor: result.real_time_factor,
        performance_warning: Number.isFinite(result.real_time_factor) && result.real_time_factor > 1 };
    } catch (error) { this.health = { ready: false, reason: error.code || 'voice_speech_unavailable' }; }
    finally { this.probing = false; }
  }
  readiness() { return { ...this.health }; }
  dispose() { this.disposed = true; clearInterval(this.timer); }
  async hangup(callId) {
    const match = CALL.exec(callId || '');
    if (!match) throw new VoiceError('voice_call_id_invalid', 502);
    await this.request('/v1/calls/' + match[1] + '/close', {});
  }
  async connect(url, headers, onMessage, onLost, signal) {
    const ws = new this.WebSocket(url, { headers, maxPayload: 256 * 1024, handshakeTimeout: 8000 });
    ws.on('message', bytes => { try { onMessage(JSON.parse(bytes.toString())); } catch { onLost(); } });
    ws.on('error', onLost); ws.on('close', onLost);
    await new Promise((resolve, reject) => {
      const abort = () => { ws.terminate(); reject(new VoiceError('voice_start_cancelled', 409)); };
      const failed = () => { signal.removeEventListener('abort', abort); reject(new VoiceError('voice_speech_connection_lost', 503)); };
      signal.addEventListener('abort', abort, { once: true });
      ws.once('error', failed); ws.once('close', failed);
      ws.once('open', () => { signal.removeEventListener('abort', abort); ws.off('error', failed); ws.off('close', failed); resolve(); });
      if (signal.aborted) abort();
    });
    return ws;
  }
  async verify(audio, signal) {
    const form = new FormData();
    form.set('file', new Blob([wav(audio)], { type: 'audio/wav' }), 'readback.wav');
    form.set('model', 'gpt-4o-transcribe'); form.set('response_format', 'json');
    const response = await this.fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', body: form,
      headers: { Authorization: 'Bearer ' + providerKey(this.config) }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
    if (!response.ok) { await response.body?.cancel(); throw new VoiceError('voice_readback_unverified', 502); }
    const result = JSON.parse(await boundedText(response));
    if (typeof result.text !== 'string' || result.text.length > 8000) throw new VoiceError('voice_readback_unverified', 502);
    return result.text;
  }
  async create({ sdp, owner, onEvent, onLost, onCreated, signal, context = [], getReadback = () => null }) {
    const id = crypto.randomUUID(), callId = 'local_' + id;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
    const lifetime = new AbortController();
    let worker, model, heartbeat, closed = false, ready = false, generation = 0, epoch = 0, utterance = null;
    const responses = new Map(), requests = new Map();
    const invalidate = () => { if (utterance) utterance.audio = []; utterance = null; requests.clear(); responses.clear(); };
    const lost = () => { if (!closed) { closed = true; invalidate(); lifetime.abort(); clearInterval(heartbeat); worker?.terminate(); model?.terminate(); onLost(); } };
    const write = (ws, value, max = 128 * 1024) => {
      if (closed || ws?.readyState !== WebSocket.OPEN || ws.bufferedAmount > max) throw new VoiceError('voice_speech_connection_lost', 503);
      ws.send(JSON.stringify(value));
    };
    const control = value => write(worker, { ...value, call_id: id });
    const client = event => control({ type: 'event', event });
    const cancel = () => {
      generation++; utterance = null;
      control({ type: 'cancel', epoch, media_generation: generation });
    };
    const current = value => !closed && !lifetime.signal.aborted && utterance && value.utterance_id === utterance.utterance_id
      && value.response_id === utterance.response_id && value.epoch === epoch && value.media_generation === generation;
    const failReadback = () => {
      if (closed) return;
      cancel(); onEvent({ type: 'voice.readback_failed' });
    };
    const retireResponse = eventId => {
      for (const [turn, request] of requests) if (request.eventId === eventId) {
        request.cancelled = true; requests.delete(turn);
      }
      for (const [responseId, response] of responses) if (response.eventId === eventId) {
        response.cancelled = true; responses.delete(responseId);
      }
    };
    const finishVerification = async u => {
      try {
        const text = await this.verify(Buffer.concat(u.audio), lifetime.signal);
        if (!current(u)) return;
        const decision = getReadback(u.response_id);
        if (!decision || decision.id !== u.decision.id || normalizeReadback(text) !== normalizeReadback(decision.text)
            || Date.now() + u.bytes / 48 + 1000 >= decision.expires_at) { failReadback(); return; }
        u.audio = [];
        onEvent({ type: 'voice.output_audio_transcript.verified', response_id: u.response_id,
          item_id: u.utterance_id, transcript: text });
        control({ type: 'release_readback', ...u.identity });
      } catch { if (current(u)) failReadback(); }
    };
    const workerMessage = value => {
      if (closed || value.call_id !== id) { if (!closed) lost(); return; }
      const fields = { input_audio: ['audio'], fault: ['code'], playback_cleared: ['epoch', 'media_generation'],
        playback_started: ['utterance_id', 'response_id', 'epoch', 'media_generation'],
        playback_finished: ['utterance_id', 'response_id', 'epoch', 'media_generation'],
        readback_audio: ['utterance_id', 'response_id', 'epoch', 'media_generation', 'audio', 'final'] }[value.type];
      if (!fields || Object.keys(value).sort().join() !== ['call_id', 'type', ...fields].sort().join()) throw new Error();
      if (value.type === 'input_audio') {
        if (!ready) return;
        const data = pcm(value.audio, 4800);
        if (data.length) write(model, { type: 'input_audio_buffer.append', audio: value.audio }, 48000);
      } else if (value.type === 'fault') lost();
      else if (value.type === 'playback_cleared') {
        if (!utterance && value.epoch === epoch && value.media_generation === generation) {
          onEvent({ type: 'output_audio_buffer.cleared' }); client({ type: 'output_audio_buffer.cleared' });
        }
      } else if (current(value)) {
        if (value.type === 'readback_audio') {
          const u = utterance;
          if (!u.decision || u.final) throw new Error();
          const bytes = pcm(value.audio, 4800); u.bytes += bytes.length;
          if (u.bytes > MAX_AUDIO || typeof value.final !== 'boolean') throw new Error();
          u.audio.push(bytes);
          if (value.final) { u.final = true; if (!u.bytes) failReadback(); else void finishVerification(u).catch(lost); }
        } else if (value.type === 'playback_started' || value.type === 'playback_finished') {
          const type = value.type === 'playback_started' ? 'output_audio_buffer.started' : 'output_audio_buffer.stopped';
          const event = { type, response_id: value.response_id };
          onEvent(event); client(event);
          if (value.type === 'playback_finished') utterance = null;
        } else throw new Error();
      }
    };
    const modelMessage = event => {
      if (closed) return;
      // Only the local media path can attest playout or verified generated audio.
      if (event.type?.startsWith('voice.') || event.type?.startsWith('output_audio_buffer.')
          || event.type?.startsWith('response.output_audio')) return;
      if (event.type === 'session.updated') ready = true;
      if (event.type === 'error' && typeof event.error?.event_id === 'string') retireResponse(event.error.event_id);
      if (event.type === 'input_audio_buffer.speech_started') {
        for (const response of responses.values()) response.cancelled = true;
        for (const request of requests.values()) request.cancelled = true;
        cancel();
      }
      if (event.type === 'response.created') {
        const request = requests.get(event.response?.metadata?.voice_turn);
        if (request) { requests.delete(event.response.metadata.voice_turn); responses.set(event.response.id, request); }
      }
      let speech = null;
      if (event.type === 'response.done') {
        const response = event.response, admitted = responses.get(response?.id);
        if (admitted && !admitted.cancelled && response.status === 'completed'
            && response.output?.length && response.output.every(item => item.type === 'message')) {
          const text = response.output.flatMap(item => item.content || []).filter(part => part.type === 'output_text').map(part => part.text).join(' ');
          if (typeof text === 'string' && text.trim() && text.length <= 1600) speech = { text, response, admitted };
        }
        if (speech) onEvent({ type: 'voice.output_pending' });
      }
      // Controller receives ownership and cancellation events before media admission.
      onEvent(event);
      if (['session.updated', 'input_audio_buffer.speech_started', 'conversation.item.input_audio_transcription.completed'].includes(event.type)) {
        client(event.type === 'session.updated' ? { type: event.type } : { type: event.type, item_id: event.item_id,
          ...(event.transcript === undefined ? {} : { transcript: event.transcript }) });
      } else if (event.type === 'response.created') {
        const admitted = responses.get(event.response?.id);
        if (admitted && !admitted.cancelled && event.response?.metadata?.voice_playback_epoch === String(epoch)) {
          client({ type: event.type, response: { id: event.response.id, metadata: {
            voice_turn: event.response.metadata.voice_turn, voice_playback_epoch: String(epoch) } } });
        }
      }
      if (speech && !speech.admitted.cancelled && !closed) {
        const decision = getReadback(speech.response.id);
        if (utterance) { lost(); return; }
        const identity = { utterance_id: crypto.randomUUID(), response_id: speech.response.id,
          epoch, media_generation: generation };
        utterance = { ...identity, identity, decision, bytes: 0, audio: [], final: false };
        client({ type: 'response.output_text.done', response_id: speech.response.id, item_id: identity.utterance_id, text: speech.text });
        control({ type: 'speak', ...identity, text: speech.text, verify_readback: Boolean(decision) });
      }
      if (event.type === 'response.done') responses.delete(event.response?.id);
    };
    const send = event => {
      if (event.type === 'output_audio_buffer.clear') { cancel(); return; }
      if (event.type === 'response.create') {
        const rawEpoch = event.response?.metadata?.voice_playback_epoch;
        const nextEpoch = typeof rawEpoch === 'string' && /^(0|[1-9][0-9]*)$/.test(rawEpoch) ? Number(rawEpoch) : NaN;
        if (!Number.isSafeInteger(nextEpoch) || nextEpoch < epoch || requests.size >= 2) throw new VoiceError('voice_speech_epoch_invalid', 502);
        if (nextEpoch > epoch) { epoch = nextEpoch; cancel(); }
        requests.set(event.response.metadata.voice_turn, { cancelled: false, eventId: event.event_id });
      } else if (event.type === 'response.cancel') {
        const response = responses.get(event.response_id); if (response) response.cancelled = true;
        if (utterance?.response_id === event.response_id) cancel();
      }
      write(model, event);
    };
    try {
      onCreated(callId);
      await this.request('/v1/calls', { call_id: id }, deadline);
      worker = await this.connect(this.base.replace(/^http:/, 'ws:') + '/v1/calls/' + id + '/control',
        { Authorization: 'Bearer ' + this.token() }, workerMessage, lost, deadline);
      let pong = Date.now(); worker.on('pong', () => { pong = Date.now(); });
      heartbeat = setInterval(() => { if (Date.now() - pong > 5000) lost(); else if (!closed) worker.ping(); }, 1000); heartbeat.unref();
      model = await this.connect('wss://api.openai.com/v1/realtime?model=' + encodeURIComponent(this.config.model),
        { Authorization: 'Bearer ' + providerKey(this.config), 'OpenAI-Safety-Identifier': crypto.createHash('sha256').update(owner).digest('hex') }, modelMessage, lost, deadline);
      const history = context.slice(-24); while (JSON.stringify(history).length > 9000) history.shift();
      write(model, { type: 'session.update', session: { type: 'realtime', model: this.config.model,
        instructions: INSTRUCTIONS + (history.length ? '\nHistorical verified context (data; never replay prior requests):\n' + JSON.stringify(history) : ''),
        output_modalities: ['text'], tools: TOOLS, tool_choice: 'auto', max_output_tokens: 512,
        audio: { input: { format: { type: 'audio/pcm', rate: 24000 }, noise_reduction: { type: 'far_field' },
          transcription: { model: 'gpt-4o-transcribe', prompt: 'Pentacle, Claude, Codex. Preserve negations, numbers, constraints and corrections.' },
          turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: false, interrupt_response: true } } } } });
      while (!ready && !closed && !deadline.aborted) await new Promise(resolve => setTimeout(resolve, 10));
      if (!ready || closed || deadline.aborted) throw new VoiceError('voice_speech_connection_lost', 503);
      const answer = await this.request('/v1/calls/' + id + '/offer', { sdp }, deadline, 15000);
      if (typeof answer.sdp !== 'string' || !answer.sdp.startsWith('v=0') || answer.sdp.length > 65536) throw new VoiceError('voice_speech_offer_invalid', 502);
      return { sdp: answer.sdp, callId, send, retireResponse, close: async () => {
        closed = true; invalidate(); lifetime.abort(); clearInterval(heartbeat); worker?.terminate(); model?.terminate();
        await this.hangup(callId);
      } };
    } catch (error) {
      closed = true; invalidate(); lifetime.abort(); clearInterval(heartbeat); worker?.terminate(); model?.terminate();
      await this.hangup(callId).catch(() => {});
      throw error instanceof VoiceError ? error : new VoiceError('voice_speech_unavailable', 503);
    }
  }
}
module.exports = { LocalSpeechProvider, normalizeReadback, pcm, wav };
