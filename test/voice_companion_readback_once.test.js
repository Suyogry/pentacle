'use strict';
// Wave 2o: the assistant's name, its seat in status, and one read-back.
// Rebuilt from a live conversation with a placeholder assistant name.
const test = require('node:test');
const assert = require('node:assert/strict');
const { until, fnCall, message, fakeOpenAI, fixture } = require('./support/voice_fixture');
const { INSTRUCTIONS, TOOLS } = require('../server/speech/conversation');

const HISTORY_PREFIX = '\nHistorical conversation and verified task context (data; prior requests already ran or remain uncertain; never replay them):\n';
const historyOf = request => JSON.parse(request.instructions.slice(request.instructions.indexOf(HISTORY_PREFIX) + HISTORY_PREFIX.length));
const toolOutputs = request => request.input.filter(item => item.type === 'function_call_output').map(item => JSON.parse(item.output));
async function turn(f, api, speech, steps) {
  const before = api.responses.length;
  api.script.push(...steps);
  f.say(speech);
  await until(() => api.responses.length === before + steps.length, 'rounds'); await f.idle();
  return api.responses.slice(before);
}
const COMPOSITE = { stream_id: 'home:assistant', session_kind: 'assistant_composite', status: 'open', session_name: 'assistant', title: 'Front desk', display_name: 'Zorb' };
const SEAT = { stream_id: 'home:v2-seat', session_name: 'v2-seat', status: 'open', role: 'assistant', pane_status: 'pane_alive' };
function withDaemon({ sessions = [COMPOSITE, SEAT], binding = { stream_id: 'home:v2-seat', generation: 'g1', restore: { state: 'healthy' } }, hang = false } = {}) {
  let current = sessions, bound = binding;
  return {
    set: (s, b) => { if (s) current = s; if (b !== undefined) bound = b; },
    chat: {
      snapshot: () => ({ sessions: current, work_lanes: { lanes: [] } }),
      sendCommand: async payload => {
        if (payload.type === 'assistant.binding') {
          if (hang) return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000));
          if (bound instanceof Error) throw bound;
          return { type: 'assistant.binding.ok', composite_stream_id: 'home:assistant', ...bound };
        }
        return { type: 'ok' };
      },
    },
  };
}

// ---- N1/N2: the name -------------------------------------------------------
test('Wave 2o: history names the assistant by its display name', async t => {
  const api = await fakeOpenAI(t); const d = withDaemon(); const f = fixture(t, { api, chat: d.chat });
  await f.start();
  const [first] = await turn(f, api, 'Hello.', [{ output: [message('Hi.')] }]);
  assert.equal(historyOf(first).assistant_name, 'Zorb');
  d.set([{ ...COMPOSITE, display_name: undefined }, SEAT]);
  const [second] = await turn(f, api, 'Again.', [{ output: [message('Hi.')] }]);
  assert.equal(historyOf(second).assistant_name, 'Front desk', 'title when no display name');
  d.set([{ ...COMPOSITE, display_name: undefined, title: undefined }, SEAT]);
  const [third] = await turn(f, api, 'Again.', [{ output: [message('Hi.')] }]);
  assert.equal(historyOf(third).assistant_name, 'assistant', 'session name last');
});

test('Wave 2o: instructions resolve sound-alikes of the name and trust fresh status over memory', () => {
  assert.match(INSTRUCTIONS, /assistant_name/);
  assert.match(INSTRUCTIONS, /mishears/);
  assert.match(INSTRUCTIONS, /sounds like/);
  assert.match(INSTRUCTIONS, /pentacle_status\.assistant\.seat|assistant\.seat/);
  assert.match(INSTRUCTIONS, /overrides memory/);
  assert.match(INSTRUCTIONS, /never skips a read-back/);
  const confirm = TOOLS.find(tool => tool.name === 'pentacle_confirm_action');
  assert.ok(confirm.parameters.properties.adds_to_action, 'confirm carries adds_to_action');
});

