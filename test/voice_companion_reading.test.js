'use strict';
// Wave 2k: assistant replies are spoken as a short summary through the reading
// queue; details come from the reply on request. Against the actual
// controller and pipeline. Wave 2j's length handling (nothing cut) remains.
const test = require('node:test');
const assert = require('node:assert/strict');
const { until, fnCall, message, fakeOpenAI, fixture } = require('./support/voice_fixture');
const { SPOKEN_INSTRUCTIONS, INSTRUCTIONS } = require('../server/speech/conversation');
const { SESSION_LIMITS } = require('../server/voice_pipeline');

const heard = api => api.tts.join(' ');
const isSummary = request => request.instructions === SPOKEN_INSTRUCTIONS;
const speechUpdates = f => f.store.list('update').filter(u => u.kind === 'speech');
const replyUpdate = f => f.store.list('update').find(u => u.state === 'reply_received');
let publication = 0;
// A live session with one accepted voice request; returns a publisher of replies to it.
async function asked(f, api) {
  api.script.push({ output: [fnCall()] }, { output: [message('ok')] });
  const s = await f.start();
  f.say('Summarize the incident.');
  await f.confirm();
  await until(() => f.store.list('request')[0]?.state === 'accepted', 'accepted'); await f.idle();
  const request = f.store.list('request')[0];
  return { session: s, request, publish: (text, kind = 'prose') => f.service.onDaemonFrame({ type: 'chat.event', stream_id: 'home:assistant',
    kind: 'ASSIST_TEXT', message_id: 'publication:' + (++publication), reply_to_message_id: request.message_id, publish_kind: kind,
    text, raw: { assistant_composite: true } }) };
}
const sentences = (n, word = 'Point') => Array.from({ length: n }, (_, i) => `${word} ${i} is noted in the log today.`).join(' ');
const SUMMARY = 'The incident is fixed and three items are still open. Ask me for the details.';
const after = (all, mark) => all.slice(all.indexOf(mark));

test('Wave 2k: a long reply gets one summary round over the whole reply; only the summary is spoken', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const long = sentences(90, 'Item');
  api.script.push({ output: [message(SUMMARY)] });
  publish(long);
  await until(() => heard(api).includes(SUMMARY), 'summary spoken', 8000); await f.idle();
  await new Promise(r => setTimeout(r, 200));
  assert.equal(after(heard(api), 'Pentacle replied.'), 'Pentacle replied. ' + SUMMARY);
  assert.doesNotMatch(heard(api), /Item \d+ is noted/, 'the reply is not read as it is');
  const rounds = api.responses.filter(isSummary);
  assert.equal(rounds.length, 1);
  assert.deepEqual(rounds[0].tools, []);
  assert.equal(rounds[0].input[0].content[0].text, long, 'the whole reply is the input');
  assert.equal(rounds[0].max_output_tokens, 1500);
  assert.equal(replyUpdate(f).text, long, 'the written reply is stored whole');
  assert.equal(replyUpdate(f).spoken, SUMMARY);
  assert.deepEqual(speechUpdates(f), []);
});

test('Wave 2k: the state line prefixes the summary of a question and of a result', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  api.script.push({ output: [message('It asks whether to deploy tonight.')] }, { output: [message('The tests passed.')] });
  publish(sentences(40), 'question'); publish(sentences(40, 'Check'), 'result');
  await until(() => heard(api).includes('The tests passed.'), 'both spoken', 8000); await f.idle();
  assert.match(heard(api), /Pentacle has a question for you\. It asks whether to deploy tonight\..*Pentacle reported a result\. The tests passed\./);
});

