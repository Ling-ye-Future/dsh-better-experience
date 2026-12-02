import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { automationStartInput, makeAutomationStartTool, startAutomation } from '../src/automation-start.js';
import { CHECKPOINT_KIND, checkpointDefinition, findCheckpointInsertion } from '../src/checkpoint.js';
import { clearLocatedCheckpointFlash, locateConversationCheckpoint } from '../src/checkpoint-navigation.js';
import { DebateEngine } from '../src/debate-engine.js';

const location = { kind: 'session' };
const recv = (id, mode, kind = 'patrol') => ({ id, source: { kind: mode === 'inject' ? 'plugin:automation' : 'user',
  [CHECKPOINT_KIND]: { debateId: 'one-task', round: 1, kind, mode, excerpt: 'No evidence yet' } } });
const enqueue = (msg, seq, target = 'next-step') => ({ type: 'agent/inbox/spliced', data: { target, inserted: [msg] }, seq, time: 1000 });

test('Chat node retains exact delivery identity through queue admission and cold history', () => {
  const injected = recv('quiet-1', 'inject');
  const queued = recv('queued-1', 'followup');
  const first = enqueue(queued, 13, 'next-turn');
  const second = enqueue(injected, 15);
  const admitted = { type: 'user/message', seq: 25, time: 2000, surfaceOp: 'append', data: queued };
  assert.equal(findCheckpointInsertion([first, second, admitted], 'queued-1'), first);
  assert.notEqual(checkpointDefinition.match(first).id, checkpointDefinition.match(second).id);
  assert.deepEqual(checkpointDefinition.match(first), checkpointDefinition.match(admitted));
  const state = checkpointDefinition.start({}, { event: first, location });
  const next = checkpointDefinition.update({ state }, { event: admitted, location });
  assert.equal(state.queued, true);
  assert.equal(next.queued, false);
  assert.equal(next.excerpt, '');
  assert.equal(checkpointDefinition.buildViewNode({ key: 'same-key', id: queued.id, state: next }).anchorSeq, 13);
  const cold = checkpointDefinition.start({}, { event: admitted, location });
  assert.equal(cold.id, state.id);
  const quiet = checkpointDefinition.start({}, { event: second, location });
  assert.equal(quiet.mode, 'inject');
  assert.equal(quiet.excerpt, 'No evidence yet');
  assert.equal(checkpointDefinition.match(enqueue({ id: 'normal', source: { kind: 'user' } }, 17)), null);
  assert.equal(checkpointDefinition.match({ ...admitted, surfaceOp: { op: 'replace' } }), null);
});

const target = (id, sessionId, extra = []) => {
  const attrs = new Map([['data-dad-checkpoint-id', id], ['data-dad-checkpoint-session', sessionId], ...extra]);
  return { attrs, getAttribute(name) { return attrs.get(name); }, setAttribute(name, value) { attrs.set(name, value); },
    removeAttribute(name) { attrs.delete(name); }, scrollIntoView() { this.scrolled = true; } };
};

test('navigation loads exact seq, verifies session and marker, and never guesses a nearby message', async () => {
  const wrongSession = target('quiet-1', 'other');
  const wrongMessage = target('quiet-2', 'main');
  const exact = target('quiet-1', 'main');
  let markers = [wrongSession, wrongMessage];
  let legacyNodes = [];
  const doc = { querySelector: () => ({ querySelector: () => null,
    querySelectorAll: selector => selector.includes('data-dad') ? markers : selector.includes('data-chat-node-key') ? legacyNodes : [] }) };
  const opened = [];
  const loaded = [];
  const session = { loadThrough: async seq => { loaded.push(seq); markers.push(exact); } };
  const env = { doc, viewedSessionId: 'other', sessions: { binding: id => id === 'main' ? { session } : undefined },
    workspace: { openSession: id => opened.push(id) }, waitFrame: async () => {} };
  try {
    assert.equal(await locateConversationCheckpoint({ sessionId: 'main', messageId: 'quiet-1', eventSeq: 45 }, env), 'located');
    assert.deepEqual(opened, ['main']);
    assert.deepEqual(loaded, [45]);
    assert.equal(exact.attrs.get('data-dad-checkpoint-located'), 'true');
    assert.equal(wrongSession.scrolled || wrongMessage.scrolled, undefined);
    assert.equal(await locateConversationCheckpoint({ sessionId: 'main', anchorMessageId: 'quiet-2' }, env), 'missing');
    assert.equal(await locateConversationCheckpoint({ sessionId: 'main', messageId: 'quiet-1', eventSeq: 45 }, { ...env, doc: null }), 'missing');
    assert.equal(exact.attrs.has('data-dad-checkpoint-located'), false);
    markers = [];
    legacyNodes = [target('', '', [['data-chat-node-key', '13:input-messageold-exact']])];
    assert.equal(await locateConversationCheckpoint({ sessionId: 'main', messageId: 'old-exact' }, { ...env, viewedSessionId: 'main' }), 'located');
    legacyNodes.push(legacyNodes[0]);
    assert.equal(await locateConversationCheckpoint({ sessionId: 'main', messageId: 'old-exact' }, { ...env, viewedSessionId: 'main' }), 'missing');
  } finally { clearLocatedCheckpointFlash(); }
});