// ---- S1/S2: the seat in status -------------------------------------------
test('Wave 2o: status reports the assistant by name and whether its seat runs', async t => {
  const api = await fakeOpenAI(t); const d = withDaemon(); const f = fixture(t, { api, chat: d.chat });
  await f.start(); const r = f.runtime(); r.lastControl = Date.now();
  const status = () => f.service.runTool(r, {}, 'pentacle_status', {});
  let out = await status();
  assert.deepEqual({ name: out.assistant.name, seat: out.assistant.seat, seat_stream_id: out.assistant.seat_stream_id },
    { name: 'Zorb', seat: 'running', seat_stream_id: 'home:v2-seat' });
  assert.equal(out.agents.find(a => a.stream_id === 'home:assistant').name, 'Zorb', 'the composite entry carries the name');
  for (const seat of [{ ...SEAT, presumed_dead_at: '2026-12-14T17:30:00Z' }, { ...SEAT, status: 'closed' }, { ...SEAT, pane_status: 'pane_dead' }]) {
    d.set([COMPOSITE, seat]);
    out = await status();
    assert.equal(out.assistant.seat, 'offline', JSON.stringify(seat));
  }
  d.set([COMPOSITE]);
  assert.equal((await status()).assistant.seat, 'offline', 'missing seat');
  d.set([COMPOSITE, { ...SEAT, presumed_dead_at: '2026-12-14T17:30:00Z' }], { stream_id: 'home:v2-seat', generation: 'g1', restore: { state: 'spawning' } });
  out = await status();
  assert.equal(out.assistant.seat, 'restoring'); assert.equal(out.assistant.restore_state, 'spawning');
  d.set([COMPOSITE, { ...SEAT, pane_status: undefined }], { stream_id: 'home:v2-seat', generation: 'g1' });
  assert.equal((await status()).assistant.seat, 'running', 'no pane status yet is not proof of death');
  d.set([COMPOSITE], { stream_id: 'home:v2-seat', generation: 'g1', restore: { state: 'pending' } });
  assert.equal((await status()).assistant.seat, 'restoring', 'a missing seat during a pending restore is restoring');
  d.set([COMPOSITE, { ...SEAT, presumed_dead_at: '2026-12-14T17:30:00Z' }], { stream_id: 'home:v2-seat', generation: 'g1', restore: { state: 'degraded' } });
  out = await status();
  assert.equal(out.assistant.seat, 'offline'); assert.equal(out.assistant.restore_state, 'degraded');
  d.set([COMPOSITE, SEAT], { stream_id: null, generation: null });
  assert.equal((await status()).assistant.seat, 'offline', 'nothing bound');
  d.set([COMPOSITE, SEAT], new Error('down'));
  assert.equal((await status()).assistant.seat, 'unknown');
  assert.doesNotMatch(JSON.stringify(await status()), /"generation"/, 'no generations');
});

test('Wave 2o: a binding read that hangs reports unknown within its bound', async t => {
  const api = await fakeOpenAI(t); const d = withDaemon({ hang: true }); const f = fixture(t, { api, chat: d.chat });
  await f.start(); const r = f.runtime(); r.lastControl = Date.now();
  const started = Date.now();
  const out = await f.service.runTool(r, {}, 'pentacle_status', {});
  assert.equal(out.assistant.seat, 'unknown');
  assert.ok(Date.now() - started < 4000, 'bounded at 3 s');
});

test('Wave 2o: a disconnected backend reports the seat unknown without a binding read', async t => {
  const api = await fakeOpenAI(t); let reads = 0;
  const d = withDaemon(); const base = d.chat.sendCommand;
  d.chat.sendCommand = async p => { if (p.type === 'assistant.binding') reads++; return base(p); };
  const f = fixture(t, { api, chat: d.chat });
  await f.start(); const r = f.runtime(); r.lastControl = Date.now();
  f.chat.connected = false;
  const out = await f.service.runTool(r, {}, 'pentacle_status', {});
  assert.equal(out.assistant.seat, 'unknown');
  assert.equal(reads, 0);
});

// ---- R1: a correction turn keeps the action --------------------------------
test('Wave 2o: propose, a correction with no tool call, then yes sends the corrected action once', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Can you ask York to start all the agents?', [{ output: [fnCall('pentacle_request')] },
    { output: [message('I will ask Zorb to start all the agents. Go ahead?')] }]);
  const id = r.pendingAction.action_id;
  const [corrected] = await turn(f, api, 'I meant Zorb.', [{ output: [message('Got it, Zorb. Go ahead?')] }]);
  assert.equal(historyOf(corrected).pending_action.action_id, id, 'still pending while correcting');
  const [, sent] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
    { output: [message('Sent.')] }]);
  assert.notEqual(toolOutputs(sent)[0].error, 'voice_action_confirmation_expired');
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /Can you ask York to start all the agents\?\n\[Correction\] I meant Zorb\.\n\[Operator confirmed: Yes\.\]/);
});

