/**
 * Policy tests: event mapping, filtering, suppression, priority, turn tracking,
 * and bounds — driven with the REAL payload shapes the harness produces.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  NoticePolicy,
  TurnTracker,
  eventTurn,
  isSubagentSession,
  sessionIdOf,
  sessionTitleOf,
  titleFromEvent,
  turnEndBody,
  turnEndKind,
  turnKey,
} from '../lib/policy.js'

/** Build a session stub shaped like the durable session object. */
const session = (id, title, origin) => ({ header: { id, title, ...(origin ? { origin } : {}) } })

/** The real `goal/change` payload, exactly as the goal service constructs it. */
const goalChange = (operation, phase = 'complete') => ({
  kind: 'goal/change',
  version: 1,
  operation,
  goal: { id: 'goal-1', phase, revision: 2, objective: 'x', maxGoalRounds: 256 },
  roundsStarted: 1,
  createdAt: 1000,
  updatedAt: 2000,
})

test('a real goal/change payload carries no turn', () => {
  // This is the fact the whole turn-tracking design exists for.
  const payload = goalChange('complete')
  assert.equal('turn' in payload, false)
  assert.equal(eventTurn({ type: 'goal/change', data: payload }), undefined)
})

test('isSubagentSession excludes subagent origin and child sessions with parentSession/parentSessionId', () => {
  assert.equal(isSubagentSession(session('a', 'A', 'subagent')), true)
  assert.equal(isSubagentSession(session('a', 'A')), false)
  assert.equal(isSubagentSession({ header: { id: 'a', parentSession: 'p' } }), true)
  assert.equal(isSubagentSession({ header: { id: 'a', parentSessionId: 'p' } }), true)
  assert.equal(isSubagentSession({ header: { id: 'a', kind: 'subagent' } }), true)
  assert.equal(isSubagentSession(undefined), false)
})

test('session header readers tolerate malformed headers', () => {
  assert.equal(sessionIdOf({ header: { id: '' } }), undefined)
  assert.equal(sessionIdOf({}), undefined)
  assert.equal(sessionIdOf(null), undefined)
  assert.equal(sessionTitleOf({ header: { title: '  良好标题  ' } }), '良好标题')
  assert.equal(sessionTitleOf({ header: { title: '   ' } }), undefined)
  assert.equal(sessionTitleOf(undefined), undefined)
})

test('eventTurn reads the turn every turn-bearing event states', () => {
  assert.equal(eventTurn({ type: 'turn/start', data: { turn: 3 } }), 3)
  assert.equal(eventTurn({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } }), 4)
  assert.equal(eventTurn({ type: 'tool/call', data: { turn: 2, name: 'x' } }), 2)
  // A non-integer or absent turn is not a usable turn.
  assert.equal(eventTurn({ type: 'turn/end', data: { turn: '4' } }), undefined)
  assert.equal(eventTurn({ type: 'turn/end', data: { turn: 1.5 } }), undefined)
  assert.equal(eventTurn({ type: 'goal/change', data: goalChange('complete') }), undefined)
})

test('TurnTracker follows turn/start and is bounded', () => {
  let now = 0
  const tracker = new TurnTracker({ now: () => now, ttlMs: 1000, maxEntries: 2 })
  assert.equal(tracker.observe('s1', { type: 'turn/start', data: { turn: 7 } }), 7)
  assert.equal(tracker.current('s1'), 7)
  // An event with no turn leaves the tracked value alone.
  assert.equal(tracker.observe('s1', { type: 'goal/change', data: goalChange('complete') }), undefined)
  assert.equal(tracker.current('s1'), 7)

  tracker.observe('s2', { type: 'turn/start', data: { turn: 1 } })
  tracker.observe('s3', { type: 'turn/start', data: { turn: 1 } })
  assert.equal(tracker.size, 2, 'capacity evicts the oldest session')

  // TTL expiry forgets a stale session.
  tracker.observe('s4', { type: 'turn/start', data: { turn: 9 } })
  now = 100_000
  assert.equal(tracker.current('s4'), 9, 'still readable before a sweep')
  tracker.observe('s5', { type: 'turn/start', data: { turn: 1 } })
  assert.equal(tracker.current('s4'), undefined, 'the sweep dropped the stale entry')

  tracker.forget('s5')
  assert.equal(tracker.current('s5'), undefined)
  tracker.clear()
  assert.equal(tracker.size, 0)
})