test('new navigation supersedes an earlier jump waiting on history', async () => {
  const recent = target('recent', 'main');
  const earlier = target('earlier', 'main');
  let finish;
  const historicalPage = new Promise(resolve => { finish = resolve; });
  const doc = { querySelector: () => ({ querySelector: () => null,
    querySelectorAll: () => [recent, ...(earlier.visible ? [earlier] : [])] }) };
  const env = { doc, viewedSessionId: 'main', waitFrame: async () => {},
    sessions: { binding: () => ({ session: { loadThrough: () => historicalPage } }) } };
  try {
    const waiting = locateConversationCheckpoint({ sessionId: 'main', messageId: 'earlier', eventSeq: 10 }, env);
    assert.equal(await locateConversationCheckpoint({ sessionId: 'main', messageId: 'recent', eventSeq: 70 }, env), 'located');
    earlier.visible = true;
    finish();
    assert.equal(await waiting, 'superseded');
    assert.ok(recent.scrolled);
    assert.equal(earlier.scrolled, undefined);
  } finally { clearLocatedCheckpointFlash(); }
});

test('tool shares startup defaults and rejects child, plan mode, invalid and unconfirmed requests', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dsh-auto-start-'));
  let enabled = true;
  let planning = false;
  let modelInput;
  const events = [{ type: 'turn/start' }, { type: 'user/message', surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '  请 启动自动推进 Bot，目标是完成测试' }] } }];
  const exec = { callId: 'tool-1', agent: { session: { header: { id: 'main', cwd }, snapshotEvents: () => events } } };
  const tool = makeAutomationStartTool({ enabled: () => enabled, planning: () => planning,
    start: args => startAutomation(async input => {
      modelInput = input;
      return { debateId: input.automationStartId, record: { patrol: input.patrol, phase: 'completed',
        participants: input.agentTasks, runImmediately: input.runImmediately } };
    }, args) });
  const run = args => tool.definition.execute(args, exec);
  try {
    const output = await run({ kind: 'bot', goal: ' 完成测试 ', runImmediately: false });
    assert.deepEqual(output, { debateId: modelInput.automationStartId, kind: 'bot', goal: '完成测试',
      maxRuns: 10, runImmediately: false, status: 'armed' });
    assert.equal(modelInput.sessionId, 'main');
    assert.equal(modelInput.patrol.trigger, 'turn_end');
    assert.deepEqual(automationStartInput({ kind: 'patrol', goal: '验证' }),
      { kind: 'patrol', goal: '验证', maxRuns: 15, intervalMinutes: 60, runImmediately: true });
    const bot = () => run({ kind: 'bot', goal: '验证' });
    await assert.rejects(run({ kind: 'bot', goal: '验证', intervalMinutes: 60 }), /only applies/);
    await assert.rejects(run({ kind: 'patrol', goal: '验证', intervalMinutes: 999999 }), /intervalMinutes/);
    await assert.rejects(run({ kind: 'patrol', goal: '验证' }), /direct start request/);
    exec.agent.session.header.origin = 'subagent';
    assert.equal(tool.options.when({ agent: exec.agent }), false);
    await assert.rejects(bot(), /main session/);
    delete exec.agent.session.header.origin;
    planning = true;
    assert.equal(tool.options.when({ agent: exec.agent }), false);
    await assert.rejects(bot(), /plan mode/);
    planning = false;
    enabled = false;
    await assert.rejects(bot(), /disabled/);
    enabled = true;
    events[1].data.source[CHECKPOINT_KIND] = {};
    await assert.rejects(bot(), /direct start request/);
    delete events[1].data.source[CHECKPOINT_KIND];
    for (const text of ['> 启动自动推进 Bot', '启动自动推进 Bot 怎么配置？', '不要启动自动推进 Bot']) {
      events[1].data.content[0].text = text;
      await assert.rejects(bot(), /direct start request/);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('same persisted tool identity does not start another job after host reload', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dsh-auto-replay-'));
  const first = new DebateEngine({ globalDir: path.join(cwd, 'global') });
  const reloaded = new DebateEngine({ globalDir: path.join(cwd, 'global') });
  const request = { sessionId: 'main', cwd, automationStartId: 'debate_auto_test_identity',
    input: { kind: 'bot', goal: '验证', runImmediately: false } };
  try {
    const started = await startAutomation(args => first.startDebate(args), request);
    assert.equal(started.record.runImmediately, false);
    const replay = await startAutomation(args => reloaded.startDebate(args), request);
    assert.equal(replay.reused, true);
    assert.equal(replay.debateId, started.debateId);
    assert.equal(reloaded.patrolRecords.size, 0);
  } finally {
    first.disposeAll(); reloaded.disposeAll();
    await rm(cwd, { recursive: true, force: true });
  }
});