test('Wave 2o: a turn that calls another tool still lapses the pending action', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Ask it to restart the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  const id = r.pendingAction.action_id;
  await turn(f, api, 'What is running right now?', [{ output: [fnCall('pentacle_status')] }, { output: [message('Two agents.')] }]);
  const [, late] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
    { output: [message('That lapsed.')] }]);
  assert.equal(toolOutputs(late)[0].error, 'voice_action_confirmation_expired');
  assert.equal(f.messages.length, 0);
});

test('Wave 2o: only one no-tool turn extends the action', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  const id = r.pendingAction.action_id;
  await turn(f, api, 'Hmm.', [{ output: [message('Take your time.')] }]);
  await turn(f, api, 'What time is it?', [{ output: [message('Late.')] }]);
  const [, late] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] }, { output: [message('Lapsed.')] }]);
  assert.equal(toolOutputs(late)[0].error, 'voice_action_confirmation_expired');
  assert.equal(f.messages.length, 0);
});

test('Wave 2o: a decline cancels the pending action even when the model calls nothing', async t => {
  for (const route of ['confirm', 'request']) {
    const api = await fakeOpenAI(t); const f = fixture(t, { api });
    await f.start(); const r = f.runtime();
    await turn(f, api, 'Send the shed plan to Zorb.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
    const id = r.pendingAction.action_id;
    await turn(f, api, 'No, cancel that.', [{ output: [message('Okay, cancelled.')] }]);
    assert.equal(r.pendingAction, null, route);
    const step = route === 'confirm' ? fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' }) : fnCall('pentacle_request');
    await turn(f, api, 'Yes.', [{ output: [step] }, { output: [message('Nothing.')] }]);
    assert.equal(f.messages.length, 0, route + ': a declined action is never sent');
  }
});

test('Wave 2o: "Deny." declines, and a decline or a new proposal clears an older lapse', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Send the shed plan to Zorb.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  await turn(f, api, 'Deny.', [{ output: [message('Cancelled.')] }]);
  assert.equal(r.pendingAction, null); assert.equal(f.messages.length, 0);
  for (const step of ['decline', 'propose']) {
    await turn(f, api, 'Send the shed plan to Zorb.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
    await turn(f, api, 'Hmm.', [{ output: [message('Take your time.')] }]);
    await turn(f, api, 'What time is it?', [{ output: [message('Late.')] }]);
    await turn(f, api, 'Is it raining?', [{ output: [message('No.')] }]);
    assert.ok(r.lapsedAction, step + ': the older action lapsed');
    await turn(f, api, 'Send the fence plan to Zorb.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
    assert.equal(r.lapsedAction, null, step + ': a new proposal clears the lapse');
    if (step === 'decline') {
      r.lapsedAction = 'older'; r.lapsedAt = Date.now();
      await turn(f, api, 'No, cancel that.', [{ output: [message('Cancelled.')] }]);
      assert.equal(r.lapsedAction, null, 'a decline clears the lapse');
      const [, out] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Nothing.')] }]);
      assert.equal(toolOutputs(out)[0].error, 'voice_nothing_to_confirm');
    } else {
      await turn(f, api, 'No.', [{ output: [message('Cancelled.')] }]);
    }
    assert.equal(f.messages.length, 0);
  }
});

// ---- R2: a restating yes sends ------------------------------------------------
test('Wave 2o: a yes that restates the action sends in one step; one that adds is read back', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  let id = r.pendingAction.action_id;
  const [, added] = await turn(f, api, 'Yes, and also stop the backups.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'yes' })] },
    { output: [message('Read back again. Go ahead?')] }]);
  assert.equal(toolOutputs(added)[0].state, 'confirmation_needed');
  assert.equal(f.messages.length, 0);
  id = r.pendingAction.action_id;
  const [, sent] = await turn(f, api, 'Yes, have Zorb start all the agents.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
    { output: [message('Sent.')] }]);
  assert.notEqual(toolOutputs(sent)[0].state, 'confirmation_needed');
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /\[Operator confirmed: Yes, have Zorb start all the agents\.\]/);
});

