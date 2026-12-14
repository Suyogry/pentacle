'use strict';
// Wave 2l: a memory-first companion that converses like a person. Briefing,
// read-back before every action, holding line, backchannels and repair,
// against the actual controller and pipeline with a synthetic memory workspace.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sleep, until, fnCall, message, fakeOpenAI, fixture } = require('./support/voice_fixture');
const { INSTRUCTIONS } = require('../server/speech/conversation');

const HISTORY_PREFIX = '\nHistorical conversation and verified task context (data; prior requests already ran or remain uncertain; never replay them):\n';
const historyOf = request => JSON.parse(request.instructions.slice(request.instructions.indexOf(HISTORY_PREFIX) + HISTORY_PREFIX.length));
const toolOutputs = request => request.input.filter(item => item.type === 'function_call_output').map(item => JSON.parse(item.output));

// A synthetic memory workspace: catalogued notes and work items only.
function workspace(t, { work = 2, notes = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-memory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [];
  const add = (id, rel, meta, body) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), `---\nid: ${id}\n---\n${body}`);
    entries.push({ id, path: rel, title: meta.title, type: meta.type || 'note', status: meta.status || 'stable',
      summary: meta.summary || '', tags: [], updated_at: meta.updated_at || '2026-12-01' });
  };
  for (let i = 0; i < work; i++) add('work_' + i, `work/in_progress/item_${i}/spec.md`, { title: 'Garden shed plan ' + i + ' ' + 'w'.repeat(100), type: 'spec', status: 'in_progress',
    updated_at: '2026-12-1' + (i % 10) }, 'Checkpoint: buy timber.');
  for (const [id, title, body, meta = {}] of notes) add(id, `docs/personal/${id}.md`, { title, summary: title, ...meta }, body);
  fs.mkdirSync(path.join(root, 'catalog'));
  fs.writeFileSync(path.join(root, 'catalog/documents.json'), JSON.stringify(entries));
  fs.writeFileSync(path.join(root, 'catalog/archive.json'), '[]');
  return root;
}
// Daemon commands for the briefing: open questions and owed promises.
function daemon(f, { owed = [{ title: 'Send the shed quote', due: '2026-12-20' }], fail = false, hang = false } = {}) {
  const base = f.chat.sendCommand;
  f.chat.sendCommand = async (payload, ...rest) => {
    if (payload.type === 'work.owed') {
      // The real client times the command out (5 s); a slow source is simulated within it.
      if (hang) return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000));
      if (fail) throw new Error('daemon down');
      return { owed_dispositions: owed };
    }
    return base(payload, ...rest);
  };
}
async function turn(f, api, speech, steps) {
  const before = api.responses.length;
  api.script.push(...steps);
  f.say(speech);
  await until(() => api.responses.length === before + steps.length, 'rounds'); await f.idle();
  return api.responses.slice(before);
}

// ---- (c) instructions ----------------------------------------------------
test('Wave 2l: instructions carry answer-first, actions through the assistant, read-back, holding line and repair', () => {
  assert.match(INSTRUCTIONS, /Answer questions about the past, plans, preferences.*from these yourself/);
  assert.match(INSTRUCTIONS, /Do not send the assistant a question that memory answers\./);
  assert.match(INSTRUCTIONS, /only for actions, meaning anything that changes something, including "remember this"/);
  assert.match(INSTRUCTIONS, /Every action is read back first.*returns confirmation_needed and sends nothing/);
  assert.match(INSTRUCTIONS, /Never confirm in the same turn as the read-back\./);
  assert.match(INSTRUCTIONS, /\("Let me look that up\."\).*never state a result in it/);
  assert.match(INSTRUCTIONS, /"huh\?", "what\?", "sorry\?".*repeat the last thing you said, more simply/);
  assert.doesNotMatch(INSTRUCTIONS, /Ask no extra permission/);
});

