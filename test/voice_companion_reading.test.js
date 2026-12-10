'use strict';
// Wave 2j: assistant replies and companion replies are spoken completely,
// through the reading queue, against the actual controller and pipeline.
const test = require('node:test');
const assert = require('node:assert/strict');
const { until, fnCall, message, fakeOpenAI, fixture } = require('./support/voice_fixture');
const { SPOKEN_INSTRUCTIONS, passages } = require('../server/speech/conversation');
const { SESSION_LIMITS } = require('../server/voice_pipeline');

const heard = api => api.tts.join(' ');
const isRewrite = request => request.instructions === SPOKEN_INSTRUCTIONS;
const speechUpdates = f => f.store.list('update').filter(u => u.kind === 'speech');
let publication = 0;
// A live session with one accepted voice request; returns a publisher of replies to it.
async function asked(f, api) {
  api.script.push({ output: [fnCall()] }, { output: [message('ok')] });
  const s = await f.start();
  f.say('Summarize the incident.');
  await until(() => f.store.list('request')[0]?.state === 'accepted', 'accepted'); await f.idle();
  const request = f.store.list('request')[0];
  return { session: s, publish: (text, kind = 'prose') => f.service.onDaemonFrame({ type: 'chat.event', stream_id: 'home:assistant',
    kind: 'ASSIST_TEXT', message_id: 'publication:' + (++publication), reply_to_message_id: request.message_id, publish_kind: kind,
    text, raw: { assistant_composite: true } }) };
}
const sentences = (n, word = 'Point') => Array.from({ length: n }, (_, i) => `${word} ${i} is waiting on you today.`).join(' ');

test('Wave 2j: a long reply whose rewrite fails is heard completely, in order, without a pointer', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const long = sentences(60);
  publish(long);
  await until(() => heard(api).includes('Point 59 is waiting on you today.'), 'last sentence', 8000); await f.idle();
  const spoken = heard(api).slice(heard(api).indexOf('Pentacle replied.'));
  assert.equal(spoken, 'Pentacle replied. ' + long);
  assert.doesNotMatch(heard(api), /rest is in the written reply/);
  assert.deepEqual(speechUpdates(f), []);
});

test('Wave 2j: a long reply is rewritten part by part; every part is spoken in order, the prefix once', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const long = sentences(90, 'Item');
  const parts = passages(long);
  assert.equal(parts.length, 3); assert.ok(parts.every(p => p.length <= 1200));
  assert.equal(parts.join(' '), long);
  const rewrite = p => p.replace(/Item/g, 'Entry');
  // Part two's rewrite drops most words and falls back to the part as written.
  api.script.push({ output: [message(rewrite(parts[0]))] }, { output: [message('Entry 31.')] }, { output: [message(rewrite(parts[2]))] });
  publish(long);
  await until(() => heard(api).includes('Entry 89 is waiting'), 'last part', 8000); await f.idle();
  const spoken = heard(api).slice(heard(api).indexOf('Pentacle replied.'));
  assert.equal(spoken, 'Pentacle replied. ' + [rewrite(parts[0]), parts[1], rewrite(parts[2])].join(' '));
  assert.equal((heard(api).match(/Pentacle replied\./g) || []).length, 1);
  const rounds = api.responses.filter(isRewrite);
  assert.equal(rounds.length, 3);
  rounds.forEach((round, i) => { assert.deepEqual(round.tools, []); assert.equal(round.input[0].content[0].text, parts[i]); });
  assert.equal(f.store.list('update').find(u => u.state === 'reply_received').text, long);
  assert.deepEqual(speechUpdates(f), []);
});

test('Wave 2j: an invented number in one part falls back for that part only', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const long = sentences(90, 'Item');
  const parts = passages(long);
  const rewrite = p => p.replace(/Item/g, 'Entry');
  api.script.push({ output: [message(rewrite(parts[0]) + ' Also 777 more.')] }, { output: [message(rewrite(parts[1]))] }, { output: [message(rewrite(parts[2]))] });
  publish(long);
  await until(() => heard(api).includes('Entry 89 is waiting'), 'last part', 8000); await f.idle();
  assert.equal(heard(api).slice(heard(api).indexOf('Pentacle replied.')), 'Pentacle replied. ' + [parts[0], rewrite(parts[1]), rewrite(parts[2])].join(' '));
});

