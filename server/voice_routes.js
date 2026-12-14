'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { VoiceError, readVoiceConfig } = require('./voice_config');
const { VoiceCompanion, digest } = require('./voice_companion');
const { createMessageTranscriber, PATH: MESSAGE_PATH } = require('./voice_message_stt');

const PREFIX = '/api/voice/v1';
const isVoicePath = p => p === '/voice' || p.startsWith('/voice/') || p === '/api/voice' || p.startsWith('/api/voice/');
function values(req, name) {
  const result = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) result.push(req.rawHeaders[i + 1]);
  return result;
}
function one(req, name) { const all = values(req, name); return all.length === 1 ? all[0] : null; }
function authorize(req, auth, config) {
  if (!auth) throw new VoiceError('voice_authentication_required', 401);
  if (one(req, 'host') !== config.authority) throw new VoiceError('voice_host_refused', 403);
  const origins = values(req, 'origin');
  const marker = one(req, 'x-pentacle-client');
  let authenticated = false;
  let owner;
  if (marker === 'native') {
    if (origins.length || values(req, 'sec-fetch-site').length) throw new VoiceError('voice_origin_refused', 403);
    if (auth.mode === 'token') {
      const authorization = one(req, 'authorization');
      authenticated = !!authorization?.startsWith('Bearer ') && auth.checkToken(authorization.slice(7));
      owner = 'web-token';
    } else { owner = auth.verifiedLogin(req); authenticated = !!owner; }
  } else {
    if (marker || origins.length > 1 || (origins.length === 1 && origins[0] !== config.origin)
        || (origins.length === 0 && !(req.method === 'GET' && ['same-origin', 'none'].includes(one(req, 'sec-fetch-site'))))) {
      throw new VoiceError('voice_origin_refused', 403);
    }
    const site = one(req, 'sec-fetch-site');
    if (site && !['same-origin', 'none'].includes(site)) throw new VoiceError('voice_origin_refused', 403);
    authenticated = auth.isAuthed(req);
    owner = auth.mode === 'tailscale' ? auth.verifiedLogin(req) : 'web-token';
  }
  if (!authenticated) throw new VoiceError('voice_authentication_required', 401);
  // Bind persistence to the current authentication grant. Rotating the token
  // also prevents a new grant from inheriting another grant's conversations.
  return digest([auth.mode, owner, auth.mode === 'token' ? auth.setCookieHeader() : config.origin]);
}
function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff' }).end(JSON.stringify(value));
}
async function body(req) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(one(req, 'content-type') || '')) throw new VoiceError('voice_json_required', 415);
  if (Number(one(req, 'content-length') || 0) > 128 * 1024) throw new VoiceError('voice_request_limit', 413);
  const parts = []; let size = 0;
  const timeout = setTimeout(() => req.destroy(), 10000); timeout.unref?.();
  try {
    for await (const part of req) { size += part.length; if (size > 128 * 1024) throw new VoiceError('voice_request_limit', 413); parts.push(part); }
    const result = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!result || Array.isArray(result) || typeof result !== 'object') throw new Error();
    return result;
  } catch (error) { if (error instanceof VoiceError) throw error; throw new VoiceError('voice_invalid_json'); }
  finally { clearTimeout(timeout); }
}