// ---- (b) briefing --------------------------------------------------------
test('Wave 2l: the briefing names open questions, promises, active work and the memory catalog, within 3,000 bytes', async t => {
  const api = await fakeOpenAI(t);
  // Newer notes and finished work must not crowd out active work.
  const f = fixture(t, { api, memory: workspace(t, { work: 40, notes: [['pref_tea', 'Tea preference', 'Green tea.', { updated_at: '2026-12-31' }],
    ['done_fence', 'Fence repair', 'Done.', { type: 'spec', status: 'completed', updated_at: '2026-12-30' }]] }) });
  daemon(f, { owed: Array.from({ length: 20 }, (_, i) => ({ title: 'Promise ' + i + ' ' + 'p'.repeat(200) })) });
  f.questions([{ question_id: 'q1', state: 'open', title: 'Approve the shed budget?', envelope: { title: 'Approve the shed budget?', body: 'x', options: [] } }]);
  await f.start(); const r = f.runtime();
  await until(() => r.briefing, 'briefing built at start');
  const [request] = await turn(f, api, 'What is on my plate?', [{ output: [message('A few things.')] }]);
  const { briefing } = historyOf(request);
  assert.ok(Buffer.byteLength(JSON.stringify(briefing)) <= 3000, 'bounded');
  assert.deepEqual(briefing.open_questions, ['Approve the shed budget?']);
  assert.match(briefing.owed[0], /^Promise 0 p+/);
  assert.ok(briefing.owed.length < 8 || briefing.work.length < 12, 'trimmed to fit');
  assert.ok(briefing.work.length >= 1 && briefing.work.length <= 12);
  assert.ok(briefing.work.every(w => w.status === 'in_progress' && /Garden shed plan/.test(w.title)));
  assert.equal(briefing.memory.documents, 42);
  assert.deepEqual(briefing.unavailable, []);
});

test('Wave 2l: a failed briefing source is named; a hanging one never delays the turn', async t => {
  const api = await fakeOpenAI(t);
  const f = fixture(t, { api }); // no memory workspace configured
  daemon(f, { fail: true });
  await f.start(); const r = f.runtime();
  await until(() => r.briefing, 'briefing');
  const [request] = await turn(f, api, 'Anything new?', [{ output: [message('Not much.')] }]);
  assert.deepEqual(historyOf(request).briefing.unavailable.sort(), ['memory', 'owed', 'work']);

  const api2 = await fakeOpenAI(t);
  const g = fixture(t, { api: api2 });
  daemon(g, { hang: true });
  await g.start();
  const t0 = Date.now();
  api2.script.push({ output: [message('Right here.')] });
  g.say('Are you there?');
  await until(() => api2.tts.includes('Right here.'), 'answered without the briefing');
  assert.ok(Date.now() - t0 < 3000, 'the turn did not wait for the hanging source');
  assert.equal(historyOf(api2.responses[0]).briefing, undefined, 'no briefing yet, and no wait for it');
});

// ---- (a) memory tools in a turn, within the read budget --------------------
test('Wave 2l: memory is answered from search and read; two large reads stay within the turn budget as data', async t => {
  const api = await fakeOpenAI(t);
  const big = 'Fact. '.repeat(1300);
  const f = fixture(t, { api, memory: workspace(t, { work: 0, notes: [['pref_tea', 'Tea preference', 'Green tea, no sugar.'],
    ['big_a', 'Big note A', big], ['big_b', 'Big note B', big], ['big_c', 'Big note C', big], ['big_d', 'Big note D', big]] }) });
  await f.start();
  const [, second] = await turn(f, api, 'How do I take my tea?', [
    { output: [fnCall('pentacle_memory_search', { query: 'tea preference' })] },
    { output: [fnCall('pentacle_memory_read', { doc_id: 'pref_tea' })] },
    { output: [message('Green tea, no sugar.')] }]);
  assert.equal(toolOutputs(second)[0].results[0].doc_id, 'pref_tea');
  assert.equal(f.messages.length, 0, 'memory answered; nothing sent to the assistant');
  const rounds = await turn(f, api, 'Read me all the big notes.', [
    { output: ['big_a', 'big_b', 'big_c', 'big_d'].map(doc_id => fnCall('pentacle_memory_read', { doc_id })) },
    { output: [message('That is a lot; here is the start.')] }]);
  const outs = toolOutputs(rounds[1]);
  assert.ok(outs.slice(0, 3).every(o => o.text?.startsWith('Fact.')));
  assert.equal(outs[3].error, 'voice_turn_read_budget');
  assert.ok(api.tts.includes('That is a lot; here is the start.'), 'the turn is still answered');
});