test('Wave 2j: a companion reply over the audio limit is spoken completely, with no truncation note', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  api.script.push({ output: [message('First long part of the answer. Second long part of the answer. Third long part of the answer.')] });
  api.ttsPlan.push({ chunks: 300 }, { chunks: 300 }, { chunks: 300 });
  await f.start();
  f.say('Tell me everything.');
  await until(() => heard(api).includes('Third long part of the answer.'), 'third part', 8000); await f.idle();
  assert.equal(heard(api), 'First long part of the answer. Second long part of the answer. Third long part of the answer.');
  assert.deepEqual(speechUpdates(f), []);
});

test('Wave 2j: operator speech during a reply pauses it; reading resumes after the answer and nothing is lost', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const long = sentences(90, 'Item');
  f.link().playbackDelay = 150;
  publish(long);
  await until(() => heard(api).includes('Item 45 is waiting'), 'part two playing', 8000);
  api.script.push({ output: [message('Sure, one moment.')] });
  f.say('Wait, which item?');
  f.link().playbackDelay = 5;
  await until(() => heard(api).includes('Item 89 is waiting'), 'reading finished', 10000); await f.idle();
  const all = heard(api);
  const answer = all.indexOf('Sure, one moment.');
  assert.ok(answer > 0, 'the operator was answered');
  for (let i = 0; i < 90; i++) assert.ok(all.includes(`Item ${i} is waiting`), 'item ' + i);
  assert.ok(all.indexOf('Item 89 is waiting') > answer, 'reading continued after the answer');
  assert.deepEqual(speechUpdates(f), []);
});

test('Wave 2j: Stop during reading speaks nothing more and makes no further rewrite calls', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { session, publish } = await asked(f, api);
  const long = sentences(90, 'Item');
  const parts = passages(long);
  api.script.push({ output: [message(parts[0])] }, { delay: 600, output: [message(parts[1])] }, { output: [message(parts[2])] });
  publish(long);
  await until(() => heard(api).includes('Item 20 is waiting'), 'part one spoken', 8000);
  const rewrites = api.responses.filter(isRewrite).length;
  f.service.stopSpeaking(session.session_id, 'owner');
  await f.idle();
  await new Promise(r => setTimeout(r, 700));
  assert.ok(!heard(api).includes('Item 60 is waiting'), 'part two not spoken');
  assert.ok(!heard(api).includes('Item 89 is waiting'));
  assert.ok(api.responses.filter(isRewrite).length <= rewrites, 'no rewrite started after Stop');
  // A later turn clears Stop; the stopped reading does not come back.
  api.script.length = 0;
  api.script.push({ output: [message('Next answer.')] });
  f.say('Something else.');
  await until(() => heard(api).includes('Next answer.'), 'next turn'); await f.idle();
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!heard(api).includes('Item 60 is waiting'), 'stopped reading stays stopped');
});

test('Wave 2j: every part of the first reply is spoken before the second reply', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  publish(sentences(90, 'Item')); publish('Second reply arrived.');
  await until(() => heard(api).includes('Second reply arrived.'), 'second reply', 8000); await f.idle();
  const all = heard(api);
  assert.ok(all.indexOf('Item 89 is waiting') < all.indexOf('Second reply arrived.'));
});

test('Wave 2j: replies up to 24,000 characters are stored whole; session limits for speech and rewrites', async t => {
  assert.equal(SESSION_LIMITS.tts, 1500); assert.equal(SESSION_LIMITS.rewrites, 300); assert.equal(SESSION_LIMITS.responses, 120);
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const long = ('This sentence carries one more detail of the long report for the operator. ').repeat(320).trim();
  assert.ok(long.length > 20000 && long.length <= 24000);
  publish(long);
  await until(() => f.store.list('update').some(u => u.state === 'reply_received'), 'stored');
  assert.equal(f.store.list('update').find(u => u.state === 'reply_received').text, long);
  publish('x'.repeat(30000));
  await until(() => f.store.list('update').filter(u => u.state === 'reply_received').length === 2, 'second stored');
  assert.ok(f.store.list('update').every(u => (u.text || '').length <= 24000));
});

