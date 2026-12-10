'use strict';
// Waves 2h and 2j: a long reply ends cleanly between sentences before the
// 40-second reply audio cap and returns the rest, so nothing is dropped.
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

test('a reply longer than the audio cap stops between sentences and returns the unspoken rest', async () => {
  const f = fixture();
  const text = Array.from({ length: 30 }, (_, i) => sentence(i)).join(' ');
  const result = await f.speaker.reply({ id: 'r1', text });
  assert.equal(result.state, 'played'); assert.equal(result.truncated, undefined);
  assert.deepEqual(f.clears, [], 'spoken audio is not cleared');
  const seconds = f.played.join(' ').length / RATE;
  assert.ok(seconds <= MAX_TTS_SECONDS && seconds > MAX_TTS_SECONDS / 2, 'spoke ' + seconds.toFixed(1) + ' s');
  assert.ok(f.played.every(part => /[.!?]$/.test(part)), 'only whole sentences');
  assert.equal(f.played.join(' ') + ' ' + result.rest, text, 'nothing is lost');
  assert.ok(f.notes.some(n => n.type === 'output_audio_buffer.stopped'));
});

test('a reply within the cap is played whole with no rest', async () => {
  const f = fixture();
  const text = [0, 1, 2].map(sentence).join(' ');
  const result = await f.speaker.reply({ id: 'r2', text });
  assert.equal(result.state, 'played'); assert.equal(result.rest, undefined);
  assert.equal(f.played.join(' '), text);
});

test('text past the eight-segment limit is returned as the rest', async () => {
  const f = fixture();
  const text = Array.from({ length: 12 }, (_, i) => `Point ${i}.`).join(' ');
  const result = await f.speaker.reply({ id: 'r3', text });
  assert.equal(result.state, 'played'); assert.equal(f.played.length, 8);
  assert.equal(result.rest, 'Point 8. Point 9. Point 10. Point 11.');
});

test('text past the character limit, including the rest of a split sentence, is returned', async () => {
  const f = fixture();
  const long = 'word '.repeat(500).trim() + '.';
  const result = await f.speaker.reply({ id: 'r6', text: long + ' Final.' });
  assert.equal(result.state, 'played');
  assert.equal((f.played.join(' ') + ' ' + result.rest).replace(/\s+/g, ' '), long + ' Final.');
});

test('a number-heavy sentence after prose ends cleanly and is returned as the rest', async () => {
  const f = fixture();
  const prose = Array.from({ length: 5 }, (_, i) => sentence(i)).join(' ');
  const numbers = 'Totals were 98231, 77412, 65098, 43120, 99871 and 12345 across the six regions.';
  const result = await f.speaker.reply({ id: 'r4', text: prose + ' ' + numbers });
  assert.equal(result.state, 'played'); assert.equal(result.rest, numbers);
  assert.deepEqual(f.clears, []);
});

test('leading punctuation the sentence splitter skips is not returned as a rest', async () => {
  const f = fixture();
  const result = await f.speaker.reply({ id: 'r5', text: '... Done. All clear.' });
  assert.equal(result.state, 'played'); assert.equal(result.rest, undefined);
});

test('an interrupted reply returns the rest from the first segment that had not finished playing', async () => {
  const played = []; let speaker, finished = 0;
  const tts = { async *synthesize(text) { played.push(text); yield Buffer.alloc(4800); } };
  const link = { closed: () => false, clear: () => {},
    async play(segmentId, generation, pcm, final) {
      // Only the first two segments finish playing before the interruption.
      if (final && finished < 2) { finished++; setImmediate(() => speaker.onMedia({ type: 'playback_finished', segment_id: segmentId, generation })); }
      return true;
    } };
  speaker = new Speaker({ tts, link, notify: () => {}, limits: { drainSlackMs: 5000 } });
  const text = 'One. Two. Three. Four. Five.';
  const pending = speaker.reply({ id: 'r7', text });
  await new Promise(r => setTimeout(r, 30));
  speaker.interrupt();
  const result = await pending;
  assert.equal(result.state, 'interrupted');
  assert.equal(result.rest, 'Three. Four. Five.');
});