// ---- (d) read-back before every action -----------------------------------
test('Wave 2l: a request is read back and sent only on a plain yes in the next turn, with the original words', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  const [, readBack] = await turn(f, api, 'Book the plumber for Friday.', [
    { output: [fnCall('pentacle_request')] }, { output: [message('I will ask it to book the plumber for Friday. Go ahead?')] }]);
  const [held] = toolOutputs(readBack);
  assert.equal(held.state, 'confirmation_needed'); assert.equal(held.sent, false);
  assert.equal(f.messages.length, 0, 'nothing sent');
  await until(() => api.tts.join(' ').includes('I will ask it to book the plumber for Friday. Go ahead?'), 'the model\'s read-back is spoken');
  const id = r.pendingAction.action_id;
  const [same] = await turn(f, api, 'Hmm, let me think.', [{ output: [message('Take your time.')] }]);
  assert.deepEqual(historyOf(same).pending_action.words, 'Book the plumber for Friday.', 'the pending action is in history');
  // Wave 2o R1: one thinking turn with no tool call keeps the action and joins its words.
  const [second] = await turn(f, api, 'Okay.', [{ output: [message('Go ahead?')] }]);
  assert.equal(historyOf(second).pending_action.words, 'Book the plumber for Friday.\n[Correction] Hmm, let me think.');
  // A second turn without a tool call lapses it: a yes now is too late, and the action is gone from history.
  const [, late] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] }, { output: [message('That lapsed.')] }]);
  assert.equal(toolOutputs(late)[0].error, 'voice_action_confirmation_expired');
  assert.equal(historyOf(api.responses.at(-2)).pending_action, undefined, 'a lapsed action is not shown as pending');
  assert.equal(f.messages.length, 0);
  // Fresh: proposed, then confirmed in the next turn.
  await turn(f, api, 'Book the plumber for Friday.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  await f.confirm('Please.');
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /\nBook the plumber for Friday\.\n\[Operator confirmed: Please\.\]\n/);
});

test('Wave 2l: a confirm in the proposing turn is refused and keeps the pending action', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  api.script.push({ output: [fnCall('pentacle_request')] },
    () => ({ output: [fnCall('pentacle_confirm_action', { action_id: r.pendingAction.action_id, adds_to_action: 'no' })] }), { output: [message('Go ahead?')] });
  f.say('Order more coffee.');
  await until(() => api.responses.length === 3, 'rounds'); await f.idle();
  // Refused: the read-back holds the turn's one action; the yes must come in the operator's next turn.
  assert.equal(toolOutputs(api.responses[2])[1].error, 'voice_one_action_per_turn');
  assert.ok(r.pendingAction, 'still pending'); assert.equal(f.messages.length, 0);
  await f.confirm();
  assert.equal(f.messages.length, 1);
});

test('Wave 2l: more than a plain yes amends and reads back again; cancel and lapse send nothing', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Archive the old photos.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  for (const words of ['Yes, and also delete the branch.', 'Yeah no.', 'Yes, 3.', 'Ok 10:30.', 'Yes 好的 删除.', 'Yes yes okay sure go ahead.']) {
    const id = r.pendingAction.action_id;
    const [, out] = await turn(f, api, words, [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'yes' })] }, { output: [message('Read back again. Go ahead?')] }]);
    const o = toolOutputs(out)[0];
    assert.equal(o.state, 'confirmation_needed', words); assert.equal(o.amended, true);
    assert.equal(f.messages.length, 0, words + ' sends nothing');
  }
  assert.equal(r.pendingAction.words, 'Archive the old photos.\n[Correction] Yes, and also delete the branch.\n[Correction] Yeah no.'
    + '\n[Correction] Yes, 3.\n[Correction] Ok 10:30.\n[Correction] Yes 好的 删除.\n[Correction] Yes yes okay sure go ahead.');
  // A new request in the confirming turn amends too.
  const [, amended] = await turn(f, api, 'Only the ones from 2019.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  assert.equal(toolOutputs(amended)[0].amended, true);
  assert.match(r.pendingAction.words, /\n\[Correction\] Only the ones from 2019\.$/);
  const id = r.pendingAction.action_id;
  const [, cancelled] = await turn(f, api, 'Never mind.', [{ output: [fnCall('pentacle_cancel_action', { action_id: id })] }, { output: [message('Okay, dropped.')] }]);
  assert.equal(toolOutputs(cancelled)[0].sent, false);
  assert.equal(r.pendingAction, null); assert.equal(f.messages.length, 0);
  // After 2 minutes a pending action lapses.
  await turn(f, api, 'Archive the old photos.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  const lapsed = r.pendingAction.action_id; r.pendingAction.expires = Date.now() - 1;
  const [, out] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_confirm_action', { action_id: lapsed, adds_to_action: 'no' })] }, { output: [message('Too late.')] }]);
  assert.equal(toolOutputs(out)[0].error, 'voice_action_confirmation_expired');
  assert.equal(f.messages.length, 0);
});

