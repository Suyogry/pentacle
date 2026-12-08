(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.PentacleVoice = api; api.mount(root.document); }
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const PREFIX = '/api/voice/v1';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const STORAGE_KEY = 'pentacle.voice.conversation.v1';
  const REASONS = {
    disabled: 'Voice is disabled on this server. Enable the optional voice companion in its private configuration.',
    voice_disabled: 'Voice is disabled on this server. Enable the optional voice companion in its private configuration.',
    api_key_missing: 'Add an OpenAI project API key to the home server’s private voice configuration.',
    provider_not_configured: 'Add an OpenAI project API key to the home server’s private voice configuration.',
    backend_disconnected: 'Pentacle’s server connection is offline. Restore the daemon connection, then check again.',
    assistant_unavailable: 'The persistent assistant is unavailable. Start or reconnect it on the home server.',
    authentication_required: 'Your sign-in has expired. Sign in to this Pentacle web host again.',
    unauthorized: 'Your sign-in has expired. Sign in to this Pentacle web host again.',
    origin_refused: 'Open Voice using the server’s configured address. Its private origin and Host must match.',
    voice_origin_refused: 'Open Voice using the server’s configured address. Its private origin and Host must match.',
    session_limit: 'Another voice session is active. End it before starting a new one.',
    provider_unavailable: 'The speech provider is unavailable. Check the project’s model access, credits, and connection.',
    voice_cloud_quota_exhausted: 'The cloud speech quota is exhausted. Add credits or change the voice configuration, then restart the home server.',
    voice_media_unavailable: 'The voice media service is not running. Start Pentacle’s media worker on the home server.',
    voice_media_token_required: 'Configure the same private media-worker credential on Pentacle’s server and its media worker.',
    voice_reasoning_model_required: 'Choose the conversation model in the home server’s private voice configuration.',
    voice_reasoning_quota: 'Your Claude or Codex usage limit was reached. Voice will be available again when it resets.',
    voice_reasoning_cli_unavailable: 'The conversation CLI is missing or unsafe. Check the Claude or Codex path in the home server’s private voice configuration.',
    voice_reasoning_cli_changed: 'The Claude or Codex CLI was updated. Run the reasoning check on the home server, then restart it.',
    voice_reasoning_cli_unverified: 'The Claude or Codex CLI has not passed the reasoning check. Run it on the home server, then restart it.',
    voice_reasoning_provider_invalid: 'Choose openai, claude or codex as the conversation provider in the home server’s private voice configuration.',
    voice_reasoning_cli_required: 'Set the absolute path of the Claude or Codex CLI in the home server’s private voice configuration.',
    voice_reasoning_cli_unexpected: 'Remove the CLI path, or choose claude or codex as the conversation provider.',
    voice_reasoning_effort_invalid: 'Set the conversation effort to low, medium or high, or remove it.',
    voice_cloud_stt_model_required: 'Choose the speech-to-text model in the home server’s private voice configuration.',
    voice_cloud_tts_required: 'Choose the text-to-speech model and voice in the home server’s private voice configuration.',
    unsupported: 'This browser cannot use live voice. Open this page in an updated browser over HTTPS or localhost.',
    microphone_denied: 'Microphone access was denied. Allow it in your browser’s site settings, then select Start conversation.',
    microphone_missing: 'No microphone is available. Connect one, then select Start conversation.',
    connection_timeout: 'The voice connection timed out. The microphone is off. Check your connection before starting again.',
    network_error: 'The connection could not be confirmed. The microphone is off. Check the home server before starting again.',
    playback_blocked: 'Your browser blocked audio playback. Select Enable speaker to hear Pentacle.',
  };
  class VoiceError extends Error {
    constructor(code) { super(REASONS[code] || 'Voice could not continue. The microphone is off. Check your connection and server setup.'); this.code = code; }
  }
  function boundedText(value, max = 1200) { return typeof value === 'string' ? value.slice(0, max) : ''; }
  function createController(options = {}) {
    const env = options.env || globalThis;
    const requestFetch = options.fetch || env.fetch.bind(env);
    const timer = options.setTimeout || env.setTimeout.bind(env);
    const clearTimer = options.clearTimeout || env.clearTimeout.bind(env);
    const storage = options.storage === undefined ? (() => { try { return env.sessionStorage; } catch { return null; } })() : options.storage;
    const uuid = options.uuid || (() => env.crypto.randomUUID());
    const audio = options.audio || { play: async () => {}, pause() {}, srcObject: null };
    const onState = options.onState || (() => {});
    const onTranscript = options.onTranscript || (() => {});
    const onUpdates = options.onUpdates || (() => {});
    let phase = 'checking', epoch = 0, destroyed = false, active = null, checkAbort = null;
    let backendConnected = false, ready = false, reason = '', error = '', notice = '';
    let conversationId = null;
    try { const saved = storage?.getItem(STORAGE_KEY); if (UUID.test(saved || '')) conversationId = saved; } catch {}
    const state = () => ({ phase, ready, reason, error, notice, backendConnected, microphone: active?.stream ? (active.muted ? 'muted' : 'on') : 'off', sessionId: active?.sessionId || null, conversationId, playbackBlocked: active?.playbackBlocked === true, screen: active?.stream ? (active.screen || 'pending') : 'off' });
    const emit = () => { if (!destroyed) onState(state()); };
    const isCurrent = run => !destroyed && active === run && run.epoch === epoch;
    const schedule = (run, fn, ms) => { const handle = timer(() => { run.timers.delete(handle); if (isCurrent(run)) fn(); }, ms); run.timers.add(handle); return handle; };
    function release(run) {
      if (!run) return;
      for (const handle of run.timers) clearTimer(handle);
      run.timers.clear();
      run.abort.abort();
      if (run.pendingStop) { run.pendingStop.resolve(); run.pendingStop = null; }
      for (const track of run.stream?.getTracks() || []) { try { track.enabled = false; track.stop(); } catch {} }
      run.stream = null;
      // The screen may sleep again once the conversation is over.
      const lock = run.wakeLock; run.wakeLock = null;
      if (lock) { try { void Promise.resolve(lock.release()).catch(() => {}); } catch {} }
      try { run.channel?.close(); } catch {}
      try { run.pc?.close(); } catch {}
      if (audio.srcObject) { try { audio.pause(); } catch {} audio.srcObject = null; }
      audio.muted = false;
    }
    async function request(path, { body, signal, timeout = 10000, keepalive = false } = {}) {
      const abort = new AbortController();
      let expired = false;
      const relay = () => abort.abort();
      signal?.addEventListener('abort', relay, { once: true });
      if (signal?.aborted) abort.abort();
      const limit = timer(() => { expired = true; abort.abort(); }, timeout);
      try {
        const response = await requestFetch(PREFIX + path, {
          method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', mode: 'same-origin',
          redirect: 'error', cache: 'no-store', signal: abort.signal, keepalive,
          ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        });
        if (abort.signal.aborted) throw new VoiceError(expired ? 'connection_timeout' : 'network_error');
        const value = await response.json().catch(() => null);
        if (!response.ok) throw new VoiceError(response.status === 401 ? 'authentication_required' : value?.error_code || value?.reason || value?.error || 'network_error');
        if (!value || typeof value !== 'object') throw new VoiceError('network_error');
        return value;
      } catch (caught) {
        if (caught instanceof VoiceError) throw caught;
        throw new VoiceError(expired ? 'connection_timeout' : 'network_error');
      } finally { clearTimer(limit); signal?.removeEventListener('abort', relay); }
    }
    async function closeRemote(sessionId, keepalive = false) {
      if (!UUID.test(sessionId || '')) return false;
      try { await request('/sessions/' + sessionId + '/close', { body: { request_id: uuid() }, timeout: 5000, keepalive }); return true; } catch { return false; }
    }
    async function fail(run, caught) {
      if (!isCurrent(run)) return;
      active = null; epoch++; release(run);
      phase = 'error'; reason = caught.code || 'network_error'; error = caught instanceof VoiceError ? caught.message : REASONS.network_error;
      emit();
      await closeRemote(run.sessionId);
    }
    async function check() {
      if (destroyed || active) return state();
      const currentEpoch = ++epoch;
      checkAbort?.abort(); checkAbort = new AbortController();
      phase = 'checking'; error = ''; notice = ''; emit();
      try {
        const value = await request('/status', { signal: checkAbort.signal });
        if (destroyed || epoch !== currentEpoch || active) return state();
        backendConnected = value.backend_connected === true;
        ready = value.protocol === 1 && value.enabled === true && value.ready === true;
        reason = ready ? '' : boundedText(value.reason, 100) || 'disabled';
        phase = ready ? 'ready' : 'setup'; error = ready ? '' : REASONS[reason] || 'Voice is not ready. Check the home server’s voice configuration and assistant connection.';
        // Information, not an extra approval: disclosed before output starts.
        // Speech runs where status says it does; the conversation text always
        // goes to the configured assistant model.
        if (ready && value.speaking?.ai_generated === true) {
          const local = value.listening?.route === 'local' && value.speaking?.route === 'local';
          notice = local ? 'Replies use an AI-generated voice. Your speech is recognized and spoken by your own speech service; the conversation text is processed by the configured assistant model.'
            : 'Replies use an AI-generated voice. Your speech and replies are processed by the configured cloud provider.';
        }
      } catch (caught) {
        if (destroyed || epoch !== currentEpoch || active) return state();
        phase = 'error'; ready = false; reason = caught.code; error = caught.message;
      }
      emit(); return state();
    }
    async function waitForIce(run) {
      if (run.pc.iceGatheringState === 'complete') return;
      await new Promise((resolve, reject) => {
        const done = () => { if (run.pc.iceGatheringState === 'complete') finish(); };
        const abort = () => finish(new VoiceError('network_error'));
        const handle = timer(() => finish(new VoiceError('connection_timeout')), 10000);
        const finish = caught => {
          clearTimer(handle); run.pc.removeEventListener('icegatheringstatechange', done); run.abort.signal.removeEventListener('abort', abort);
          caught ? reject(caught) : resolve();
        };
        run.pc.addEventListener('icegatheringstatechange', done);
        run.abort.signal.addEventListener('abort', abort, { once: true });
        if (run.abort.signal.aborted) abort(); else done();
      });
    }
    function resumeFencedPlayback(run) {
      const fence = run.stopFence;
      if (!isCurrent(run) || !fence || fence.failed || fence.acknowledgedEpoch === null
          || fence.observedEpoch === null || fence.observedEpoch < fence.acknowledgedEpoch) return;
      // A HTTP acknowledgement alone cannot flush audio already buffered by
      // WebRTC. Resume only for a response in the server's acknowledged epoch,
      // observed after this latest local Stop. Provider events can arrive before
      // the HTTP reply, but neither half can release the fence on its own.
      run.stopFence = null;
      run.playbackBlocked = run.autoplayBlocked;
      audio.muted = run.autoplayBlocked;
      notice = run.autoplayBlocked ? REASONS.playback_blocked : '';
      emit();
    }
    function providerEvent(run, raw) {
      if (!isCurrent(run) || typeof raw !== 'string' || raw.length > 65536) return;
      let event; try { event = JSON.parse(raw); } catch { return; }
      if (event.type === 'session.created' || event.type === 'session.updated') {
        run.providerReady = true; phase = 'listening'; emit();
      } else if (event.type === 'response.created') {
        const value = event.response?.metadata?.voice_playback_epoch;
        const playbackEpoch = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : NaN;
        if (run.stopFence && Number.isSafeInteger(playbackEpoch)) {
          run.stopFence.observedEpoch = Math.max(run.stopFence.observedEpoch ?? -1, playbackEpoch);
          resumeFencedPlayback(run);
        }
      } else if (event.type === 'conversation.item.input_audio_transcription.completed') {
        onTranscript({ speaker: 'you', id: boundedText(event.item_id, 160), text: boundedText(event.transcript, 8000), final: true });
      } else if (event.type === 'response.output_audio_transcript.delta') {
        onTranscript({ speaker: 'pentacle', id: boundedText(event.item_id || event.response_id, 160), text: boundedText(event.delta, 2000), final: false });
      } else if (event.type === 'response.output_audio_transcript.done' || event.type === 'response.output_text.done') {
        onTranscript({ speaker: 'pentacle', id: boundedText(event.item_id || event.response_id, 160), text: boundedText(event.transcript ?? event.text, 8000), final: true });
      } else if (event.type === 'output_audio_buffer.started') { phase = run.stopFence ? 'listening' : 'speaking'; emit(); }
      else if (event.type === 'output_audio_buffer.stopped' || event.type === 'input_audio_buffer.speech_started') { phase = 'listening'; emit(); }
      else if (event.type === 'error') {
        // Server status is authoritative for recoverable model errors. Never echo
        // raw provider payloads, tool arguments, or secrets into the page.
        notice = 'Speech encountered a problem. Check the connection status below.'; emit();
      }
    }
    async function poll(run) {
      if (!isCurrent(run) || !run.sessionId) return;
      try {
        const result = await request('/sessions/' + run.sessionId, { signal: run.abort.signal, timeout: 8000 });
        if (!isCurrent(run)) return;
        backendConnected = result.backend_connected === true;
        const updates = Array.isArray(result.updates) ? result.updates.slice(-40).map(item => ({ id: boundedText(item.id, 160), kind: boundedText(item.kind, 80), text: boundedText(item.text, 2000), state: boundedText(item.state, 80) })) : [];
        onUpdates(updates);
        if (result.state === 'closed') { active = null; epoch++; release(run); phase = 'closed'; notice = 'Voice ended. Work already accepted by Pentacle continues on the server.'; emit(); return; }
        if (result.state === 'error' || result.state === 'interrupted') throw new VoiceError('network_error');
        emit(); schedule(run, () => { void poll(run); }, 2000);
      } catch (caught) { if (isCurrent(run)) await fail(run, caught); }
    }
    // Keeps the screen awake while a conversation runs: a hidden page ends the
    // conversation (mobile browsers stop its microphone), so a sleeping screen
    // would end it. Best effort: an unsupported or refused lock never blocks voice.
    async function holdScreen(run) {
      const api = env.navigator?.wakeLock;
      if (!api?.request) { run.screen = 'unsupported'; emit(); return; }
      let lock;
      try { lock = await api.request('screen'); }
      catch { if (isCurrent(run)) { run.screen = 'unsupported'; emit(); } return; }
      if (!isCurrent(run) || !run.stream) { try { void Promise.resolve(lock.release()).catch(() => {}); } catch {} return; }
      run.wakeLock = lock; run.screen = 'awake';
      lock.addEventListener?.('release', () => {
        if (run.wakeLock !== lock) return;
        run.wakeLock = null;
        if (isCurrent(run)) { run.screen = 'released'; emit(); }
      });
      emit();
    }
    async function start() {
      if (destroyed || active || phase === 'checking' || !ready) return state();
      if (!env.isSecureContext || !env.navigator?.mediaDevices?.getUserMedia || !env.RTCPeerConnection || !env.crypto?.randomUUID) {
        phase = 'error'; reason = 'unsupported'; error = REASONS.unsupported; emit(); return state();
      }
      checkAbort?.abort();
      const run = { epoch: ++epoch, abort: new AbortController(), timers: new Set(), muted: false, sessionId: null, pc: null, stream: null, channel: null, providerReady: false, playbackBlocked: false, autoplayBlocked: false, stopFence: null };
      active = run; phase = 'starting'; reason = ''; error = ''; notice = ''; emit();
      // A user may leave a permission prompt unanswered. End still invalidates
      // this run, and any late media result is stopped before it can be attached.
      schedule(run, () => { void fail(run, new VoiceError('connection_timeout')); }, 45000);
      try {
        let stream;
        try { stream = await env.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }); }
        catch (caught) { throw new VoiceError(caught.name === 'NotAllowedError' || caught.name === 'SecurityError' ? 'microphone_denied' : caught.name === 'NotFoundError' ? 'microphone_missing' : 'network_error'); }
        if (!isCurrent(run)) { for (const track of stream.getTracks()) track.stop(); return state(); }
        run.stream = stream; run.pc = new env.RTCPeerConnection();
        void holdScreen(run).catch(() => {});
        for (const track of stream.getAudioTracks()) {
          run.pc.addTrack(track, stream);
          track.addEventListener?.('ended', () => { if (isCurrent(run)) void fail(run, new VoiceError('microphone_missing')); });
        }
        run.pc.addEventListener('track', event => {
          if (!isCurrent(run) || event.track?.kind !== 'audio') return;
          audio.srcObject = event.streams?.[0] || new env.MediaStream([event.track]);
          void Promise.resolve(audio.play()).catch(() => { if (isCurrent(run)) { run.autoplayBlocked = true; run.playbackBlocked = true; notice = REASONS.playback_blocked; emit(); } });
        });
        run.pc.addEventListener('connectionstatechange', () => {
          if (!isCurrent(run)) return;
          const connection = run.pc.connectionState;
          if (connection === 'failed' || connection === 'closed') void fail(run, new VoiceError('network_error'));
          else if (connection === 'disconnected') { phase = 'interrupted'; emit(); schedule(run, () => { if (run.pc.connectionState !== 'connected') void fail(run, new VoiceError('connection_timeout')); }, 5000); }
          else if (connection === 'connected' && run.providerReady) { phase = 'listening'; emit(); }
        });
        run.channel = run.pc.createDataChannel('oai-events');
        run.channel.addEventListener('message', event => providerEvent(run, event.data));
        run.channel.addEventListener('close', () => { if (isCurrent(run)) void fail(run, new VoiceError('network_error')); });
        run.channel.addEventListener('error', () => { if (isCurrent(run)) void fail(run, new VoiceError('network_error')); });
        await run.pc.setLocalDescription(await run.pc.createOffer());
        if (!isCurrent(run)) return state();
        await waitForIce(run);
        if (!isCurrent(run)) return state();
        const created = await request('/sessions', { signal: run.abort.signal, timeout: 20000, body: { request_id: uuid(), sdp: run.pc.localDescription.sdp, ...(conversationId ? { conversation_id: conversationId } : {}) } });
        // Retain any usable cleanup identity even if another response field is
        // malformed; failing validation must not strand a session we can close.
        if (UUID.test(created.session_id || '')) run.sessionId = created.session_id;
        if (!run.sessionId || !UUID.test(created.conversation_id || '') || typeof created.sdp !== 'string' || !created.sdp.startsWith('v=0') || created.sdp.length > 65536 || created.protocol !== 1) throw new VoiceError('network_error');
        if (!isCurrent(run)) { await closeRemote(run.sessionId); return state(); }
        conversationId = created.conversation_id;
        try { storage?.setItem(STORAGE_KEY, conversationId); } catch {}
        await run.pc.setRemoteDescription({ type: 'answer', sdp: created.sdp });
        if (!isCurrent(run)) return state();
        for (const handle of run.timers) clearTimer(handle); run.timers.clear();
        schedule(run, () => { if (!run.providerReady || run.pc.connectionState !== 'connected') void fail(run, new VoiceError('connection_timeout')); }, 15000);
        emit(); void poll(run);
      } catch (caught) { if (isCurrent(run)) await fail(run, caught); }
      return state();
    }
    async function end({ keepalive = false } = {}) {
      const run = active; ++epoch; active = null; checkAbort?.abort(); release(run);
      phase = run ? 'ending' : 'closed'; error = ''; reason = ''; emit();
      const endEpoch = epoch;
      const confirmed = run?.sessionId ? await closeRemote(run.sessionId, keepalive) : true;
      if (!destroyed && epoch === endEpoch) {
        phase = 'closed'; notice = confirmed ? 'Voice ended. Work already accepted by Pentacle continues on the server.' : 'The microphone is off. Server close was not confirmed; check the home server before starting again.'; emit();
      }
      return state();
    }
    function setMuted(muted) {
      if (!active?.stream) return state();
      active.muted = Boolean(muted);
      for (const track of active.stream.getAudioTracks()) track.enabled = !active.muted;
      emit(); return state();
    }
    function pumpStop(run) {
      if (run.stopInFlight || !run.pendingStop) return;
      const control = run.pendingStop; run.pendingStop = null;
      if (!isCurrent(run)) { control.resolve(); return; }
      run.stopInFlight = control;
      void (async () => {
        const fence = control.fence;
        try {
          const result = await request('/sessions/' + run.sessionId + '/stop-speaking', { body: { request_id: uuid() }, signal: run.abort.signal, timeout: 5000 });
          if (!isCurrent(run) || run.stopFence !== fence) return;
          if (!Number.isSafeInteger(result.playback_epoch) || result.playback_epoch < 1) throw new VoiceError('network_error');
          fence.acknowledgedEpoch = result.playback_epoch;
          resumeFencedPlayback(run);
        } catch {
          if (isCurrent(run) && run.stopFence === fence) { fence.failed = true; run.playbackBlocked = true; notice = 'Playback is muted locally. The server could not confirm stopping speech. Select Enable speaker when ready.'; emit(); }
        } finally {
          run.stopInFlight = null; control.resolve(); pumpStop(run);
        }
      })();
    }
    function stopSpeaking() {
      const run = active;
      if (!run?.sessionId || !isCurrent(run)) return Promise.resolve();
      const stopEpoch = run.stopEpoch = (run.stopEpoch || 0) + 1;
      const fence = { generation: stopEpoch, acknowledgedEpoch: null, observedEpoch: null, failed: false };
      run.stopFence = fence;
      // Every click silences immediately. Serialize HTTP controls so an earlier
      // local Stop cannot reach the server after a later one; while one is in
      // flight, only the newest pending Stop needs another request.
      audio.muted = true;
      phase = 'listening'; notice = 'Speech paused. Speak again when you’re ready.'; emit();
      return new Promise(resolve => {
        if (run.pendingStop) run.pendingStop.resolve();
        run.pendingStop = { fence, resolve }; pumpStop(run);
      });
    }
    async function enableSpeaker() {
      const run = active; if (!run) return;
      const stopEpoch = run.stopEpoch || 0;
      try {
        await audio.play();
        if (isCurrent(run) && (run.stopEpoch || 0) === stopEpoch) {
          audio.muted = false; run.stopFence = null; run.autoplayBlocked = false; run.playbackBlocked = false;
          if (run.pendingStop) { run.pendingStop.resolve(); run.pendingStop = null; }
          notice = ''; emit();
        }
      } catch { if (isCurrent(run)) { run.autoplayBlocked = true; run.playbackBlocked = true; notice = REASONS.playback_blocked; emit(); } }
    }
    function destroy() { if (destroyed) return; const run = active; active = null; epoch++; destroyed = true; checkAbort?.abort(); release(run); void closeRemote(run?.sessionId, true); }
    return { check, start, end, setMuted, stopSpeaking, enableSpeaker, destroy, state };
  }

  function mount(document) {
    const root = document?.querySelector('[data-voice-app]'); if (!root) return;
    const find = id => document.getElementById(id);
    const labels = { checking: 'Checking connection', ready: 'Ready when you are', setup: 'Setup needed', starting: 'Connecting voice', listening: 'Listening', speaking: 'Pentacle is speaking', interrupted: 'Connection interrupted', ending: 'Ending conversation', closed: 'Microphone off', error: 'Voice needs attention' };
    const records = new Map();
    const controller = createController({ audio: find('voice-audio'), onState: state => {
      find('voice-status').textContent = labels[state.phase] || 'Microphone off';
      root.dataset.phase = state.phase;
      find('mic-status').textContent = state.microphone === 'on' ? 'Microphone on' : state.microphone === 'muted' ? 'Microphone muted' : 'Microphone off';
      const screen = find('screen-status');
      if (screen) {
        screen.textContent = state.screen === 'awake' ? 'Screen stays on during the conversation; you can dim it.'
          : state.screen === 'unsupported' || state.screen === 'released' ? 'Keep this screen on: locking the phone ends the conversation.' : '';
        screen.hidden = !screen.textContent;
      }
      find('backend-status').textContent = state.backendConnected ? 'Home server connected' : 'Home server unavailable';
      find('voice-message').textContent = state.error || state.notice || (state.phase === 'ready' ? 'Talk to your persistent assistant. Tasks can keep running while you chat.' : '');
      const active = ['starting', 'listening', 'speaking', 'interrupted', 'ending'].includes(state.phase);
      find('start').disabled = active || !state.ready || state.phase === 'checking';
      find('end').disabled = !active || state.phase === 'ending';
      find('mute').disabled = state.microphone === 'off';
      find('mute').textContent = state.microphone === 'muted' ? 'Unmute microphone' : 'Mute microphone';
      find('mute').setAttribute('aria-pressed', String(state.microphone === 'muted'));
      find('stop-speaking').disabled = !state.sessionId;
      find('check').disabled = active;
      find('enable-speaker').hidden = !state.playbackBlocked;
    }, onTranscript: entry => {
      const id = entry.speaker + ':' + (entry.id || 'current');
      const prior = records.get(id);
      const text = entry.final ? entry.text : (prior?.text || '') + entry.text;
      let node = prior?.node;
      if (!node) { node = document.createElement('p'); const name = document.createElement('strong'); name.textContent = entry.speaker === 'you' ? 'You' : 'Pentacle'; const content = document.createElement('span'); node.append(name, content); find('transcript').append(node); }
      node.lastElementChild.textContent = text.slice(-8000); records.set(id, { node, text: text.slice(-8000) });
      while (records.size > 40) { const key = records.keys().next().value; records.get(key).node.remove(); records.delete(key); }
    }, onUpdates: updates => {
      const list = find('updates'); list.replaceChildren();
      for (const update of updates.slice(-8)) { const item = document.createElement('li'); item.textContent = update.text; list.append(item); }
      find('updates-empty').hidden = updates.length > 0;
    } });
    find('start').addEventListener('click', () => { void controller.start(); });
    find('end').addEventListener('click', () => { void controller.end(); });
    find('mute').addEventListener('click', () => controller.setMuted(controller.state().microphone !== 'muted'));
    find('stop-speaking').addEventListener('click', () => { void controller.stopSpeaking(); });
    find('enable-speaker').addEventListener('click', () => { void controller.enableSpeaker(); });
    find('check').addEventListener('click', () => { void controller.check(); });
    const leave = () => { void controller.end({ keepalive: true }); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leave(); });
    document.defaultView.addEventListener('pagehide', leave);
    void controller.check();
    return controller;
  }
  return { createController, mount, VoiceError };
});
