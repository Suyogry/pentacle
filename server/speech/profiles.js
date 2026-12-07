'use strict';
// Speech provider profiles (Wave 2a; Realtime WebSocket protocol in 2b). Loaded once at host start from a
// private JSON file named by PENTACLE_VOICE_SPEECH_PROFILES; without it, the
// Wave 1 cloud variables define one OpenAI STT and one OpenAI TTS profile.
// Every rule here fails closed: an invalid file stops voice from starting.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { VoiceError, privateFile } = require('../voice_config');
const { canonical, privateAddress } = require('./transport');

const OPENAI_ORIGIN = 'https://api.openai.com';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const POLICIES = ['local-first', 'cloud-only', 'local-only'];
const PROTOCOLS = ['openai-http', 'openai-realtime-ws'];
const KEYS = {
  common: ['id', 'capability', 'route', 'protocol', 'base_url', 'model', 'credential_file', 'error_dialect'],
  tts: ['voice'],
  local: ['enrolled_addresses', 'ca_file', 'expected_revision', 'qualification_receipt'],
};
const fail = code => { throw new VoiceError(code, 503); };

// A private file that may be reached through a symlinked directory: the
// policy applies to its real path, and identity is (dev, ino).
function readPrivate(filename, limit = 16384) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) fail('voice_private_file_required');
  let real;
  try { real = fs.realpathSync(filename); } catch { fail('voice_private_file_unsafe'); }
  const stat = fs.statSync(real);
  if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()) || stat.size > limit) {
    fail('voice_private_file_unsafe');
  }
  return { real, dev: stat.dev, ino: stat.ino, text: fs.readFileSync(real, 'utf8') };
}
const digest = value => crypto.createHash('sha256').update(String(value).trim()).digest('hex');

function originOf(base) {
  let url;
  try { url = new URL(base); } catch { fail('voice_speech_base_url_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/v1'
      || base !== url.origin + '/v1') fail('voice_speech_base_url_invalid');
  let host = url.hostname.replace(/\.$/, '');
  if (!/^[\x21-\x7e]+$/.test(base)) fail('voice_speech_base_url_invalid'); // non-ASCII: use punycode
  const port = url.port ? ':' + url.port : '';
  return { origin: 'https://' + host + port, host };
}

function checkProfile(raw, seen, openai) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('voice_speech_profile_invalid');
  const capability = raw.capability, route = raw.route;
  if (!['stt', 'tts'].includes(capability) || !['local', 'cloud'].includes(route)) fail('voice_speech_profile_invalid');
  const allowed = new Set([...KEYS.common, ...(capability === 'tts' ? KEYS.tts : []), ...(route === 'local' ? KEYS.local : [])]);
  for (const key of Object.keys(raw)) if (!allowed.has(key)) fail('voice_speech_profile_unknown_key');
  if (!ID.test(raw.id || '') || seen.has(raw.id)) fail('voice_speech_profile_id_invalid');
  seen.add(raw.id);
  if (!PROTOCOLS.includes(raw.protocol)) fail('voice_speech_profile_invalid');
  if (!NAME.test(raw.model || '')) fail('voice_speech_model_invalid');
  if (capability === 'tts' && !NAME.test(raw.voice || '')) fail('voice_speech_voice_invalid');
  const { origin, host } = originOf(raw.base_url);
  const literal = canonical(host);
  const dialect = raw.error_dialect ?? (route === 'local' ? 'contract' : null);
  if (route === 'local' ? dialect !== 'contract' : !['openai', 'generic'].includes(dialect)) fail('voice_speech_dialect_invalid');
  if (origin === openai && dialect !== 'openai') fail('voice_speech_dialect_invalid');
  const profile = { id: raw.id, capability, route, protocol: raw.protocol, origin, host, base: origin + '/v1',
    model: raw.model, voice: capability === 'tts' ? raw.voice : null, dialect, credentialFile: raw.credential_file,
    enrolled: [], ca: null, expectedRevision: null, receiptFile: null };
  if (route === 'cloud') {
    if (literal) fail('voice_speech_cloud_ip_literal');
  } else {
    const list = raw.enrolled_addresses;
    if (!Array.isArray(list) || !list.length || list.length > 8) fail('voice_speech_enrolled_invalid');
    profile.enrolled = list.map(value => {
      const address = canonical(value);
      if (!address || address !== canonical(address) || !privateAddress(address)) fail('voice_speech_enrolled_invalid');
      return address;
    });
    if (new Set(profile.enrolled).size !== profile.enrolled.length) fail('voice_speech_enrolled_invalid');
    if (literal && !profile.enrolled.includes(literal)) fail('voice_speech_enrolled_invalid');
    if (typeof raw.expected_revision !== 'string' || !NAME.test(raw.expected_revision)) fail('voice_speech_revision_required');
    if (typeof raw.qualification_receipt !== 'string' || !path.isAbsolute(raw.qualification_receipt)) fail('voice_speech_receipt_required');
    profile.expectedRevision = raw.expected_revision;
    profile.receiptFile = raw.qualification_receipt;
    if (raw.ca_file != null) {
      const ca = readPrivate(raw.ca_file, 65536).text;
      if (!/-----BEGIN CERTIFICATE-----/.test(ca)) fail('voice_speech_ca_invalid');
      profile.ca = ca;
    }
  }
  return profile;
}