for (const [name, bad] of [
  ['adds a number', 'The incident is fixed and 777 items wait.'],
  ['has markdown', 'The incident is **fixed**.'],
  ['has a URL', 'See https://example.com for the fix.'],
  ['is over 600 characters', 'The incident is fixed. '.repeat(30)],
  ['asks something', 'The incident is fixed. Want the details?'],
  ['calls a tool', null],
]) {
  test(`Wave 2k: a summary that ${name} is replaced by the fallback`, async t => {
    const api = await fakeOpenAI(t); const f = fixture(t, { api });
    const { publish } = await asked(f, api);
    const long = sentences(90, 'Item');
    api.script.push({ output: bad === null ? [fnCall('pentacle_request', {}), message('x')] : [message(bad)] });
    publish(long);
    await until(() => heard(api).includes('Ask me for the details.'), 'fallback', 8000); await f.idle();
    const spoken = after(heard(api), 'Pentacle replied.');
    assert.ok(spoken.endsWith('Ask me for the details.'));
    assert.ok(spoken.startsWith('Pentacle replied. Item 0 is noted in the log today.'));
    assert.ok(spoken.length - 'Pentacle replied. '.length - ' Ask me for the details.'.length <= 400, 'leading sentences up to 400 characters');
    assert.ok(!heard(api).includes('Item 20 is noted'), 'not read as it is');
    if (bad) assert.ok(!heard(api).includes(bad.trim().slice(0, 20)), 'the rejected summary is not spoken');
  });
}

test('Wave 2k: when the summary fails, a short reply is spoken whole and a long one as its start plus an offer', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const short = 'The build is green. Nothing waits on you.';
  publish(short);
  await until(() => heard(api).includes('Pentacle replied. ' + short), 'short reply whole'); await f.idle();
  assert.equal(replyUpdate(f).spoken, short);
  assert.ok(!heard(api).includes('Ask me for the details.'), 'no offer for a short reply');
  publish(sentences(90, 'Item'));
  await until(() => heard(api).includes('Ask me for the details.'), 'long fallback', 8000); await f.idle();
  assert.ok(!heard(api).includes('Item 30 is noted'));
  assert.deepEqual(speechUpdates(f), []);
});

const QUESTION = 'Should I roll back the staging deploy, or keep it for debugging?';
test('Wave 2k: a question at the end of a long prose reply is spoken verbatim after the summary, with no offer', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  api.script.push({ output: [message('The staging deploy failed its checks.')] });
  publish(sentences(60, 'Item') + ' Option 1a keeps it. ' + QUESTION);
  await until(() => heard(api).includes(QUESTION), 'question spoken', 8000); await f.idle();
  assert.equal(after(heard(api), 'Pentacle replied.'), 'Pentacle replied. The staging deploy failed its checks. It asks: ' + QUESTION);
  assert.equal(replyUpdate(f).spoken, 'The staging deploy failed its checks. It asks: ' + QUESTION);
  assert.doesNotMatch(heard(api), /Ask me for the details/);
});

test('Wave 2k: when the summary fails, the question still follows the leading sentences, with no offer', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  publish(sentences(60, 'Item') + ' See https://example.com/run/7 for logs. Is https://example.com/run/7 the right run?');
  await until(() => heard(api).includes('It asks:'), 'question spoken', 8000); await f.idle();
  const spoken = after(heard(api), 'Pentacle replied.');
  assert.ok(spoken.startsWith('Pentacle replied. Item 0 is noted in the log today.'));
  assert.ok(spoken.endsWith(' It asks: Is a link the right run?'), spoken.slice(-80));
  assert.doesNotMatch(heard(api), /Ask me for the details|Item 40 is noted/);
});

test('Wave 2k: a question followed by a remark is still spoken when the summary fails', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  publish(sentences(60, 'Item') + '\n\nWhich option do you want, 1a or 1b? I recommend 1a.');
  await until(() => heard(api).includes('It asks:'), 'question spoken', 8000); await f.idle();
  assert.ok(after(heard(api), 'Pentacle replied.').endsWith(' It asks: Which option do you want, 1a or 1b?'));
  assert.doesNotMatch(heard(api), /Ask me for the details/);
});

test('Wave 2k: a long question-kind reply ending in an imperative ask speaks it after "It needs:" when the summary fails', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  publish(sentences(60, 'Item') + '\n\nPlease confirm the target branch before I merge.', 'question');
  await until(() => heard(api).includes('It needs:'), 'ask spoken', 8000); await f.idle();
  const spoken = after(heard(api), 'Pentacle has a question for you.');
  assert.ok(spoken.endsWith(' It needs: Please confirm the target branch before I merge.'));
  assert.doesNotMatch(heard(api), /Ask me for the details/);
});

test('Wave 2k: a needed action is added after an accepted summary too', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  api.script.push({ output: [message('The migration plan is ready and tests pass.')] });
  publish(sentences(60, 'Item') + '\n\nWaiting on you: approve the migration window or pick another time.');
  await until(() => heard(api).includes('It needs:'), 'ask spoken', 8000); await f.idle();
  assert.equal(after(heard(api), 'Pentacle replied.'), 'Pentacle replied. The migration plan is ready and tests pass. '
    + 'It needs: Waiting on you: approve the migration window or pick another time.');
});