test('Wave 2l: a misheard turn keeps the read-back window', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start();
  await turn(f, api, 'Water the plants at six.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  api.sttPlan['garbled'] = { status: 503 };
  f.say('garbled');
  await until(() => api.tts.some(text => /Please say it again/.test(text)), 'repeat request'); await f.idle();
  await f.confirm();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /\nWater the plants at six\.\n\[Operator confirmed: Yes\.\]\n/);
});

// ---- (e) holding line ----------------------------------------------------
test('Wave 2l: a holding line is spoken before a lookup result, once, bounded, and never with an action', async t => {
  const api = await fakeOpenAI(t);
  const f = fixture(t, { api, memory: workspace(t, { work: 0, notes: [['pref_tea', 'Tea preference', 'Green tea.']] }) });
  await f.start();
  await turn(f, api, 'What tea do I like?', [
    { output: [message('Let me look that up.'), fnCall('pentacle_memory_search', { query: 'tea' })] },
    { output: [message('One more second.'), fnCall('pentacle_memory_read', { doc_id: 'pref_tea' })] },
    { output: [message('Green tea.')] }]);
  await until(() => api.tts.includes('Green tea.'), 'answer');
  assert.ok(api.tts.indexOf('Let me look that up.') >= 0 && api.tts.indexOf('Let me look that up.') < api.tts.indexOf('Green tea.'));
  assert.ok(!api.tts.includes('One more second.'), 'once per turn');
  const [next] = await turn(f, api, 'Thanks.', [{ output: [message('Any time.')] }]);
  assert.ok(historyOf(next).conversation.some(line => /Let me look that up\./.test(line.text)), 'recorded in history');
  await turn(f, api, 'What else do I like?', [
    { output: [message('L'.repeat(121)), fnCall('pentacle_memory_search', { query: 'tea' })] }, { output: [message('Just tea.')] }]);
  assert.ok(!api.tts.includes('L'.repeat(121)), 'over 120 characters is not spoken');
  await turn(f, api, 'Tell it to buy tea.', [
    { output: [message('Sending that now.'), fnCall('pentacle_request')] }, { output: [message('Buy tea, go ahead?')] }]);
  assert.ok(!api.tts.includes('Sending that now.'), 'never with an action');
});

// ---- (f) backchannels ----------------------------------------------------
async function playing(f, api, text = 'Here is a long answer about the garden shed and the timber.') {
  f.link().playbackDelay = 1500;
  api.script.push({ output: [message(text)] });
  f.say('Tell me about the shed.');
  const p = f.runtime().pipeline;
  await until(() => p.speaker.speaking() && !p.conversing, 'reply playing');
  return p;
}

test('Wave 2l: a backchannel during playback is dropped; real speech interrupts; when idle it is a turn', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start();
  const p = await playing(f, api);
  const clears = f.link().clears.length, rounds = api.responses.length, stt = api.stt.length;
  f.say('Mhm.');
  await until(() => api.stt.length === stt + 1, 'classified'); await sleep(50);
  assert.equal(f.link().clears.length, clears, 'playback continues');
  assert.equal(api.responses.length, rounds, 'no turn');
  assert.ok(p.speaker.speaking());
  // A short non-backchannel interrupts once transcribed, as one turn, one STT call.
  api.script.push({ output: [message('Stopped.')] });
  f.say('Stop.');
  await until(() => api.responses.length === rounds + 1, 'a turn'); await f.idle();
  assert.ok(f.link().clears.length > clears, 'interrupted');
  assert.equal(api.stt.length, stt + 2, 'one STT call for the held utterance');
  // Long speech interrupts without waiting for a transcript.
  await playing(f, api);
  const before = f.link().clears.length;
  api.script.push({ output: [message('Sure.')] });
  const id = f.say('I want to add something about the roof', { stop: false });
  await until(() => f.link().clears.length > before, 'interrupted after 700 ms');
  f.stopped(id); await until(() => api.tts.includes('Sure.'), 'turn'); await f.idle();
  // Idle: a backchannel is a normal turn.
  const idleRounds = api.responses.length;
  api.script.push({ output: [message('Anything else?')] });
  f.say('Okay.');
  await until(() => api.responses.length === idleRounds + 1, 'idle backchannel is a turn'); await f.idle();
});

