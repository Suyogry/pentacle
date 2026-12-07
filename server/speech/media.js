'use strict';
// Client for the private loopback media worker (WebRTC + endpointing +
// playback). The worker never sees credentials, transcripts or tools.
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { VoiceError, privateFile, loopbackURL } = require('../voice_config');
const { boundedBytes, BYTES_PER_SECOND } = require('./contract');

const CALL = /^local_([0-9a-f-]{36})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FRAME = 960;
const CHUNK = 9600;
const OUTSTANDING = 2 * BYTES_PER_SECOND; // shared 2 s playback ceiling
const MESSAGES = {
  speech_started: ['utterance_id'],
  utterance_audio: ['utterance_id', 'audio'],
  speech_stopped: ['utterance_id', 'reason'],
  playback_started: ['segment_id', 'generation'],
  playback_finished: ['segment_id', 'generation', 'frames'],
  playback_progress: ['generation', 'queued', 'received'],
  playback_cleared: ['generation'],
};

function decodePcm(value, maximum) {
  if (typeof value !== 'string' || value.length > Math.ceil(maximum / 3) * 4
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new VoiceError('voice_media_audio_invalid', 502);
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length % FRAME || bytes.length > maximum) throw new VoiceError('voice_media_audio_invalid', 502);
  return bytes;
}