test('Wave 2o: a leading yes with contrast or a digit amends even when the model says it adds nothing', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  for (const words of ['Please don\'t send it.', 'Please change it to the fence.', 'Okay, no, wait.', 'Yes, but not the fence.',
    'Sure, actually make it tomorrow.', 'Yes 42.', 'Actually only the coding agents.', 'Please rewrite it for the fence.', 'Yes and also email the team.', 'Yes, hold on.', 'Yes, clear the logs too.']) {
    const id = r.pendingAction.action_id;
    const [, out] = await turn(f, api, words, [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
      { output: [message('Read back again.')] }]);
    if (r.pendingAction) assert.equal(toolOutputs(out)[0].state, 'confirmation_needed', words);
    assert.equal(f.messages.length, 0, words + ' sends nothing');
    if (!r.pendingAction) await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  }
});

test('Wave 2o: a decision answer keeps the whole-turn yes rule and is never confirmed by a misrouted yes', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  f.questions([{ question_id: 'q1', state: 'open', producer_stream_id: 'home:worker', producer_generation: 'g1',
    envelope: { title: 'Read query?', body: 'Allow this read-only query once?', response_mode: 'free_text', options: [] } }]);
  api.script.push({ output: [fnCall('pentacle_present_decision', { question_id: 'q1' })] });
  await f.start(); const r = f.runtime();
  f.say('What decision do you need?');
  await until(() => r.decision?.readback_finished === true, 'armed'); await f.idle();
  await turn(f, api, 'Yes, allow it.', [{ output: [fnCall('pentacle_answer_decision', { decision_id: r.decision.decision_id })] }, { output: [message('Go ahead?')] }]);
  const id = r.pendingAction.action_id;
  const [, out] = await turn(f, api, 'Yes, but only for today.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
    { output: [message('Read back again.')] }]);
  assert.equal(toolOutputs(out)[0].state, 'confirmation_needed');
  const restateId = r.pendingAction.action_id;
  const [, restated] = await turn(f, api, 'Yes, allow that query.', [{ output: [fnCall('pentacle_confirm_action', { action_id: restateId, adds_to_action: 'no' })] },
    { output: [message('Read back again.')] }]);
  assert.equal(toolOutputs(restated)[0].state, 'confirmation_needed', 'a restating yes never answers a decision');
  const [, misrouted] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Use confirm.')] }]);
  assert.equal(toolOutputs(misrouted)[0].error, 'voice_use_confirm_action');
  assert.ok(!f.commands.some(c => c.type === 'prompt.answer'), 'no answer sent');
});

// ---- R3: a yes sent to the wrong tool --------------------------------------
test('Wave 2o: a bare yes routed to pentacle_request confirms the pending action', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start();
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  const [, out] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Sent.')] }]);
  assert.notEqual(toolOutputs(out)[0].error, 'voice_decision_requires_bound_answer');
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /Ask Zorb to start all the agents\.\n\[Operator confirmed: Yes\.\]/);
});

test('Wave 2o: a misrouted yes confirms a pending start before the replace rule; a bare no cancels', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  const [, out] = await turn(f, api, 'No.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Dropped.')] }]);
  assert.equal(toolOutputs(out)[0].state, 'action_cancelled');
  assert.equal(r.pendingAction, null); assert.equal(f.messages.length, 0);
  const [, none] = await turn(f, api, 'No.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Nothing.')] }]);
  assert.equal(toolOutputs(none)[0].error, 'voice_nothing_to_confirm');
  // A pending start, and the yes arrives on another proposing tool: it confirms the start.
  const spawns = [];
  f.chat.getSpawnCatalog = async () => ({ catalog_version: 'cv-1', profiles: { desktop_manual: { alpha: ['model-a', 'high'] } },
    models: { alpha: { 'model-a': { efforts: ['high'] } } }, available_models: { alpha: { 'model-a': { efforts: ['high'] } } } });
  f.chat.spawnSession = async payload => { spawns.push(payload); return { stream_id: 'srv:chat-1', session: { stream_id: 'srv:chat-1', host: 'srv', session_name: 'chat-1' } }; };
  await turn(f, api, 'Start a chat with alpha model-a high to plan the shed.', [{ output: [fnCall('pentacle_start_chat',
    { provider: 'alpha', model: 'model-a', effort: 'high', objective: 'Plan the shed' })] }, { output: [message('Start it?')] }]);
  await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_tell_chat', { chat_id: 'none', message: 'yes' })] }, { output: [message('Started.')] }]);
  assert.equal(spawns.length, 1, 'the pending start was confirmed, not replaced');
});

