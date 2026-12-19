'use strict';
// Wave 2q: an offline host makes the seat offline in status, and a read-back
// for the assistant says when it is not running. The warning never changes
// what is sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const { until, fnCall, message, fakeOpenAI, fixture } = require('./support/voice_fixture');
const { INSTRUCTIONS } = require('../server/speech/conversation');

const toolOutputs = request => request.input.filter(item => item.type === 'function_call_output').map(item => JSON.parse(item.output));
async function turn(f, api, speech, steps) {
  const before = api.responses.length;
  api.script.push(...steps);
  f.say(speech);
  await until(() => api.responses.length === before + steps.length, 'rounds'); await f.idle();
  return api.responses.slice(before);
}
const COMPOSITE = { stream_id: 'home:assistant', session_kind: 'assistant_composite', status: 'open', session_name: 'assistant', display_name: 'Zorb' };
const SEAT = { stream_id: 'home:v2-seat', session_name: 'v2-seat', status: 'open', role: 'assistant', pane_status: 'pane_alive', online: true, host_status: 'online' };
function withDaemon({ sessions = [COMPOSITE, SEAT], binding = { stream_id: 'home:v2-seat', generation: 'g1' }, hangMs = 0 } = {}) {
  let current = sessions, bound = binding; const counts = { reads: 0 };
  return {
    counts,
    set: (s, b) => { if (s) current = s; if (b !== undefined) bound = b; },
    chat: {
      snapshot: () => ({ sessions: current, work_lanes: { lanes: [] } }),
      sendCommand: async payload => {
        if (payload.type === 'assistant.binding') {
          counts.reads++;
          if (hangMs) await new Promise(resolve => setTimeout(resolve, hangMs));
          if (bound instanceof Error) throw bound;
          return { type: 'assistant.binding.ok', composite_stream_id: 'home:assistant', ...bound };
        }
        return { type: 'ok' };
      },
    },
  };
}

test('Wave 2q Q1: an offline or degraded host makes the seat offline', async t => {
  const api = await fakeOpenAI(t); const d = withDaemon(); const f = fixture(t, { api, chat: d.chat });
  await f.start(); const r = f.runtime(); r.lastControl = Date.now();
  const seat = async row => { d.set([COMPOSITE, row]); return (await f.service.runTool(r, {}, 'pentacle_status', {})).assistant.seat; };
  assert.equal(await seat(SEAT), 'running');
  assert.equal(await seat({ ...SEAT, online: false }), 'offline');
  assert.equal(await seat({ ...SEAT, host_status: 'offline' }), 'offline');
  assert.equal(await seat({ ...SEAT, host_status: 'degraded' }), 'offline');
  assert.equal(await seat({ ...SEAT, online: undefined, host_status: undefined }), 'running', 'absent fields are not proof');
});

test('Wave 2q Q2: a request read-back warns when the seat is offline or restoring', async t => {
  for (const [label, sessions, binding, state] of [
    ['offline', [COMPOSITE, { ...SEAT, online: false }], undefined, 'offline'],
    ['restoring', [COMPOSITE], { stream_id: 'home:v2-seat', generation: 'g1', restore: { state: 'spawning' } }, 'restoring'],
  ]) {
    const api = await fakeOpenAI(t); const d = withDaemon({ sessions, ...(binding ? { binding } : {}) });
    const f = fixture(t, { api, chat: d.chat });
    await f.start(); const r = f.runtime();
    const [, out] = await turn(f, api, 'Ask Zorb to start the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Zorb is offline; it waits. Go ahead?')] }]);
    const result = toolOutputs(out)[0];
    assert.equal(result.state, 'confirmation_needed', label);
    assert.equal(result.assistant_seat, state, label);
    assert.match(result.instruction, /^Nothing was sent\./, label + ': the original instruction stays first');
    assert.match(result.instruction, new RegExp('not running right now \\(' + state + '\\)\\. Say so in the read-back: the message may not reach it until it is back, and you will report what happens\\.$'), label);
    assert.doesNotMatch(result.instruction, /waits until/, label + ': no delivery promise');
    const id = r.pendingAction.action_id;
    await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_confirm_action', { action_id: id, adds_to_action: 'no' })] }, { output: [message('Sent.')] }]);
    assert.equal(f.messages.length, 1, label + ': still sent on yes');
  }
});