// Credential identity: real path + (dev, ino) + content digest, each bound to
// exactly one origin. The reasoning key (file or OPENAI_API_KEY) is bound to
// the OpenAI origin.
function bindCredentials(profiles, reasoning, openai) {
  const byOrigin = new Map(); // origin -> Set(identity strings)
  const owner = new Map();    // identity -> origin
  const bind = (identities, origin) => {
    for (const id of identities) {
      const prior = owner.get(id);
      if (prior && prior !== origin) fail('voice_speech_credential_shared');
      owner.set(id, origin);
    }
    if (!byOrigin.has(origin)) byOrigin.set(origin, new Set());
    for (const id of identities) byOrigin.get(origin).add(id);
  };
  if (reasoning.keyFile) {
    const f = readPrivate(reasoning.keyFile);
    bind(['path:' + f.real, 'inode:' + f.dev + ':' + f.ino, 'content:' + digest(f.text)], openai);
  } else if (reasoning.key) bind(['content:' + digest(reasoning.key)], openai);
  for (const p of profiles) {
    if (p.credentialFile === 'env:OPENAI_API_KEY') {
      if (p.origin !== openai || !reasoning.key) fail('voice_speech_credential_shared');
      p.credentialIdentity = 'content:' + digest(reasoning.key);
      continue;
    }
    const f = readPrivate(p.credentialFile);
    const ids = ['path:' + f.real, 'inode:' + f.dev + ':' + f.ino, 'content:' + digest(f.text)];
    bind(ids, p.origin);
    p.credentialIdentity = ids[2];
  }
  return { owner };
}