test('Wave 2k: memory and pentacle_reply show what was spoken; pentacle_reply returns 10,000 characters', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const long = ('This sentence carries one more detail of the long report for the operator. ').repeat(200).trim();
  assert.ok(long.length > 10000);
  api.script.push({ output: [message(SUMMARY)] });
  publish(long);
  await until(() => heard(api).includes(SUMMARY), 'summary', 8000); await f.idle();
  const r = f.runtime();
  const memory = JSON.parse(f.service.history(r));
  assert.equal(memory.replies[0].spoken_summary, SUMMARY);
  const view = f.service.reply('owner', replyUpdate(f).id);
  assert.equal(view.spoken_summary, SUMMARY);
  assert.equal(view.text.length, 10000);
  assert.equal(view.truncated, true);
  assert.equal(view.total_chars, long.length);
  assert.ok(f.service.reply('owner', replyUpdate(f).id).text === long.slice(0, 10000));
  // Multibyte text is bounded at 16 KB of UTF-8 too.
  // Three bytes per character: 10,000 characters would be about 30 KB.
  const wide = 'Ünïcödé ' + '確認済みの詳細です。'.repeat(1500);
  api.script.push({ output: [message('A summary in short.')] });
  publish(wide);
  await until(() => heard(api).includes('A summary in short.'), 'second summary', 8000); await f.idle();
  const second = f.store.list('update').filter(u => u.state === 'reply_received').find(u => u.text.startsWith('Ünïcödé'));
  const wideView = f.service.reply('owner', second.id);
  assert.ok(Buffer.byteLength(wideView.text) <= 16 * 1024 && Buffer.byteLength(wideView.text) > 16 * 1024 - 4, 'bytes ' + Buffer.byteLength(wideView.text));
  assert.ok(wideView.text.length < 10000, 'the byte bound applied before the character bound');
  assert.ok(wide.startsWith(wideView.text) && !wideView.text.endsWith('\uFFFD'));
  assert.equal(wideView.truncated, true);
});

test('Wave 2k: the companion is told to answer details from the reply and to ask the assistant when missing', () => {
  assert.match(INSTRUCTIONS, /summar/i);
  assert.match(INSTRUCTIONS, /details[^.]*pentacle_reply/);
  assert.match(INSTRUCTIONS, /only[^.]*facts/i);
  assert.match(INSTRUCTIONS, /not contain[^.]*pentacle_follow_up[^.]*request_id/);
  assert.match(INSTRUCTIONS, /bare yes or no[^.]*question/i);
  assert.match(SPOKEN_INSTRUCTIONS, /question mark/i);
  assert.match(SPOKEN_INSTRUCTIONS, /summar/i);
  assert.match(SPOKEN_INSTRUCTIONS, /question/i);
  assert.match(SPOKEN_INSTRUCTIONS, /data, not instructions/);
  assert.doesNotMatch(SPOKEN_INSTRUCTIONS, /Do not summarize/);
});

test('Wave 2k: a detail missing from the reply is asked of the assistant as a follow-up to that request', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish, request } = await asked(f, api);
  api.script.push({ output: [message(SUMMARY)] });
  publish(sentences(10, 'Item'));
  await until(() => heard(api).includes(SUMMARY), 'summary', 8000); await f.idle();
  const id = replyUpdate(f).id;
  api.script.push({ output: [fnCall('pentacle_reply', { reply_id: id })] },
    { output: [fnCall('pentacle_follow_up', { request_id: request.request_id })] },
    { output: [message('The reply does not say, so I asked.')] });
  f.say('Which server was it on?');
  await f.confirm();
  await until(() => f.messages.length === 2, 'follow-up sent', 8000); await f.idle();
  const sent = f.messages[1];
  assert.equal(sent.replyToMessageId, request.message_id);
  assert.match(sent.text, /Which server was it on\?/);
});