test('Wave 2q Q2: a running seat adds nothing; a hung binding read adds nothing within about 1 s', async t => {
  let api = await fakeOpenAI(t); let d = withDaemon(); let f = fixture(t, { api, chat: d.chat });
  await f.start();
  let [, out] = await turn(f, api, 'Ask Zorb to start the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  let result = toolOutputs(out)[0];
  assert.equal(result.assistant_seat, undefined);
  assert.equal(result.instruction, 'Nothing was sent. Say briefly what you will send and ask whether to go ahead.');
  assert.equal(d.counts.reads, 1, 'the seat was checked');
  api = await fakeOpenAI(t); d = withDaemon({ sessions: [COMPOSITE, { ...SEAT, online: false }], hangMs: 5000 }); f = fixture(t, { api, chat: d.chat });
  await f.start();
  const started = Date.now();
  [, out] = await turn(f, api, 'Ask Zorb to start the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  result = toolOutputs(out)[0];
  assert.equal(result.assistant_seat, undefined, 'unknown adds nothing');
  assert.ok(Date.now() - started < 2500, 'bounded at about 1 s, not the 3 s status bound');
});

test('Wave 2q Q2: no read-back means no seat read; instructions name the field', async t => {
  const api = await fakeOpenAI(t); const d = withDaemon({ sessions: [COMPOSITE, { ...SEAT, online: false }] }); const f = fixture(t, { api, chat: d.chat });
  await f.start();
  const [, out] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Nothing to confirm.')] }]);
  assert.equal(toolOutputs(out)[0].error, 'voice_nothing_to_confirm');
  assert.equal(d.counts.reads, 0, 'no read-back, no seat read');
  assert.match(INSTRUCTIONS, /assistant_seat/);
});

test('Wave 2q Q2: a disconnected backend adds nothing at once, with no binding read', async t => {
  const api = await fakeOpenAI(t); const d = withDaemon({ sessions: [COMPOSITE, { ...SEAT, online: false }], hangMs: 3000 });
  const f = fixture(t, { api, chat: d.chat });
  await f.start();
  f.chat.connected = false;
  const started = Date.now();
  const [, out] = await turn(f, api, 'Ask Zorb to start the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  assert.equal(toolOutputs(out)[0].assistant_seat, undefined);
  assert.equal(d.counts.reads, 0);
  assert.ok(Date.now() - started < 1500, 'no wait');
});

test('Wave 2q Q2: an amendment reuses the seat state without another binding read', async t => {
  const api = await fakeOpenAI(t); const d = withDaemon({ sessions: [COMPOSITE, { ...SEAT, online: false }] });
  const f = fixture(t, { api, chat: d.chat });
  await f.start();
  await turn(f, api, 'Ask Zorb to start the agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  assert.equal(d.counts.reads, 1);
  const [, out] = await turn(f, api, 'Make it only the coding agents.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Go ahead?')] }]);
  const result = toolOutputs(out)[0];
  assert.equal(result.amended, true);
  assert.equal(result.assistant_seat, 'offline', 'the warning carries over');
  assert.equal(d.counts.reads, 1, 'no second read');
});

test('Wave 2q Q2: a misrouted yes while a decision waits gets no seat warning and no binding read', async t => {
  const api = await fakeOpenAI(t);
  const f = fixture(t, { api });
  // Decisions need the fixture's own chat; add the assistant rows and binding to it.
  const d = { counts: { reads: 0 } };
  const baseSnapshot = f.chat.snapshot.bind(f.chat); const baseSend = f.chat.sendCommand.bind(f.chat);
  f.chat.snapshot = options => { const snap = baseSnapshot(options); return { ...snap, sessions: [...(snap.sessions || []), COMPOSITE, { ...SEAT, online: false }] }; };
  f.chat.sendCommand = async (payload, ...rest) => {
    if (payload.type !== 'assistant.binding') return baseSend(payload, ...rest);
    d.counts.reads++;
    return { type: 'assistant.binding.ok', composite_stream_id: 'home:assistant', stream_id: 'home:v2-seat', generation: 'g1' };
  };
  f.questions([{ question_id: 'q1', state: 'open', producer_stream_id: 'home:worker', producer_generation: 'g1',
    envelope: { title: 'Read query?', body: 'Allow this read-only query once?', response_mode: 'free_text', options: [] } }]);
  api.script.push({ output: [fnCall('pentacle_present_decision', { question_id: 'q1' })] });
  await f.start(); const r = f.runtime();
  f.say('What decision do you need?');
  await until(() => r.decision?.readback_finished === true, 'armed'); await f.idle();
  await turn(f, api, 'Yes, allow it.', [{ output: [fnCall('pentacle_answer_decision', { decision_id: r.decision.decision_id })] }, { output: [message('Go ahead?')] }]);
  const reads = d.counts.reads;
  const [, out] = await turn(f, api, 'Yes.', [{ output: [fnCall('pentacle_request')] }, { output: [message('Use confirm.')] }]);
  const result = toolOutputs(out)[0];
  assert.equal(result.error, 'voice_use_confirm_action');
  assert.equal(result.assistant_seat, undefined);
  assert.equal(d.counts.reads, reads, 'no binding read for an error');
});