test('titleFromEvent reads only a session/title payload', () => {
  assert.equal(titleFromEvent({ type: 'session/title', data: { title: ' 命名 ', messageSeqs: [], source: 'user' } }), '命名')
  assert.equal(titleFromEvent({ type: 'session/title', data: { title: '  ' } }), undefined)
  assert.equal(titleFromEvent({ type: 'turn/end', data: { title: 'x' } }), undefined)
})

test('turnEndKind classifies abnormal reasons as errors', () => {
  for (const kind of ['error', 'blocked', 'max-tokens', 'aborted']) {
    assert.equal(turnEndKind({ kind }), 'error', `${kind} must be an error`)
  }
  for (const kind of ['completed', undefined, 'unknown-kind']) {
    assert.equal(turnEndKind({ kind }), 'turn', `${String(kind)} must be a normal turn`)
  }
})

test('turnEndBody never renders error detail', () => {
  // The reason carries a structured failure; the body must stay a fixed phrase.
  const reason = { kind: 'error', error: { message: 'SECRET-TOKEN-abc123', code: 'X' } }
  const body = turnEndBody(reason)
  assert.equal(body, '回合异常结束')
  assert.ok(!JSON.stringify(body).includes('SECRET-TOKEN'))
})

test('turnKey refuses anything that cannot identify a turn', () => {
  assert.equal(turnKey('s1', 0), 's1#0')
  assert.equal(turnKey('', 1), undefined)
  assert.equal(turnKey('s1', -1), undefined)
  assert.equal(turnKey('s1', 1.5), undefined)
  assert.equal(turnKey(undefined, 1), undefined)
})

test('ask notifies immediately and suppresses the following completion', () => {
  const policy = new NoticePolicy()
  const ask = policy.noteAsk('s1', 3, '标题')
  assert.equal(ask.kind, 'ask')
  assert.equal(ask.body, '模型正在等待你的回答')
  assert.equal(ask.title, '标题')
  // The ordinary completion for the same turn is suppressed.
  assert.equal(policy.noteTurnEnd('s1', 3, { kind: 'completed' }, '标题'), undefined)
  assert.equal(policy.noteGoalComplete('s1', 3, '标题'), undefined)
})

test('a final error after an ask is still reported', () => {
  const policy = new NoticePolicy()
  policy.noteAsk('s1', 3, '标题')
  const error = policy.noteTurnEnd('s1', 3, { kind: 'error' }, '标题')
  assert.ok(error, 'the final error must not be suppressed by the ask')
  assert.equal(error.kind, 'error')
})

test('priority without an ask is error > goal > turn', () => {
  // goal then turn: the turn completion is lower priority and suppressed.
  const a = new NoticePolicy()
  assert.equal(a.noteGoalComplete('s1', 1, 'T').kind, 'goal')
  assert.equal(a.noteTurnEnd('s1', 1, { kind: 'completed' }, 'T'), undefined)

  // turn then goal: the goal is strictly better and is emitted.
  const b = new NoticePolicy()
  assert.equal(b.noteTurnEnd('s1', 1, { kind: 'completed' }, 'T').kind, 'turn')
  assert.equal(b.noteGoalComplete('s1', 1, 'T').kind, 'goal')

  // an error always wins and is never downgraded by a later completion.
  const c = new NoticePolicy()
  assert.equal(c.noteTurnEnd('s1', 1, { kind: 'aborted' }, 'T').kind, 'error')
  assert.equal(c.noteGoalComplete('s1', 1, 'T'), undefined)
})

test('a goal completion suppresses the turn/end behind it on the same key', () => {
  // The real sequence: goal complete arrives, then the turn ends normally.
  const policy = new NoticePolicy()
  assert.equal(policy.noteGoalComplete('s1', 5, 'T').kind, 'goal')
  assert.equal(policy.noteTurnEnd('s1', 5, { kind: 'completed' }, 'T'), undefined)
})

test('a turn/end after a terminal error still reports nothing further', () => {
  const policy = new NoticePolicy()
  assert.equal(policy.noteTurnEnd('s1', 5, { kind: 'error' }, 'T').kind, 'error')
  assert.equal(policy.noteTurnEnd('s1', 5, { kind: 'completed' }, 'T'), undefined)
  assert.equal(policy.noteGoalComplete('s1', 5, 'T'), undefined)
})

test('the terminal guard reports a failed turn', () => {
  const policy = new NoticePolicy()
  assert.equal(policy.isTerminal('s1', 5), false)
  policy.noteTurnEnd('s1', 5, { kind: 'error' }, 'T')
  assert.equal(policy.isTerminal('s1', 5), true)
  // Another session or turn is unaffected.
  assert.equal(policy.isTerminal('s2', 5), false)
  assert.equal(policy.isTerminal('s1', 6), false)
})