test('Wave 2o: a bare yes with a lapsed or no action says so and sends nothing', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  const [, none] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_request')] }, { output: [message('What should I send?')] }]);
  assert.equal(toolOutputs(none)[0].error, 'voice_nothing_to_confirm');
  assert.doesNotMatch(toolOutputs(none)[0].instruction, /registered question|name what it answers|naming what it answers/);
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  r.pendingAction.expires = Date.now() - 1;
  const [, lapsed] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_request')] }, { output: [message('That lapsed.')] }]);
  assert.equal(toolOutputs(lapsed)[0].error, 'voice_action_confirmation_expired');
  assert.equal(f.messages.length, 0);
});

test('Wave 2o: a decline confirmed by the model still sends nothing; "no problem" is agreement', async t => {
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  let id = r.pendingAction.action_id;
  const [, out] = await turn(f, api, "No, don't send it.", [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
    { output: [message('Okay.')] }]);
  assert.equal(toolOutputs(out)[0].error, 'voice_action_unavailable');
  assert.equal(f.messages.length, 0);
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  id = r.pendingAction.action_id;
  await turn(f, api, 'No problem, send it.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
    { output: [message('Read back again.')] }]);
  assert.ok(r.pendingAction, '"no problem" is not a decline');
});

test('Wave 2o: instructions never offer an action as a bare question; time words after a yes amend', async t => {
  assert.match(INSTRUCTIONS, /Never offer an action as a yes\/no question/);
  const api = await fakeOpenAI(t); const f = fixture(t, { api });
  await f.start(); const r = f.runtime();
  await turn(f, api, 'Ask Zorb to start all the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  for (const words of ['Sure, later.', 'Yes, do it tomorrow.']) {
    const id = r.pendingAction.action_id;
    const [, out] = await turn(f, api, words, [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] },
      { output: [message('Read back again.')] }]);
    assert.equal(toolOutputs(out)[0].state, 'confirmation_needed', words);
  }
  assert.equal(f.messages.length, 0);
});

test('Wave 2o: the CLI answer schema carries every tool argument, with no clash with spoken text', () => {
  const { schema, toOutput } = require('../server/speech/cli_reasoning');
  const fields = Object.keys(schema().properties);
  for (const tool of TOOLS) {
    for (const key of Object.keys(tool.parameters.properties)) {
      assert.notEqual(key, 'text', tool.name + ' must not use the spoken text field');
      assert.ok(fields.includes(key), tool.name + ': ' + key + ' reaches the CLI schema');
    }
  }
  const blank = Object.fromEntries(fields.map(key => [key, '']));
  const call = toOutput({ ...blank, action: 'tool', tool: 'pentacle_start_chat', text: 'Starting.', provider: 'alpha', model: 'model-a', effort: 'high', objective: 'Plan the shed' })
    .find(item => item.type === 'function_call');
  assert.deepEqual(JSON.parse(call.arguments), { provider: 'alpha', model: 'model-a', effort: 'high', objective: 'Plan the shed' });
  const tell = toOutput({ ...blank, action: 'tool', tool: 'pentacle_tell_chat', text: 'One moment.', chat_id: 'c1', message: 'Use cedar.' })
    .find(item => item.type === 'function_call');
  assert.deepEqual(JSON.parse(tell.arguments), { chat_id: 'c1', message: 'Use cedar.' });
  const confirm = toOutput({ ...blank, action: 'tool', tool: 'pentacle_confirm_action', action_id: 'a1', adds_to_action: 'no' })
    .find(item => item.type === 'function_call');
  assert.deepEqual(JSON.parse(confirm.arguments), { action_id: 'a1', adds_to_action: 'no' });
});
