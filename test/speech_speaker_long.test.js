'use strict';
// Wave 2h repair: a long reply ends cleanly between sentences before the
// 40-second reply audio cap instead of failing mid-sentence.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Speaker } = require('../server/speech/speaker');
const { BYTES_PER_SECOND, MAX_TTS_SECONDS } = require('../server/speech/contract');

const RATE = 15.5; // characters per second, measured for the local voice
function fixture() {
  const played = [], clears = [];
  let speaker;
  // Digits take far longer to say than to write: each counts as 9 characters.
  const tts = { async *synthesize(text) { played.push(text);
    const spokenChars = text.length + 8 * (text.match(/\d/g) || []).length;
    const bytes = Math.round(spokenChars / RATE * BYTES_PER_SECOND / 2) * 2;
    for (let sent = 0; sent < bytes; sent += 48000) yield Buffer.alloc(Math.min(48000, bytes - sent)); } };
  const link = { closed: () => false, clear: g => clears.push(g),
    async play(segmentId, generation, pcm, final) {
      if (final) setImmediate(() => speaker.onMedia({ type: 'playback_finished', segment_id: segmentId, generation }));
      return true;
    } };
  const notes = [];
  speaker = new Speaker({ tts, link, notify: (type, fields) => notes.push({ type, ...fields }), limits: { drainSlackMs: 1000 } });
  return { speaker, played, clears, notes };
}
const sentence = n => `Sentence number ${n} tells the operator one more fact about the pending work today.`;

test('a reply longer than the audio cap stops between sentences, reports truncation and keeps what was spoken', async () => {
  const f = fixture();
  const text = Array.from({ length: 30 }, (_, i) => sentence(i)).join(' ');
  const result = await f.speaker.reply({ id: 'r1', text });
  assert.equal(result.state, 'played'); assert.equal(result.truncated, true);
  assert.deepEqual(f.clears, [], 'spoken audio is not cleared');
  const seconds = f.played.join(' ').length / RATE;
  assert.ok(seconds <= MAX_TTS_SECONDS && seconds > MAX_TTS_SECONDS / 2, 'spoke ' + seconds.toFixed(1) + ' s');
  assert.ok(f.played.every(part => /[.!?]$/.test(part)), 'only whole sentences');
  assert.ok(f.notes.some(n => n.type === 'output_audio_buffer.stopped'));
});

test('a reply within the cap is played whole and not marked truncated', async () => {
  const f = fixture();
  const text = [0, 1, 2].map(sentence).join(' ');
  const result = await f.speaker.reply({ id: 'r2', text });
  assert.equal(result.state, 'played'); assert.equal(result.truncated, undefined);
  assert.equal(f.played.join(' '), text);
});

test('text past the eight-segment limit is reported as truncated, not dropped silently', async () => {
  const f = fixture();
  const text = Array.from({ length: 12 }, (_, i) => `Point ${i}.`).join(' ');
  const result = await f.speaker.reply({ id: 'r3', text });
  assert.equal(result.state, 'played'); assert.equal(result.truncated, true);
  assert.equal(f.played.length, 8);
});

test('a number-heavy sentence after prose ends cleanly instead of crossing the cap mid-sentence', async () => {
  const f = fixture();
  const prose = Array.from({ length: 5 }, (_, i) => sentence(i)).join(' ');
  const text = prose + ' Totals were 98231, 77412, 65098, 43120, 99871 and 12345 across the six regions.';
  const result = await f.speaker.reply({ id: 'r4', text });
  assert.equal(result.state, 'played'); assert.equal(result.truncated, true);
  assert.deepEqual(f.clears, []);
});

test('leading punctuation the sentence splitter skips is not reported as truncation', async () => {
  const f = fixture();
  const result = await f.speaker.reply({ id: 'r5', text: '... Done. All clear.' });
  assert.equal(result.state, 'played'); assert.equal(result.truncated, undefined);
});