// `openaiOrigin` is a test seam reachable only through this module API (never
// configuration or environment): the HTTPS loopback fixtures stand in for the
// OpenAI origin with a named test host.
function loadProfiles(env, voice, { openaiOrigin = OPENAI_ORIGIN } = {}) {
  const openai = openaiOrigin;
  const openaiHost = new URL(openai).hostname;
  const reasoning = { keyFile: voice.keyFile || null, key: voice.keyFile ? null : env.OPENAI_API_KEY || null };
  const file = env.PENTACLE_VOICE_SPEECH_PROFILES;
  let document;
  if (!file) {
    // Wave 1 configuration: OpenAI STT and TTS on the reasoning credential.
    const credential = reasoning.keyFile || (reasoning.key ? 'env:OPENAI_API_KEY' : null);
    const profiles = [];
    if (voice.cloudSttModel) profiles.push({ id: 'openai-stt', capability: 'stt', route: 'cloud', protocol: 'openai-http',
      origin: openai, host: openaiHost, base: openai + '/v1', model: voice.cloudSttModel, voice: null,
      dialect: 'openai', credentialFile: credential, enrolled: [], ca: null });
    if (voice.cloudTtsModel && voice.cloudTtsVoice) profiles.push({ id: 'openai-tts', capability: 'tts', route: 'cloud',
      protocol: 'openai-http', origin: openai, host: openaiHost, base: openai + '/v1',
      model: voice.cloudTtsModel, voice: voice.cloudTtsVoice, dialect: 'openai', credentialFile: credential, enrolled: [], ca: null });
    for (const p of profiles) p.credentialIdentity = 'reasoning';
    return { policy: { stt: 'cloud-only', tts: 'cloud-only' }, profiles, reasoning, openai, source: 'environment' };
  }
  if (env.PENTACLE_VOICE_CLOUD_STT_MODEL || env.PENTACLE_VOICE_CLOUD_TTS_MODEL || env.PENTACLE_VOICE_CLOUD_TTS_VOICE) {
    fail('voice_speech_profiles_conflict');
  }
  try { document = JSON.parse(readPrivate(file, 65536).text); }
  catch (error) { if (error instanceof VoiceError) throw error; fail('voice_speech_profiles_invalid'); }
  if (!document || typeof document !== 'object' || Array.isArray(document) || document.version !== 1
      || Object.keys(document).sort().join() !== 'policy,profiles,version') fail('voice_speech_profiles_invalid');
  const policy = document.policy;
  if (!policy || typeof policy !== 'object' || Object.keys(policy).sort().join() !== 'stt,tts'
      || !POLICIES.includes(policy.stt) || !POLICIES.includes(policy.tts)) fail('voice_speech_policy_invalid');
  if (!Array.isArray(document.profiles) || document.profiles.length > 4) fail('voice_speech_profiles_invalid');
  const seen = new Set();
  const profiles = document.profiles.map(raw => checkProfile(raw, seen, openai));
  for (const capability of ['stt', 'tts']) {
    const local = profiles.filter(p => p.capability === capability && p.route === 'local');
    const cloud = profiles.filter(p => p.capability === capability && p.route === 'cloud');
    if (local.length > 1 || cloud.length > 1) fail('voice_speech_policy_invalid');
    if (policy[capability] === 'cloud-only' && !cloud.length) fail('voice_speech_policy_invalid');
    if (policy[capability] !== 'cloud-only' && !local.length) fail('voice_speech_policy_invalid');
  }
  bindCredentials(profiles, reasoning, openai);
  return { policy: { ...policy }, profiles, reasoning, openai, source: 'file' };
}

// Reads a profile credential at use time and re-checks that its contents are
// not a credential bound to another origin (rotation keeps its own binding).
function credentialFor(profile, loaded) {
  if (profile.credentialIdentity === 'reasoning' || profile.credentialFile === 'env:OPENAI_API_KEY') {
    if (profile.origin !== loaded.openai) fail('voice_speech_credential_shared');
    return loaded.reasoning.keyFile ? privateFile(fs.realpathSync(loaded.reasoning.keyFile)) : loaded.reasoning.key || fail('voice_api_key_required');
  }
  const f = readPrivate(profile.credentialFile);
  const value = f.text.trim();
  if (!value || /[\r\n]/.test(value)) fail('voice_private_file_invalid');
  const id = 'content:' + digest(value);
  for (const other of loaded.profiles) {
    if (other.origin !== profile.origin && other.credentialIdentity === id) fail('voice_speech_credential_shared');
  }
  if (profile.origin !== loaded.openai) {
    const reasoningValue = loaded.reasoning.keyFile ? readPrivate(loaded.reasoning.keyFile).text : loaded.reasoning.key;
    if (reasoningValue && digest(reasoningValue) === digest(value)) fail('voice_speech_credential_shared');
  }
  return value;
}

// The reasoning (Responses) endpoint as a transport profile on the OpenAI
// origin, using the reasoning credential.
function reasoningProfile(loaded) {
  return { id: 'reasoning', capability: 'reasoning', route: 'cloud', origin: loaded.openai,
    host: new URL(loaded.openai).hostname, base: loaded.openai + '/v1', dialect: 'openai',
    credentialIdentity: 'reasoning', enrolled: [], ca: null };
}

module.exports = { loadProfiles, credentialFor, reasoningProfile, readPrivate, OPENAI_ORIGIN };