// Runs during web host startup. An invalid voice configuration disables voice
// with its stable reason (shown to authenticated users and logged once); it
// never stops the host or its other features.
function createVoiceRoutes({ auth, chat, env = process.env, service, config, openedByHostId = null, log = line => console.warn(line), spawn }) {
  let companion = null; let setupError = null;
  try {
    config = config || readVoiceConfig(env);
    // Wave 2n: chats the companion starts carry the identity this web host's own
    // openedByLocal subscription filter matches, so they stay visible to it.
    if (openedByHostId && !config.openedByHostId) config = { ...config, openedByHostId };
    if (config.enabled && !auth) throw new VoiceError('voice_authentication_required', 503);
    companion = config.enabled ? service || new VoiceCompanion({ config, chat, env }) : null;
  } catch (error) {
    setupError = error instanceof VoiceError ? error.code : 'voice_startup_failed';
    log('[voice] disabled: ' + setupError);
  }
  // Wave 2p: the daemon's voice-message route; live calls always come first.
  // A bad ffmpeg setting disables only this route, never the companion.
  const ffmpeg = config?.ffmpeg || 'ffmpeg';
  const ffmpegOk = ffmpeg === 'ffmpeg' || path.isAbsolute(ffmpeg);
  if (companion && config?.messageTokenFile && !ffmpegOk) log('[voice] message route disabled: voice_ffmpeg_invalid');
  const messages = companion && config?.messageTokenFile && ffmpegOk ? createMessageTranscriber({ speech: companion.speech,
    live: () => companion.live.size > 0 || companion.creating.size > 0, tokenFile: config.messageTokenFile,
    ffmpeg, ...(spawn ? { spawn } : {}) }) : null;
  const controlInflight = new Map();
  const control = (owner, id, operation, request) => {
    if (!/^[0-9a-f-]{36}$/.test(request.request_id || '') || Object.keys(request).join() !== 'request_id') throw new VoiceError('voice_request_id_required');
    const key = digest([id, request.request_id]);
    const prior = companion.store.get('control', key, owner);
    if (prior) {
      if (prior.operation !== operation) throw new VoiceError('voice_request_conflict', 409);
      return controlInflight.get(key) || prior.result || { state: 'uncertain', work_continues: true };
    }
    companion.store.put('control', key, owner, { operation, session_id: id, state: 'started' });
    const task = Promise.resolve().then(() => operation === 'close' ? companion.closeSession(id, owner) : companion.stopSpeaking(id, owner))
      .then(result => { companion.store.put('control', key, owner, { operation, session_id: id, result }); return result; })
      .finally(() => controlInflight.delete(key));
    controlInflight.set(key, task); return task;
  };
  return {
    companion, setupError,
    onDaemonFrame: frame => {
      if (!companion || companion.closed) return;
      try { companion.onDaemonFrame(frame); }
      catch {
        // An optional voice journal failure must not disrupt the shared daemon
        // connection, terminal bridge or ordinary application workflows.
        void companion.close().catch(() => {});
      }
    },
    close: () => companion?.close(),
    async handle(req, res) {
      // Handled before public authorization: loopback-only and token-guarded.
      if (req.url === MESSAGE_PATH) {
        if (messages) { await messages.handle(req, res); return; }
        json(res, 404, { error: 'voice_route_not_found' }); return;
      }
      if (!companion) {
        let authed = false;
        try { authed = !!setupError && !!auth && auth.isAuthed(req); } catch { authed = false; }
        if (authed) json(res, 503, { error: setupError }); else json(res, 404, { error: 'voice_disabled' });
        return;
      }
      try {
        const owner = authorize(req, auth, config);
        const pathname = req.url;
        if (pathname === '/voice') { res.writeHead(302, { location: '/voice/', 'cache-control': 'no-store' }).end(); return; }
        if (['/voice/', '/voice/client.js', '/voice/style.css'].includes(pathname)) {
          if (req.method !== 'GET') throw new VoiceError('voice_method_not_allowed', 405);
          const filename = pathname === '/voice/' ? 'index.html' : pathname.slice('/voice/'.length);
          const type = filename.endsWith('.html') ? 'text/html' : filename.endsWith('.js') ? 'text/javascript' : 'text/css';
          res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'cache-control': 'private, no-store',
            'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            'permissions-policy': 'microphone=(self), camera=()', 'x-content-type-options': 'nosniff' })
            .end(fs.readFileSync(path.join(__dirname, 'voice-client', filename)));
          return;
        }
        if (req.method === 'GET' && pathname === PREFIX + '/status') { json(res, 200, companion.status()); return; }
        if (req.method === 'POST' && pathname === PREFIX + '/sessions') {
          const input = await body(req);
          if (Object.keys(input).some(key => !['request_id', 'sdp', 'conversation_id'].includes(key))) throw new VoiceError('voice_invalid_offer');
          const abort = new AbortController();
          const disconnected = () => { if (!res.writableEnded) abort.abort(); };
          req.once('aborted', disconnected); res.once('close', disconnected);
          let result;
          try {
            result = await companion.create(owner, input, abort.signal);
            if (abort.signal.aborted || res.destroyed) { await companion.closeSession(result.session_id, owner, 'client_disconnected'); return; }
            json(res, 201, result);
          } finally { req.removeListener('aborted', disconnected); res.removeListener('close', disconnected); }
          return;
        }
        const match = new RegExp('^' + PREFIX + '/sessions/([0-9a-f-]{36})(?:/(close|stop-speaking))?$').exec(pathname);
        if (match) {
          // Owner-check before recording a control intent or triggering effects.
          const state = companion.read(match[1], owner);
          if (req.method === 'GET' && !match[2]) {
            // Reads never resend. Reconciliation is explicit and bounded, once
            // per live poll sequence rather than one request per spoken token.
            json(res, 200, state); return;
          }
          if (req.method === 'POST' && match[2]) { json(res, 200, await control(owner, match[1], match[2], await body(req))); return; }
          throw new VoiceError('voice_method_not_allowed', 405);
        }
        json(res, 404, { error: 'voice_route_not_found' });
      } catch (error) {
        // Never serialize provider errors, request bodies, keys, SDP or paths.
        if (!res.destroyed && !res.headersSent) json(res, error instanceof VoiceError ? error.status : 500,
          { error: error instanceof VoiceError ? error.code : 'voice_internal_error' });
      }
    },
  };
}
module.exports = { createVoiceRoutes, isVoicePath, authorize, body };