class MediaWorker {
  constructor(config, { fetchImpl = fetch, WebSocketImpl = WebSocket, autoProbe = true } = {}) {
    this.config = config; this.fetch = fetchImpl; this.WebSocket = WebSocketImpl;
    this.base = loopbackURL(config.mediaURL);
    this.health = { ready: false, reason: 'voice_media_unavailable' };
    this.probing = false; this.disposed = false;
    if (autoProbe) { void this.probe(); this.timer = setInterval(() => { void this.probe(); }, 5000); this.timer.unref?.(); }
  }
  token() {
    let value;
    try { value = privateFile(this.config.mediaTokenFile); } catch { throw new VoiceError('voice_media_token_required', 503); }
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(value)) throw new VoiceError('voice_media_token_invalid', 503);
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
        throw new VoiceError('voice_media_unavailable', 503);
      }
      return JSON.parse((await boundedBytes(response.body, 128 * 1024)).toString('utf8'));
    } catch (error) {
      throw error instanceof VoiceError && error.code.startsWith('voice_media') ? error : new VoiceError('voice_media_unavailable', 503);
    }
  }
  async probe() {
    if (this.probing || this.disposed) return;
    this.probing = true;
    try {
      const result = await this.request('/v1/health');
      if (result.protocol !== 2 || result.role !== 'media' || result.ready !== true) throw new Error();
      this.health = { ready: true, reason: null };
    } catch (error) { this.health = { ready: false, reason: error.code || 'voice_media_unavailable' }; }
    finally { this.probing = false; }
  }
  readiness() { return { ...this.health }; }
  dispose() { this.disposed = true; clearInterval(this.timer); }
  async hangup(callId) {
    const match = CALL.exec(callId || '');
    if (!match) throw new VoiceError('voice_call_id_invalid', 502);
    await this.request('/v1/calls/' + match[1] + '/close', {});
  }
  // Reserves a call, attaches the control socket, then answers the client's
  // SDP offer. `onEvent` receives validated worker events only.
  async open({ sdp, signal, onCreated, onEvent, onLost }) {
    const id = crypto.randomUUID(), callId = 'local_' + id;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
    // Flow control for the current generation: bytes sent by Node and bytes
    // the worker has played (received minus still queued), both cumulative.
    let ws, heartbeat, closed = false, generation = 0, sent = 0, played = 0, waiters = [];
    const release = () => { const list = waiters; waiters = []; for (const wake of list) wake(); };
    const lost = () => {
      if (closed) return;
      closed = true; clearInterval(heartbeat); ws?.terminate(); release(); onLost();
    };
    const write = value => {
      if (closed || ws?.readyState !== this.WebSocket.OPEN || ws.bufferedAmount > 256 * 1024) throw new VoiceError('voice_media_connection_lost', 503);
      ws.send(JSON.stringify({ ...value, call_id: id }));
    };
    const message = value => {
      const fields = MESSAGES[value?.type];
      if (closed) return;
      if (!fields || value.call_id !== id || Object.keys(value).sort().join() !== ['call_id', 'type', ...fields].sort().join()) { lost(); return; }
      if ('utterance_id' in value && !UUID.test(value.utterance_id)) { lost(); return; }
      if ('segment_id' in value && !UUID.test(value.segment_id)) { lost(); return; }
      if ('generation' in value && (!Number.isSafeInteger(value.generation) || value.generation < 0)) { lost(); return; }
      const event = { ...value }; delete event.call_id;
      if (value.type === 'utterance_audio') {
        try { event.audio = decodePcm(value.audio, CHUNK); } catch { lost(); return; }
      } else if (value.type === 'speech_stopped' && !['silence', 'max_duration'].includes(value.reason)) { lost(); return; }
      else if (value.type === 'playback_progress') {
        if (!Number.isSafeInteger(value.queued) || value.queued < 0 || !Number.isSafeInteger(value.received) || value.received < 0) { lost(); return; }
        if (value.generation === generation) { played = Math.max(played, value.received - value.queued * FRAME); release(); }
      } else if (value.type === 'playback_finished' && (!Number.isSafeInteger(value.frames) || value.frames < 0)) { lost(); return; }
      else if (value.type === 'playback_cleared') release();
      try { onEvent(event); } catch { lost(); }
    };
    try {
      onCreated(callId);
      await this.request('/v1/calls', { call_id: id }, deadline);
      ws = new this.WebSocket(this.base.replace(/^http:/, 'ws:') + '/v1/calls/' + id + '/control',
        { headers: { Authorization: 'Bearer ' + this.token() }, maxPayload: 256 * 1024, handshakeTimeout: 8000 });
      ws.on('message', bytes => { try { message(JSON.parse(bytes.toString())); } catch { lost(); } });
      await new Promise((resolve, reject) => {
        const abort = () => { ws.terminate(); reject(new VoiceError('voice_start_cancelled', 409)); };
        const failed = () => { deadline.removeEventListener('abort', abort); reject(new VoiceError('voice_media_connection_lost', 503)); };
        deadline.addEventListener('abort', abort, { once: true });
        ws.once('error', failed); ws.once('close', failed);
        ws.once('open', () => { deadline.removeEventListener('abort', abort); ws.off('error', failed); ws.off('close', failed); resolve(); });
        if (deadline.aborted) abort();
      });
      ws.on('error', lost); ws.on('close', lost);
      let pong = Date.now(); ws.on('pong', () => { pong = Date.now(); });
      heartbeat = setInterval(() => { if (Date.now() - pong > 5000) lost(); else if (!closed) ws.ping(); }, 1000); heartbeat.unref?.();
      const answer = await this.request('/v1/calls/' + id + '/offer', { sdp }, deadline, 15000);
      if (typeof answer.sdp !== 'string' || !answer.sdp.startsWith('v=0') || answer.sdp.length > 65536) throw new VoiceError('voice_media_offer_invalid', 502);
      const link = {
        sdp: answer.sdp, callId,
        closed: () => closed,
        // Passive client display events only; the worker allowlists types.
        event: event => write({ type: 'event', event }),
        clear: next => { generation = next; sent = 0; played = 0; release(); write({ type: 'clear', generation: next }); },
        // Waits while 2 s of audio is outstanding. `current()` is rechecked
        // after every wait; returns false when the segment was fenced.
        async play(segmentId, generation, pcm, final, current) {
          for (let at = 0; at < pcm.length || (final && at === 0); at += CHUNK) {
            const piece = pcm.subarray(at, at + CHUNK);
            while (!closed && sent - played + piece.length > OUTSTANDING) await new Promise(wake => waiters.push(wake));
            if (closed || !current()) return false;
            const last = final && at + CHUNK >= pcm.length;
            write({ type: 'play', segment_id: segmentId, generation, audio: piece.toString('base64'), final: last });
            sent += piece.length;
            if (!pcm.length) break;
          }
          return true;
        },
        close: async () => {
          closed = true; clearInterval(heartbeat); ws?.terminate(); release();
          await this.hangup(callId);
        },
      };
      return link;
    } catch (error) {
      closed = true; clearInterval(heartbeat); ws?.terminate(); release();
      await this.hangup(callId).catch(() => {});
      throw error instanceof VoiceError ? error : new VoiceError('voice_media_unavailable', 503);
    }
  }
}

module.exports = { MediaWorker, decodePcm, FRAME, CHUNK, OUTSTANDING };