test('different sessions and turns are independent', () => {
  const policy = new NoticePolicy()
  assert.equal(policy.noteAsk('s1', 1, 'A').kind, 'ask')
  // A different session is untouched by s1's ask.
  assert.equal(policy.noteTurnEnd('s2', 1, { kind: 'completed' }, 'B').kind, 'turn')
  // A different turn in the same session is untouched.
  assert.equal(policy.noteTurnEnd('s1', 2, { kind: 'completed' }, 'A').kind, 'turn')
})

test('task board execution sessions suppress their own turn and goal notices', () => {
  const policy = new NoticePolicy()
  policy.setBoardSessions(['board-session'])
  assert.equal(policy.isBoardSession('board-session'), true)
  assert.equal(policy.isBoardSession('other'), false)
  assert.equal(policy.isBoardSession(undefined), false)
  // Replacing the set drops the old exclusion.
  policy.setBoardSessions([])
  assert.equal(policy.isBoardSession('board-session'), false)
})

test('governance of unidentifiable turns never notifies', () => {
  const policy = new NoticePolicy()
  assert.equal(policy.noteAsk('', 1, 'T'), undefined)
  assert.equal(policy.noteAsk('s1', -1, 'T'), undefined)
  assert.equal(policy.noteAsk('s1', 1.5, 'T'), undefined)
  assert.equal(policy.noteGoalComplete(undefined, 1, 'T'), undefined)
  assert.equal(policy.noteTurnEnd('s1', undefined, { kind: 'completed' }, 'T'), undefined)
})

test('the policy carries session titles learned from session/title', () => {
  const policy = new NoticePolicy()
  policy.setTitle('s1', '  重要会话  ')
  assert.equal(policy.titleOf('s1', {}), '重要会话')
  // A malformed title is refused rather than stored.
  policy.setTitle('s2', '   ')
  assert.equal(policy.titleOf('s2', undefined), undefined)
  // A title carried on the session object itself is the fallback.
  assert.equal(policy.titleOf('s3', session('s3', '来自会话')), '来自会话')
})

test('execution settlement maps outcomes to card-level notices', () => {
  const policy = new NoticePolicy()
  const ok = policy.noteExecutionSettled('succeeded', 't1', '卡片')
  assert.equal(ok.kind, 'task')
  assert.equal(ok.body, '任务执行成功')
  assert.equal(ok.taskId, 't1')

  const failed = policy.noteExecutionSettled('failed', 't2', '卡片')
  assert.equal(failed.kind, 'error')
  assert.equal(failed.body, '任务执行失败')

  // cancelled is grouped with failed: the queued work did not complete.
  const cancelled = policy.noteExecutionSettled('cancelled', 't3', '卡片')
  assert.equal(cancelled.kind, 'error')
  assert.equal(cancelled.body, '任务已取消')
})

test('TTL expiry re-enables a suppressed completion', () => {
  let now = 0
  const policy = new NoticePolicy({ now: () => now, ttlMs: 1000 })
  policy.noteAsk('s1', 1, 'T')
  assert.equal(policy.noteTurnEnd('s1', 1, { kind: 'completed' }, 'T'), undefined)
  now = 2000 // past the TTL: the ask claim is swept
  assert.equal(policy.noteTurnEnd('s1', 1, { kind: 'completed' }, 'T').kind, 'turn')
})

test('capacity bounds the memories against unbounded growth', () => {
  const policy = new NoticePolicy({ maxEntries: 4, ttlMs: 60_000 })
  for (let turn = 0; turn < 100; turn++) policy.noteAsk('s1', turn, 'T')
  // Oldest asks are evicted, so an early turn is no longer suppressed.
  assert.equal(policy.noteTurnEnd('s1', 0, { kind: 'completed' }, 'T').kind, 'turn')
  // The most recent ask is still honoured.
  assert.equal(policy.noteTurnEnd('s1', 99, { kind: 'completed' }, 'T'), undefined)
})

test('a settled error turn releases that turn from further notices', () => {
  const policy = new NoticePolicy()
  policy.noteAsk('s1', 5, 'T')
  const error = policy.noteTurnEnd('s1', 5, { kind: 'error' }, 'T')
  assert.equal(error.kind, 'error')
  // The turn already failed finally; a goal completion for it must not produce
  // a second, contradictory notice.
  assert.equal(policy.noteGoalComplete('s1', 5, 'T'), undefined)
  assert.equal(policy.noteTurnEnd('s1', 5, { kind: 'completed' }, 'T'), undefined)
})