test('Wave 2j: rewrites use their own budget and a 1,500-token output cap, not the operator rounds', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const p = f.runtime().pipeline;
  const rounds = p.counts.responses;
  publish(sentences(90, 'Item'));
  await until(() => heard(api).includes('Item 89 is waiting'), 'read', 8000); await f.idle();
  assert.equal(p.counts.rewrites, 3); assert.equal(p.counts.responses, rounds, 'operator rounds untouched');
  assert.ok(api.responses.filter(isRewrite).every(r => r.max_output_tokens === 1500));
  // With the rewrite budget spent, parts are read as written and turns still work.
  p.counts.rewrites = p.limits.rewrites;
  const before = api.responses.length;
  publish('Spent budget reply.');
  await until(() => heard(api).includes('Pentacle replied. Spent budget reply.'), 'as written'); await f.idle();
  assert.equal(api.responses.length, before);
  api.script.push({ output: [message('Still here.')] });
  f.say('Are you there?');
  await until(() => heard(api).includes('Still here.'), 'turn answered'); await f.idle();
});

test('Wave 2j: saying stop reading clears the rest; the turn still answers; End clears it too', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { session, publish } = await asked(f, api);
  f.link().playbackDelay = 150;
  // Part two's rewrite is still running when the operator asks to stop.
  api.script.push({ output: [message(passages(sentences(90, 'Item'))[0])] }, { delay: 800, output: [message(passages(sentences(90, 'Item'))[1])] });
  publish(sentences(90, 'Item'));
  await until(() => heard(api).includes('Item 10 is waiting'), 'reading', 8000);
  const parts = passages(sentences(90, 'Item'));
  api.script.push({ output: [fnCall('pentacle_stop_reading', {})] }, { output: [message('Okay, stopped reading.')] });
  f.say('Stop reading that.');
  f.link().playbackDelay = 5;
  await until(() => heard(api).includes('Okay, stopped reading.'), 'answer', 8000); await f.idle();
  await new Promise(r => setTimeout(r, 1000));
  assert.ok(!heard(api).includes(parts[1].split(' is waiting')[0] + ' is waiting'), 'the part being rewritten is dropped');
  const afterAnswer = heard(api).slice(heard(api).indexOf('Okay, stopped reading.') + 'Okay, stopped reading.'.length);
  assert.doesNotMatch(afterAnswer.split('Pentacle replied. A new reply.')[0], /Item \d+ is waiting/, 'nothing queued is read after the answer');
  assert.ok(!heard(api).includes('Item 89 is waiting'), 'the rest is not read');
  assert.equal(f.messages.length, 1, 'stop reading sends nothing to the assistant');
  // A new reply after stop-reading is read again.
  publish('A new reply.');
  await until(() => heard(api).includes('Pentacle replied. A new reply.'), 'new reply read'); await f.idle();
  // End during reading.
  publish(sentences(90, 'Late'));
  await until(() => heard(api).includes('Late 5 is waiting'), 'second reading', 8000);
  await f.service.closeSession(session.session_id, 'owner'); await f.idle();
  assert.ok(!heard(api).includes('Late 89 is waiting'));
});

test('Wave 2j: a speech failure records it once and clears the rest of the reading', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  api.ttsPlan.push(...Array.from({ length: 40 }, () => ({ status: 500 })));
  publish(sentences(90, 'Item'));
  await until(() => speechUpdates(f).length > 0, 'failure recorded', 8000);
  await new Promise(r => setTimeout(r, 300)); await f.idle();
  assert.deepEqual(speechUpdates(f).map(u => u.state), ['speech_unavailable']);
  assert.equal(f.runtime().pipeline.reading.length, 0);
});

test('Wave 2j: playback keeps the session from idle expiry; the session limit during reading is recorded', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const r = f.runtime();
  f.service.saveSession(r, { last_activity: Date.now() - f.config.idleMs + 2000 });
  f.link().playbackDelay = 400;
  publish(sentences(90, 'Item'));
  await until(() => heard(api).includes('Item 10 is waiting'), 'reading', 8000);
  await new Promise(res => setTimeout(res, 600));
  assert.ok(Date.now() - r.record.last_activity < 1500, 'playback refreshed activity');
  assert.ok(!heard(api).includes('Item 89 is waiting'), 'still reading');
  // The session's own time limit ends it during reading.
  r.lastControl = Date.now();
  f.service.saveSession(r, { expires_at: new Date(Date.now() - 1).toISOString() });
  f.service.sweep(); await f.idle();
  assert.deepEqual(speechUpdates(f).map(u => u.state), ['speech_session_limit']);
});