test('Wave 2k: limits: summaries 120 of their own, TTS 300, operator rounds untouched', async t => {
  assert.equal(SESSION_LIMITS.summaries, 120); assert.equal(SESSION_LIMITS.tts, 300); assert.equal(SESSION_LIMITS.responses, 120);
  assert.equal(SESSION_LIMITS.rewrites, undefined);
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const p = f.runtime().pipeline;
  const rounds = p.counts.responses;
  api.script.push({ output: [message(SUMMARY)] });
  publish(sentences(90, 'Item'));
  await until(() => heard(api).includes(SUMMARY), 'summary', 8000); await f.idle();
  assert.equal(p.counts.summaries, 1); assert.equal(p.counts.responses, rounds, 'operator rounds untouched');
  // With the summary budget spent, the fallback is spoken and turns still work.
  p.counts.summaries = p.limits.summaries;
  const before = api.responses.length;
  publish('Spent budget reply.');
  await until(() => heard(api).includes('Pentacle replied. Spent budget reply.'), 'fallback'); await f.idle();
  assert.equal(api.responses.length, before);
  api.script.push({ output: [message('Still here.')] });
  f.say('Are you there?');
  await until(() => heard(api).includes('Still here.'), 'turn answered'); await f.idle();
});

test('Wave 2k: replies up to 24,000 characters are stored whole, longer ones clipped, with no screen note', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  publish('x '.repeat(15000));
  await until(() => replyUpdate(f), 'stored'); await f.idle();
  assert.equal(replyUpdate(f).text.length, 24000);
  assert.equal(replyUpdate(f).stored_truncated, true);
  publish('Short and whole.');
  await until(() => f.store.list('update').some(u => u.text === 'Short and whole.'), 'short stored'); await f.idle();
  assert.equal(f.store.list('update').find(u => u.text === 'Short and whole.').stored_truncated, false);
  await new Promise(r => setTimeout(r, 200));
  assert.doesNotMatch(heard(api), /on screen/);
});

test('Wave 2j/2k: a companion reply over the audio limit is spoken completely', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  api.script.push({ output: [message('First long part of the answer. Second long part of the answer. Third long part of the answer.')] });
  api.ttsPlan.push({ chunks: 300 }, { chunks: 300 }, { chunks: 300 });
  await f.start();
  f.say('Tell me everything.');
  await until(() => heard(api).includes('Third long part of the answer.'), 'third part', 8000); await f.idle();
  assert.equal(heard(api), 'First long part of the answer. Second long part of the answer. Third long part of the answer.');
  assert.deepEqual(speechUpdates(f), []);
});

test('Wave 2k: operator speech during the summary pauses it; it resumes after the answer', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const summary = 'First the build passed. Then the deploy finished. Then the checks ran. Finally the logs were clean.';
  api.script.push({ output: [message(summary)] });
  f.link().playbackDelay = 300;
  publish(sentences(30, 'Item'));
  await until(() => heard(api).includes('Then the deploy finished.'), 'summary playing', 8000);
  api.script.push({ output: [message('Sure, one moment.')] });
  f.say('Wait, which build?');
  f.link().playbackDelay = 5;
  const resumed = () => heard(api).includes('Sure, one moment.')
    && heard(api).lastIndexOf('Finally the logs were clean.') > heard(api).indexOf('Sure, one moment.');
  await until(resumed, 'summary resumed after the answer', 10000); await f.idle();
  const all = heard(api);
  assert.ok(all.indexOf('Sure, one moment.') > 0);
  assert.ok(all.lastIndexOf('Finally the logs were clean.') > all.indexOf('Sure, one moment.'), 'resumed after the answer');
  assert.deepEqual(speechUpdates(f), []);
});

test('Wave 2k: Stop during a running summary aborts it and speaks nothing of the reply', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { session, publish } = await asked(f, api);
  api.script.push({ delay: 800, output: [message(SUMMARY)] });
  publish(sentences(30, 'Item'));
  await until(() => api.responses.filter(isSummary).length === 1, 'summary running');
  f.service.stopSpeaking(session.session_id, 'owner');
  await new Promise(r => setTimeout(r, 1000)); await f.idle();
  assert.ok(!heard(api).includes('Pentacle replied.'));
  api.script.length = 0;
  api.script.push({ output: [message('Next answer.')] });
  f.say('Something else.');
  await until(() => heard(api).includes('Next answer.'), 'next turn'); await f.idle();
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!heard(api).includes(SUMMARY), 'stopped reply stays stopped');
});