test('Wave 2l: a yes over a read-back, an ask or a pending action is a turn; an STT failure while held promotes', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start();
  // Over an item that asks something.
  await playing(f, api, 'The shed is planned. Do you want the cedar?');
  let rounds = api.responses.length;
  api.script.push({ output: [message('Cedar it is.')] });
  f.say('Yeah.');
  await until(() => api.responses.length === rounds + 1, 'yes over a question is a turn'); await f.idle();
  // Over an "It asks:" reading item.
  await playing(f, api, 'Pentacle replied. It asks: pick a colour.');
  rounds = api.responses.length;
  api.script.push({ output: [message('Noted.')] });
  f.say('Yeah.');
  await until(() => api.responses.length === rounds + 1, 'yes over an ask is a turn'); await f.idle();
  // While an action is pending: a yes over its read-back.
  const r = f.runtime();
  api.script.push({ output: [fnCall('pentacle_request')] }, { output: [message('I will ask it to order the timber for the shed now.')] });
  f.say('Order the timber.');
  await until(() => r.pendingAction && r.pipeline.speaker.speaking() && !r.pipeline.conversing, 'read-back playing');
  rounds = api.responses.length;
  api.script.push(() => ({ output: [fnCall('pentacle_confirm_action', { action_id: r.pendingAction?.action_id || 'none', adds_to_action: 'no' })] }), { output: [message('Sent.')] });
  f.say('Yes.');
  await until(() => f.messages.length === 1, 'a yes while pending confirms'); await f.idle();
  // An STT failure while held promotes to the normal handling.
  await playing(f, api);
  const clears = f.link().clears.length;
  api.sttPlan['Uh.'] = { status: 503 };
  f.say('Uh.');
  await until(() => f.link().clears.length > clears, 'promoted and interrupted');
});

test('Wave 2l: a decision read-back still interrupts at once', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  f.questions([{ question_id: 'q1', state: 'open', producer_stream_id: 'home:worker', producer_generation: 'g1',
    envelope: { title: 'Paint?', body: 'Paint the shed green?', response_mode: 'free_text', options: [] } }]);
  await f.start(); const r = f.runtime();
  f.link().playbackDelay = 1500;
  api.script.push({ output: [fnCall('pentacle_present_decision', { question_id: 'q1' })] });
  f.say('What do you need?');
  await until(() => r.decision?.state === 'presenting' && r.pipeline.speaker.speaking(), 'reading the question');
  const clears = f.link().clears.length;
  api.script.push({ output: [message('Okay.')] });
  f.say('Mhm.');
  await until(() => f.link().clears.length > clears, 'interrupts at once');
  assert.ok(!r.pipeline.hold, 'never held');
});

// ---- (g) repair: reading items are in the conversation history -----------
test('Wave 2l: spoken reading items are recorded in the conversation history', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start();
  await turn(f, api, 'Check the shed quote.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  await f.confirm();
  const request = f.store.list('request')[0];
  await until(() => request.message_id || f.store.list('request')[0].message_id, 'sent');
  f.service.onDaemonFrame({ type: 'chat.event', stream_id: 'home:assistant', kind: 'ASSIST_TEXT', message_id: 'publication:shed',
    reply_to_message_id: f.store.list('request')[0].message_id, publish_kind: 'prose', text: 'The quote is 400 pounds.', raw: { assistant_composite: true } });
  await until(() => api.tts.some(text => /400 pounds/.test(text)), 'reading'); await f.idle();
  const [next] = await turn(f, api, 'Huh?', [{ output: [message('The quote is 400 pounds.')] }]);
  assert.ok(historyOf(next).conversation.some(line => /400 pounds/.test(line.text)), 'what was read is in the history');
});