test('Wave 2j: reading waits while a presented decision awaits its answer', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const r = f.runtime();
  r.decision = { decision_id: 'd1', state: 'presenting', readback_interrupted: false, expires_at: Date.now() + 60000 };
  publish('Held reply.');
  await new Promise(res => setTimeout(res, 300));
  assert.ok(!heard(api).includes('Held reply.'), 'held while the decision is live');
  r.decision.state = 'expired';
  r.pipeline.tick();
  await until(() => heard(api).includes('Pentacle replied. Held reply.'), 'read after the decision'); await f.idle();
});

test('Wave 2j: the time-limit note is recorded while the last reading item is still playing', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const r = f.runtime();
  f.link().playbackDelay = 2000;
  publish('One short reply.');
  await until(() => heard(api).includes('One short reply.'), 'playing');
  assert.equal(r.pipeline.reading.length, 0, 'nothing queued; the item is playing');
  r.lastControl = Date.now();
  f.service.saveSession(r, { expires_at: new Date(Date.now() - 1).toISOString() });
  f.service.sweep(); await f.idle();
  assert.deepEqual(speechUpdates(f).map(u => u.state), ['speech_session_limit']);
});

test('Wave 2j: rewrites run at most one part ahead of playback', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  f.link().playbackDelay = 400;
  publish(sentences(90, 'Item'));
  await until(() => heard(api).includes('Item 0 is waiting'), 'reading started', 8000);
  await new Promise(r => setTimeout(r, 300));
  assert.ok(api.responses.filter(isRewrite).length <= 2, 'rewrites ' + api.responses.filter(isRewrite).length);
  f.link().playbackDelay = 5;
  await until(() => heard(api).includes('Item 89 is waiting'), 'reading finished', 10000); await f.idle();
  assert.equal(api.responses.filter(isRewrite).length, 3);
});

test('Wave 2j: the overflow of the companion\'s own reply is not resumed after the operator speaks', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  api.script.push({ output: [message('First long part of the answer. Second long part of the answer. Third long part of the answer.')] });
  api.ttsPlan.push({ chunks: 300 }, { chunks: 300 }, { chunks: 300 });
  await f.start();
  f.link().playbackDelay = 300;
  f.say('Tell me everything.');
  await until(() => heard(api).includes('Second long part of the answer.'), 'second item', 8000);
  api.script.push({ output: [message('Okay.')] });
  f.say('Never mind.');
  f.link().playbackDelay = 5;
  await until(() => heard(api).includes('Okay.'), 'answer', 8000); await f.idle();
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!heard(api).includes('Third long part'), 'own overflow is dropped after barge-in');
});

test('Wave 2j: a reply over 24,000 characters is read up to the limit, then points to the screen', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const sentence = 'longword '.repeat(44).trim() + '.';
  publish(Array.from({ length: 75 }, () => sentence).join(' '));
  await until(() => heard(api).includes('The rest of this reply is on screen.'), 'pointer', 20000); await f.idle();
  assert.ok(heard(api).trim().endsWith('The rest of this reply is on screen.'));
});

test('Wave 2j: a publication without text does not stop the rest of its frame', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await asked(f, api);
  const request = f.store.list('request')[0];
  const event = (text, n) => ({ stream_id: 'home:assistant', kind: 'ASSIST_TEXT', message_id: 'publication:empty-' + n,
    reply_to_message_id: request.message_id, publish_kind: 'prose', text, raw: { assistant_composite: true } });
  f.service.onDaemonFrame({ type: 'stream_events', events: [event(undefined, 1), event('After the empty one.', 2)] });
  await until(() => heard(api).includes('Pentacle replied. After the empty one.'), 'second publication read'); await f.idle();
  assert.equal(f.store.list('update').filter(u => u.state === 'reply_received').length, 2);
});

test('Wave 2j: Stop clears replies already queued, and a later turn does not bring them back', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { session, publish } = await asked(f, api);
  f.link().playbackDelay = 600;
  publish('First queued reply.'); publish('Second queued reply.');
  await until(() => heard(api).includes('First queued reply.') && f.runtime().pipeline.reading.length > 0, 'second reply queued', 8000);
  f.service.stopSpeaking(session.session_id, 'owner');
  f.link().playbackDelay = 5;
  api.script.length = 0;
  api.script.push({ output: [message('Next answer.')] });
  f.say('Something else.');
  await until(() => heard(api).includes('Next answer.'), 'next turn'); await f.idle();
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!heard(api).includes('Second queued reply.'));
});