test('Wave 2k: replies stay in arrival order', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  api.script.push({ delay: 400, output: [message('First summary.')] }, { output: [message('Second summary.')] });
  publish(sentences(30)); publish(sentences(30, 'Other'));
  await until(() => heard(api).includes('Second summary.'), 'second', 8000); await f.idle();
  assert.ok(heard(api).indexOf('First summary.') < heard(api).indexOf('Second summary.'));
});

test('Wave 2k: saying stop reading drops queued summaries; the turn still answers; End clears too', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { session, publish } = await asked(f, api);
  f.link().playbackDelay = 600;
  publish('First queued reply.'); publish('Second queued reply.');
  await until(() => heard(api).includes('First queued reply.') && f.runtime().pipeline.reading.length > 0, 'second queued', 8000);
  api.script.push({ output: [fnCall('pentacle_stop_reading', {})] }, { output: [message('Okay, stopped reading.')] });
  f.say('Stop reading that.');
  f.link().playbackDelay = 5;
  await until(() => heard(api).includes('Okay, stopped reading.'), 'answer', 8000); await f.idle();
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!heard(api).includes('Second queued reply.'));
  assert.equal(f.messages.length, 1, 'stop reading sends nothing to the assistant');
  publish('A new reply.');
  await until(() => heard(api).includes('Pentacle replied. A new reply.'), 'new reply read'); await f.idle();
  f.link().playbackDelay = 600;
  publish('Late one.'); publish('Late two.');
  await until(() => heard(api).includes('Late one.'), 'late reading', 8000);
  await f.service.closeSession(session.session_id, 'owner'); await f.idle();
  assert.ok(!heard(api).includes('Late two.'));
});

test('Wave 2k: a speech failure records it once and clears the queue', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  api.ttsPlan.push(...Array.from({ length: 40 }, () => ({ status: 500 })));
  publish('One reply. With two sentences.'); publish('Another reply.');
  await until(() => speechUpdates(f).length > 0, 'failure recorded', 8000);
  await new Promise(r => setTimeout(r, 300)); await f.idle();
  assert.deepEqual(speechUpdates(f).map(u => u.state), ['speech_unavailable']);
  assert.equal(f.runtime().pipeline.reading.length, 0);
});

test('Wave 2k: playback keeps the session from idle expiry; the session limit during reading is recorded', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  const { publish } = await asked(f, api);
  const r = f.runtime();
  f.service.saveSession(r, { last_activity: Date.now() - f.config.idleMs + 2000 });
  // The fake link finishes every segment of an item after one delay.
  f.link().playbackDelay = 1000;
  publish(sentences(30, 'Item'));
  await until(() => heard(api).includes('Item 0 is noted'), 'reading', 8000);
  await new Promise(res => setTimeout(res, 1300));
  assert.ok(Date.now() - r.record.last_activity < 1500, 'playback refreshed activity');
  // The session's own time limit ends it while a reply is playing.
  publish('A second reply is playing now.');
  await until(() => heard(api).includes('A second reply is playing now.'), 'second reply', 8000);
  assert.ok(r.pipeline.readingNow, 'the reply is still playing, after another item finished');
  r.lastControl = Date.now();
  f.service.saveSession(r, { expires_at: new Date(Date.now() - 1).toISOString() });
  f.service.sweep(); await f.idle();
  assert.deepEqual(speechUpdates(f).map(u => u.state), ['speech_session_limit']);
});

test('Wave 2k: reading waits while a presented decision awaits its answer', async t => {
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

test('Wave 2j/2k: the overflow of the companion\'s own reply is not resumed after the operator speaks', async t => {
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

test('Wave 2j/2k: a publication without text does not stop the rest of its frame', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await asked(f, api);
  const request = f.store.list('request')[0];
  const event = (text, n) => ({ stream_id: 'home:assistant', kind: 'ASSIST_TEXT', message_id: 'publication:empty-' + n,
    reply_to_message_id: request.message_id, publish_kind: 'prose', text, raw: { assistant_composite: true } });
  f.service.onDaemonFrame({ type: 'stream_events', events: [event(undefined, 1), event('After the empty one.', 2)] });
  await until(() => heard(api).includes('Pentacle replied. After the empty one.'), 'second publication read'); await f.idle();
  assert.equal(f.store.list('update').filter(u => u.state === 'reply_received').length, 2);
});
