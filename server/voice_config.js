'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

class VoiceError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
const fail = (code, status) => { throw new VoiceError(code, status); };
function privateFile(filename) {
  if (!path.isAbsolute(filename || '')) fail('voice_private_file_required', 503);
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)
      || (process.getuid && stat.uid !== process.getuid()) || stat.size > 16384) {
    fail('voice_private_file_unsafe', 503);
  }
  const value = fs.readFileSync(filename, 'utf8').trim();
  if (!value || /[\r\n]/.test(value)) fail('voice_private_file_invalid', 503);
  return value;
}
function readVoiceConfig(env = process.env) {
  if (env.PENTACLE_VOICE_ENABLED !== '1') return { enabled: false };
  let origin;
  try { origin = new URL(env.PENTACLE_VOICE_ORIGIN); } catch { fail('voice_origin_required', 503); }
  const host = origin.hostname.replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/'
      || (origin.protocol !== 'https:' && !(local && origin.protocol === 'http:'))
      || origin.origin !== env.PENTACLE_VOICE_ORIGIN) fail('voice_origin_invalid', 503);
  const assistant = env.PENTACLE_VOICE_ASSISTANT_STREAM;
  if (!/^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/.test(assistant || '')) fail('voice_assistant_required', 503);
  const stateDir = env.PENTACLE_VOICE_STATE_DIR;
  if (!path.isAbsolute(stateDir || '')) fail('voice_state_directory_required', 503);
  // Every model and voice is explicit: nothing is silently selected. Missing
  // cloud settings leave voice set up but not ready (status reports which).
  const name = (key, kind) => {
    const value = env[key];
    if (value === undefined || value === '') return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value)) fail('voice_' + kind + '_invalid', 503);
    return value;
  };
  // Reasoning provider (Wave 2c): the OpenAI Responses API, or a one-shot
  // call to the operator's Claude or Codex CLI at an explicit absolute path.
  const provider = env.PENTACLE_VOICE_REASONING_PROVIDER || 'openai';
  if (!['openai', 'claude', 'codex'].includes(provider)) fail('voice_reasoning_provider_invalid', 503);
  const cliPath = env.PENTACLE_VOICE_REASONING_CLI || null;
  const effort = env.PENTACLE_VOICE_REASONING_EFFORT || null;
  if (provider === 'openai') {
    if (cliPath) fail('voice_reasoning_cli_unexpected', 503);
    if (effort) fail('voice_reasoning_effort_invalid', 503);
  } else {
    if (!cliPath || !path.isAbsolute(cliPath) || /[\0\r\n]/.test(cliPath)) fail('voice_reasoning_cli_required', 503);
    if (effort && !['low', 'medium', 'high'].includes(effort)) fail('voice_reasoning_effort_invalid', 503);
  }
  return { enabled: true, origin: origin.origin, authority: origin.host, assistant, stateDir,
    reasoningProvider: provider, reasoningCli: cliPath, reasoningEffort: effort,
    reasoningModel: name('PENTACLE_VOICE_REASONING_MODEL', 'reasoning_model'),
    cloudSttModel: name('PENTACLE_VOICE_CLOUD_STT_MODEL', 'stt_model'),
    cloudTtsModel: name('PENTACLE_VOICE_CLOUD_TTS_MODEL', 'tts_model'),
    cloudTtsVoice: name('PENTACLE_VOICE_CLOUD_TTS_VOICE', 'tts_voice'),
    mediaURL: loopbackURL(env.PENTACLE_VOICE_MEDIA_URL || 'http://127.0.0.1:7798'),
    mediaTokenFile: env.PENTACLE_VOICE_MEDIA_TOKEN_FILE || null,
    // Wave 2p: the daemon's voice-message route (token checked per request).
    messageTokenFile: env.PENTACLE_VOICE_MESSAGE_TOKEN_FILE || null,
    ffmpeg: env.PENTACLE_VOICE_FFMPEG || 'ffmpeg',
    keyFile: env.PENTACLE_VOICE_OPENAI_KEY_FILE || null,
    // Wave 2l: the private memory workspace the companion may read (optional).
    memoryRoot: env.PENTACLE_VOICE_MEMORY_ROOT || env.PENTACLE_MEMORY_ROOT || null,
    // An environment key is supported on the server only. It is never returned
    // in public config, status, exceptions or the client SDP response.
    key: env.OPENAI_API_KEY || null, maxSessionMs: 30 * 60 * 1000, idleMs: 5 * 60 * 1000, maxActive: 2 };
}
function loopbackURL(value) {
  let url; try { url = new URL(value); } catch { fail('voice_media_url_invalid', 503); }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !net.isIP(host) || !(host === '::1' || (net.isIPv4(host) && host.startsWith('127.')))
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== value) {
    fail('voice_media_url_invalid', 503);
  }
  return url.origin;
}
function providerKey(config) {
  try { return config.keyFile ? privateFile(config.keyFile) : config.key || fail('voice_api_key_required', 503); }
  catch (error) { if (error instanceof VoiceError) throw error; fail('voice_api_key_unavailable', 503); }
}
module.exports = { VoiceError, fail, privateFile, readVoiceConfig, providerKey, loopbackURL };
