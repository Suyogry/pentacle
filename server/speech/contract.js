'use strict';
// Shared speech-service primitives: failure classes, bounded error bodies and
// PCM framing. Routing uses the class only; provider messages are never shown.
const { VoiceError } = require('../voice_config');

const RATE = 24000;
const BYTES_PER_SECOND = RATE * 2;
const MAX_STT_BYTES = 3 * 1024 * 1024;
const MAX_STT_SECONDS = 60;
const MAX_TTS_SECONDS = 40;
const MAX_TRANSCRIPT = 8000;

// Disposition of one failed provider attempt. `fallback` means a separately
// configured provider may serve the SAME logical request once.
const CLASSES = {
  policy_refusal: { fallback: false, terminal: true },
  quota: { fallback: false, terminal: true },
  input: { fallback: false, terminal: true },
  auth: { fallback: true, terminal: false },
  busy: { fallback: true, terminal: false },
  unavailable: { fallback: true, terminal: false },
  transport: { fallback: true, terminal: false },
  protocol: { fallback: false, terminal: true },
  empty: { fallback: false, terminal: true },
};

class SpeechError extends VoiceError {
  constructor(kind, code = 'voice_speech_' + kind, status = 502) {
    super(code, status);
    if (!CLASSES[kind]) throw new TypeError('unknown speech failure class');
    this.kind = kind; this.fallback = CLASSES[kind].fallback;
  }
}

// Precedence follows the Mac contract table: explicit policy and quota first,
// then input, auth, busy, unavailable. `dialect: 'openai'` maps OpenAI's own
// error codes into the same classes; the Mac contract is matched strictly.
function classify(status, code, dialect = 'contract') {
  const c = typeof code === 'string' ? code : '';
  if (c === 'policy_refusal') return 'policy_refusal';
  if (status === 429 && (c === 'quota_exceeded' || c === 'insufficient_quota')) return 'quota';
  if (dialect === 'openai') {
    if (status === 401 || status === 403) return 'auth';
    if (status === 429) return 'busy';
    if ([400, 413, 415, 422].includes(status)) return 'input';
    if (status === 500 || status === 502 || status === 503 || status === 504) return 'unavailable';
    return 'protocol';
  }
  if ([400, 413, 415, 422].includes(status) && ['invalid_request_error', 'audio_too_large', 'unsupported_format'].includes(c)) return 'input';
  if ((status === 401 && c === 'authentication_error') || (status === 403 && c === 'permission_denied')) return 'auth';
  if (status === 429 && (c === 'rate_limit_exceeded' || c === 'overloaded')) return 'busy';
  if (status === 503 && ['model_loading', 'model_unavailable', 'overloaded', 'service_unavailable'].includes(c)) return 'unavailable';
  return 'protocol';
}

async function boundedBytes(body, maximum) {
  if (!body) return Buffer.alloc(0);
  const chunks = []; let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > maximum) throw new SpeechError('protocol', 'voice_speech_response_limit');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// Reads a failed response's stable error code from at most 4KiB of JSON. A
// missing or malformed body yields no code; the status alone then decides.
async function errorFrom(response, dialect) {
  let code = null;
  try {
    const value = JSON.parse((await boundedBytes(response.body, 4096)).toString('utf8'));
    const error = value && value.error;
    if (error && typeof error === 'object') {
      code = typeof error.code === 'string' ? error.code : typeof error.type === 'string' ? error.type : null;
    }
  } catch { /* bounded, non-JSON or oversized error body: status decides */ }
  const kind = classify(response.status, code, dialect);
  return new SpeechError(kind, 'voice_speech_' + kind);
}

// Network-level failures, aborts by deadline and truncated bodies all become
// one transport class. A caller-requested abort is reported separately.
function transportError(error, signal) {
  if (error instanceof SpeechError) return error;
  if (signal?.aborted && signal.reason?.name !== 'TimeoutError' && signal.reason?.code !== 'voice_speech_deadline') {
    return new SpeechError('transport', 'voice_speech_cancelled', 409);
  }
  return new SpeechError('transport', 'voice_speech_transport');
}

// Arbitrary HTTP chunk boundaries can split a 16-bit sample. Hold one byte
// until it is paired; a final odd byte is a protocol failure.
class PcmFramer {
  constructor() { this.tail = null; this.bytes = 0; }
  push(chunk) {
    let data = Buffer.from(chunk);
    if (this.tail) { data = Buffer.concat([this.tail, data]); this.tail = null; }
    if (data.length % 2) { this.tail = data.subarray(data.length - 1); data = data.subarray(0, data.length - 1); }
    this.bytes += data.length;
    return data;
  }
  finish() {
    if (this.tail) throw new SpeechError('protocol', 'voice_speech_audio_odd');
    if (!this.bytes) throw new SpeechError('protocol', 'voice_speech_audio_empty');
  }
}

function wav(audio) {
  const head = Buffer.alloc(44);
  head.write('RIFF'); head.writeUInt32LE(audio.length + 36, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24); head.writeUInt32LE(BYTES_PER_SECOND, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(audio.length, 40);
  return Buffer.concat([head, audio]);
}

module.exports = { RATE, BYTES_PER_SECOND, MAX_STT_BYTES, MAX_STT_SECONDS, MAX_TTS_SECONDS, MAX_TRANSCRIPT,
  CLASSES, SpeechError, classify, errorFrom, transportError, boundedBytes, PcmFramer, wav };
