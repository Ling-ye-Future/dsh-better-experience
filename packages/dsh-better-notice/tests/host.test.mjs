/**
 * Host integration tests: the real `apply()` wired to a stub cordis context,
 * covering event routing, filtering, the task-board extension lifecycle, the
 * route, and teardown.
 *
 * The sequences exercised here are the REAL ones: a `goal/change` payload with
 * no turn, a settlement event with no session id, and the
 * turn/start -> goal/change -> turn/end ordering the harness actually produces.
 */
import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  apply,
  ASK_TOOL_NAME,
  EXTENSION_ID,
  TASK_BOARD_API_VERSION,
  boardSessionIds,
  settledExecutionInfo,
  syncTaskbar,
} from '../lib/index.js'
import { NOTICE_PATH } from '../lib/bus.js'
import { TaskbarFlasher } from '../lib/win32-flash.js'

// Most Host cases model a background window. Keep them independent of where
// the developer's attention is; the native adapter has its own unit tests.
mock.method(TaskbarFlasher.prototype, 'isForeground', () => false)
mock.method(TaskbarFlasher.prototype, 'start', () => {})
mock.method(TaskbarFlasher.prototype, 'stop', () => {})
after(() => mock.restoreAll())

/**
 * A stub cordis context. Only the surface `apply()` actually uses is
 * implemented, and every resource it hands out records that it was released.
 */
function makeContext(options = {}) {
  const listeners = new Map()
  const routes = new Map()
  const effects = []
  const warnings = []
  const released = { listeners: 0, routes: 0, effects: 0 }
  const ctx = {
    logger: { warn: (message, ...rest) => { warnings.push([message, ...rest]) } },
    on(name, listener, opts) {
      listeners.set(name, listener)
      void opts
      return () => { released.listeners++; listeners.delete(name); return true }
    },
    get(name) {
      if (name === 'taskBoard' && options.taskBoard) return options.taskBoard
      if (name === 'connection') return Object.hasOwn(options, 'connection') ? options.connection : { admit: () => ({ peer: {} }) }
      return undefined
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => { released.routes++; routes.delete(route.path); return true }
      },
    },
    effect(fn, label) {
      void label
      const cleanup = fn()
      effects.push(cleanup)
      return () => { released.effects++; cleanup?.() }
    },
  }
  return {
    ctx,
    listeners,
    routes,
    effects,
    warnings,
    released,
    /** Replay a teardown the way cordis unloads a fiber. */
    dispose() { for (const cleanup of effects.splice(0)) cleanup?.() },
  }
}

/** A response stub capturing what a route handler wrote. */
class FakeResponse extends EventEmitter {
  chunks = []
  status = undefined
  ended = false
  writeHead(status) { this.status = status; return this }
  write(chunk) { this.chunks.push(String(chunk)); return true }
  end() { this.ended = true; this.emit('close'); return this }
  get text() { return this.chunks.join('') }
}

const session = (id, title, origin) => ({ header: { id, title, ...(origin ? { origin } : {}) } })

/** Emit one durable event through the registered listener. */
function emitEvent(harness, s, event) {
  harness.listeners.get('session/event')(s, event)
}

/** Read the notification payloads a route wrote. */
function noticesOf(res) {
  return res.text
    .split('\n\n')
    .map(b => b.split('\n').find(l => l.startsWith('data: ')))
    .filter(Boolean)
    .map(l => JSON.parse(l.slice(6)))
}

/** Attach a client and return the response its frames land in. */
function attach(harness) {
  const res = new FakeResponse()
  harness.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: {}, url: NOTICE_PATH }, res)
  return res
}

/** The real `goal/change` payload: no turn field exists on it. */
const goalComplete = () => ({
  kind: 'goal/change',
  version: 1,
  operation: 'complete',
  goal: { id: 'goal-1', phase: 'complete', revision: 3, objective: 'x', maxGoalRounds: 256 },
  roundsStarted: 1,
  createdAt: 1000,
  updatedAt: 2000,
})

const turnStart = turn => ({ type: 'turn/start', data: { turn } })
const turnEnd = (turn, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } })
const askCall = turn => ({ type: 'tool/call', data: { turn, name: ASK_TOOL_NAME, callId: 'c1' } })

test('exports the contract constants other halves depend on', () => {
  assert.equal(ASK_TOOL_NAME, 'ask_user_question')
  assert.equal(EXTENSION_ID, 'dsh-notice')
  assert.equal(TASK_BOARD_API_VERSION, 1)
})

test('each background notice re-arms flashing and foreground stops it', () => {
  const calls = []
  const flasher = {
    stop() { calls.push('stop') },
    start() { calls.push('start') },
  }
  syncTaskbar(flasher, false)
  syncTaskbar(flasher, false)
  syncTaskbar(flasher, true)
  syncTaskbar(flasher, false)
  assert.deepEqual(calls, [
    'stop', 'start',
    'stop', 'start',
    'stop',
    'stop', 'start',
  ])
})

// --- the real turn/goal/turn-end sequence ------------------------------------

test('turn/start -> real goal/change -> turn/end delivers exactly one notice', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  // The goal change carries no turn; only the tracked turn can file it.
  emitEvent(h, session('s1', '主会话'), turnStart(4))
  emitEvent(h, session('s1', '主会话'), { type: 'goal/change', data: goalComplete() })
  emitEvent(h, session('s1', '主会话'), turnEnd(4))

  const notices = noticesOf(res)
  assert.equal(notices.length, 1, 'the goal completion and the turn end are one piece of news')
  assert.equal(notices[0].kind, 'goal')
  assert.equal(notices[0].title, '主会话')
  h.dispose()
})

test('a goal/change with no tracked turn notifies nothing rather than guessing', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  // No turn/start was seen, so there is no turn to file the goal under. The
  // session header carries no turn either, and must not be invented.
  emitEvent(h, session('s1', 'T'), { type: 'goal/change', data: goalComplete() })
  assert.equal(noticesOf(res).length, 0)
  h.dispose()
})

test('turn/end followed by a late goal/change delivers only the turn', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1', 'T'), turnStart(4))
  emitEvent(h, session('s1', 'T'), turnEnd(4))
  // A late goal completion for the finished turn must not produce a second
  // notification.
  emitEvent(h, session('s1', 'T'), { type: 'goal/change', data: goalComplete() })

  const notices = noticesOf(res)
  assert.equal(notices.length, 1, 'the turn closed, so the late goal is suppressed')
  assert.equal(notices[0].kind, 'turn')
  h.dispose()
})

test('an ask followed by a normal turn/end delivers only the ask', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1', 'T'), askCall(2))
  emitEvent(h, session('s1', 'T'), turnEnd(2))

  const notices = noticesOf(res)
  assert.equal(notices.length, 1, 'only the ask is delivered')
  assert.equal(notices[0].kind, 'ask')
  h.dispose()
})

test('an ask followed by an error delivers both, with no error detail', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1', 'T'), askCall(7))
  emitEvent(h, session('s1', 'T'), {
    type: 'turn/end',
    data: { turn: 7, reason: { kind: 'error', error: { message: 'SECRET', code: 'X' } } },
  })

  const notices = noticesOf(res)
  assert.deepEqual(notices.map(n => n.kind), ['ask', 'error'])
  assert.ok(!JSON.stringify(notices).includes('SECRET'), 'error detail must not leak')
  h.dispose()
})

test('an error turn then a late goal delivers only the error', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1', 'T'), turnStart(9))
  emitEvent(h, session('s1', 'T'), turnEnd(9, 'error'))
  emitEvent(h, session('s1', 'T'), { type: 'goal/change', data: goalComplete() })

  const notices = noticesOf(res)
  assert.equal(notices.length, 1, 'the terminal guard suppresses the late goal')
  assert.equal(notices[0].kind, 'error')
  h.dispose()
})

test('a session title learned earlier is attached to a later notice', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1'), { type: 'session/title', data: { title: '重要会话', messageSeqs: [], source: 'user' } })
  emitEvent(h, session('s1'), turnStart(1))
  emitEvent(h, session('s1'), turnEnd(1, 'error'))
  const notices = noticesOf(res)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].title, '重要会话')
  h.dispose()
})

test('subagent sessions never notify', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('sub', '子代理', 'subagent'), askCall(1))
  emitEvent(h, session('sub', '子代理', 'subagent'), turnEnd(1, 'error'))
  assert.equal(noticesOf(res).length, 0)
  h.dispose()
})

test('ordinary goal operations are silent', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1', 'T'), turnStart(2))
  for (const operation of ['create', 'edit', 'pause', 'resume', 'block']) {
    emitEvent(h, session('s1', 'T'), { type: 'goal/change', data: { ...goalComplete(), operation } })
  }
  assert.equal(noticesOf(res).length, 0, 'ordinary goal bookkeeping is silent')
  h.dispose()
})

test('different main sessions are notified separately', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('a', '会话A'), turnStart(1))
  emitEvent(h, session('a', '会话A'), turnEnd(1))
  emitEvent(h, session('b', '会话B'), turnStart(1))
  emitEvent(h, session('b', '会话B'), turnEnd(1))
  const notices = noticesOf(res)
  assert.equal(notices.length, 2)
  assert.deepEqual(notices.map(n => n.sessionId).sort(), ['a', 'b'])
  h.dispose()
})

test('a repeated identical turn/end does not notify twice', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1', 'T'), turnStart(3))
  emitEvent(h, session('s1', 'T'), turnEnd(3))
  emitEvent(h, session('s1', 'T'), turnEnd(3))
  assert.equal(noticesOf(res).length, 1, 'a replayed stream cannot notify twice')
  h.dispose()
})

// --- task board ---------------------------------------------------------------

/** A board face whose executions carry `{ id, sessionId, endedAt }`. */
function boardFixture(executionsByTask) {
  const tasks = new Map(Object.entries(executionsByTask))
  const subscriptions = { settled: [], status: [] }
  const released = { settled: 0, status: 0 }
  const host = {
    events: {
      onExecutionSettled(cb) { subscriptions.settled.push(cb); return () => { released.settled++ } },
      onStatusChanged(cb) { subscriptions.status.push(cb); return () => { released.status++ } },
    },
    tasks: {
      get: id => tasks.get(id),
      list: () => [...tasks.values()],
      linked: () => [],
    },
  }
  return { tasks, subscriptions, released, host }
}

const card = (id, executions) => ({ id, title: `卡片${id}`, executions })

test('boardSessionIds collects only executions that have not settled', () => {
  const { host } = boardFixture({
    'task-1': card('task-1', [
      { id: 'e1', sessionId: 'open-session' },
      { id: 'e2', sessionId: 'settled-session', endedAt: 1234 },
      { id: 'e3', sessionId: 'also-settled', endedAt: null },
      { id: 'e4' },
    ]),
    'task-2': card('task-2', [{ id: 'e5', sessionId: 'open-2' }]),
  })
  const ids = boardSessionIds(host)
  assert.deepEqual([...ids].sort(), ['open-2', 'open-session'])
  assert.equal(ids.has('settled-session'), false, 'a settled execution must not mute its session forever')
})

test('boardSessionIds tolerates a board whose ledger cannot be read', () => {
  assert.equal(boardSessionIds(undefined).size, 0)
  assert.equal(boardSessionIds({ tasks: { list: () => { throw new Error('gone') } } }).size, 0)
  assert.equal(boardSessionIds({ tasks: { list: () => 'not an array' } }).size, 0)
})

test('settledExecutionInfo reads the session id off the execution record', () => {
  const { host } = boardFixture({
    'task-1': card('task-1', [
      { id: 'e1', sessionId: 'exec-session', endedAt: 999 },
      { id: 'e2', sessionId: 'other-session' },
    ]),
  })
  const info = settledExecutionInfo(host, { taskId: 'task-1', executionId: 'e1', outcome: 'succeeded' })
  assert.equal(info.sessionId, 'exec-session')
  assert.equal(info.title, '卡片task-1')

  // A missing record costs the exclusion only, never the notice.
  assert.deepEqual(settledExecutionInfo(host, { taskId: 'nope', executionId: 'e1' }), { sessionId: undefined, title: undefined })
  assert.deepEqual(settledExecutionInfo(host, {}), { sessionId: undefined, title: undefined })
  assert.deepEqual(settledExecutionInfo(undefined, { taskId: 'task-1' }), { sessionId: undefined, title: undefined })
})

test('a settled execution stops excluding its session', () => {
  const { host } = boardFixture({
    'task-1': card('task-1', [{ id: 'e1', sessionId: 'exec-session', endedAt: 4242 }]),
  })
  // The execution already settled, so its session is not excluded any more.
  assert.equal(boardSessionIds(host).has('exec-session'), false)
})

test('stopping the task board integration clears the execution-session exclusion', () => {
  const { host } = boardFixture({
    'task-1': card('task-1', [{ id: 'e1', sessionId: 'exec-session' }]),
  })
  let registered
  const taskBoard = {
    registerExtension(extension) {
      registered = extension
      extension.start?.(host)
      return () => { extension.stop?.() }
    },
  }
  const h = makeContext({ taskBoard })
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('exec-session', '执行会话'), turnStart(1))
  emitEvent(h, session('exec-session', '执行会话'), turnEnd(1))
  assert.equal(noticesOf(res).length, 0, 'the live board execution is excluded')

  registered.stop()
  emitEvent(h, session('exec-session', '执行会话'), turnStart(2))
  emitEvent(h, session('exec-session', '执行会话'), turnEnd(2))
  assert.equal(noticesOf(res).length, 1, 'stopping the board integration unmutes the session')
  h.dispose()
})

test('task board settlement notifies once and excludes the open execution session', () => {
  const { subscriptions, released, host } = boardFixture({
    'task-1': card('task-1', [{ id: 'e1', sessionId: 'exec-session' }]),
    'task-2': card('task-2', [{ id: 'e2', sessionId: 'other-exec' }]),
  })
  let registered
  const taskBoard = {
    registerExtension(extension) {
      registered = extension
      extension.start?.(host)
      return () => { extension.stop?.() }
    },
  }

  const h = makeContext({ taskBoard })
  apply(h.ctx)
  const res = attach(h)

  assert.equal(registered.id, EXTENSION_ID)
  assert.equal(registered.apiVersion, TASK_BOARD_API_VERSION)

  // The still-open execution session's own turns are excluded: the card reports.
  emitEvent(h, session('exec-session', '执行会话'), turnStart(1))
  emitEvent(h, session('exec-session', '执行会话'), turnEnd(1))
  emitEvent(h, session('exec-session', '执行会话'), { type: 'goal/change', data: goalComplete() })
  emitEvent(h, session('exec-session', '执行会话'), askCall(1))
  assert.equal(noticesOf(res).length, 0, 'execution session internals are silent')

  // The real settlement shape: no sessionId on the event at all.
  subscriptions.settled[0]({ taskId: 'task-1', executionId: 'e1', outcome: 'succeeded' })
  subscriptions.settled[0]({ taskId: 'task-2', executionId: 'e2', outcome: 'failed', error: 'SECRET-DETAIL' })

  const notices = noticesOf(res)
  assert.equal(notices.length, 2)
  assert.equal(notices[0].kind, 'task')
  assert.equal(notices[0].title, '卡片task-1')
  assert.equal(notices[0].taskId, 'task-1')
  assert.equal(notices[1].kind, 'error')
  assert.equal(notices[1].title, '卡片task-2', 'the title comes from the task record, not the event')
  assert.ok(!JSON.stringify(notices).includes('SECRET-DETAIL'))

  h.dispose()
  assert.equal(released.settled, 1)
})

test('a settled execution un-mutes its session for later turns', () => {
  const { subscriptions, host } = boardFixture({
    'task-1': card('task-1', [{ id: 'e1', sessionId: 'exec-session' }]),
  })
  const taskBoard = {
    registerExtension(extension) {
      extension.start?.(host)
      return () => { extension.stop?.() }
    },
  }
  const h = makeContext({ taskBoard })
  apply(h.ctx)
  const res = attach(h)

  // While the execution is open its session is silent.
  emitEvent(h, session('exec-session', '执行会话'), turnStart(1))
  emitEvent(h, session('exec-session', '执行会话'), turnEnd(1))
  assert.equal(noticesOf(res).length, 0)

  // Settling must refresh the exclusion set: mark the execution settled in the
  // ledger and fire the settlement the way the board does.
  host.tasks.get('task-1').executions[0].endedAt = 5555
  subscriptions.settled[0]({ taskId: 'task-1', executionId: 'e1', outcome: 'succeeded' })
  const afterSettle = noticesOf(res).length
  assert.equal(afterSettle, 1, 'the card settlement itself is reported')

  // A later, unrelated turn in that session now notifies again.
  emitEvent(h, session('exec-session', '执行会话'), turnStart(2))
  emitEvent(h, session('exec-session', '执行会话'), turnEnd(2))
  assert.equal(noticesOf(res).length, 2, 'the settled session is no longer permanently muted')
  h.dispose()
})

test('a deployment without a task board still mounts and serves sessions', () => {
  const h = makeContext()
  assert.doesNotThrow(() => apply(h.ctx))
  const res = attach(h)
  emitEvent(h, session('s1', 'T'), turnStart(1))
  emitEvent(h, session('s1', 'T'), turnEnd(1))
  assert.equal(noticesOf(res).length, 1)
  h.dispose()
})

test('a board that refuses registration degrades without failing the mount', () => {
  const taskBoard = {
    registerExtension() { throw new Error('api-version-mismatch') },
  }
  const h = makeContext({ taskBoard })
  assert.doesNotThrow(() => apply(h.ctx))
  assert.ok(h.warnings.some(w => String(w[0]).includes('任务看板')))
  h.dispose()
})

// --- route --------------------------------------------------------------------

test('the route rejects a non-GET method', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = new FakeResponse()
  h.routes.get(NOTICE_PATH).handler({ method: 'POST', headers: {}, url: NOTICE_PATH }, res)
  assert.equal(res.status, 405)
  assert.equal(res.ended, true)
  h.dispose()
})

test('a fresh route connection skips retained history but receives future notices', () => {
  const h = makeContext()
  apply(h.ctx)
  emitEvent(h, session('s1', 'T'), turnStart(1))
  emitEvent(h, session('s1', 'T'), turnEnd(1))

  const res = new FakeResponse()
  h.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: {}, url: NOTICE_PATH }, res)
  assert.equal(noticesOf(res).length, 0, 'old completed work is not replayed to a fresh client')

  emitEvent(h, session('s1', 'T'), turnStart(2))
  emitEvent(h, session('s1', 'T'), turnEnd(2))
  const notices = noticesOf(res)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].id, '2')
  h.dispose()
})

test('the route replays after a client-provided Last-Event-ID', () => {
  const h = makeContext()
  apply(h.ctx)
  // Two events with no client attached are retained for replay.
  emitEvent(h, session('s1', 'T'), turnStart(1))
  emitEvent(h, session('s1', 'T'), turnEnd(1))
  emitEvent(h, session('s1', 'T'), turnStart(2))
  emitEvent(h, session('s1', 'T'), turnEnd(2))

  const res = new FakeResponse()
  h.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: { 'last-event-id': '1' }, url: NOTICE_PATH }, res)
  const notices = noticesOf(res)
  assert.equal(notices.length, 1, 'only the missed event is replayed')
  assert.equal(notices[0].id, '2')
  h.dispose()
})

test('dispose releases listeners, the route, and the stream', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)
  assert.equal(res.ended, false)

  h.dispose()
  assert.equal(h.released.listeners, 1)
  assert.equal(h.released.routes, 1)
  assert.equal(res.ended, true, 'the attached stream is closed on teardown')

  // No listener survives, so nothing can dispatch into a disposed plugin.
  assert.equal(h.listeners.size, 0)
})

test('a malformed event is contained and does not disturb the session', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)
  const emit = h.listeners.get('session/event')

  assert.doesNotThrow(() => emit(undefined, undefined))
  assert.doesNotThrow(() => emit({}, { type: 'turn/end' }))
  assert.doesNotThrow(() => emit({ header: { id: 's1' } }, { type: 'turn/end', data: { turn: 'x', reason: null } }))
  assert.doesNotThrow(() => emit({ header: { id: 's1' } }, { type: 'goal/change', data: {} }))
  assert.doesNotThrow(() => emit({ header: { id: 's1', title: 'T' } }, turnStart(1)))
  assert.doesNotThrow(() => emit({ header: { id: 's1', title: 'T' } }, turnEnd(1)))
  assert.equal(noticesOf(res).length, 1, 'a well-formed sequence still works afterwards')
  h.dispose()
})

test('the route enforces connection admission via admit and requestRejection', () => {
  const hAdmit = makeContext({
    connection: {
      admit: req => (req.headers.authorization === 'Bearer ok' ? { peer: {} } : { rejection: 401 }),
    },
  })
  apply(hAdmit.ctx)
  const denied = new FakeResponse()
  hAdmit.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: {}, url: NOTICE_PATH }, denied)
  assert.equal(denied.status, 401)
  assert.equal(denied.ended, true)

  const allowed = new FakeResponse()
  hAdmit.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: { authorization: 'Bearer ok' }, url: NOTICE_PATH }, allowed)
  assert.equal(allowed.status, 200)
  assert.equal(allowed.listenerCount('close'), 1, 'only one close listener is attached')
  hAdmit.dispose()

  const hReject = makeContext({
    connection: { requestRejection: () => 403 },
  })
  apply(hReject.ctx)
  const rejected = new FakeResponse()
  hReject.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: {}, url: NOTICE_PATH }, rejected)
  assert.equal(rejected.status, 403)
  assert.equal(rejected.ended, true)
  hReject.dispose()
})

test('SSE never attaches a subscriber without a confirmed admission', () => {
  const absent = makeContext({ connection: null })
  apply(absent.ctx)
  assert.equal(absent.routes.has(NOTICE_PATH), false)
  assert.ok(absent.listeners.has('session/event'))
  absent.dispose()
  for (const admit of [() => ({}), null]) {
    const broken = makeContext({ connection: { admit, requestRejection: () => undefined } })
    apply(broken.ctx)
    const res = new FakeResponse()
    broken.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: {}, url: NOTICE_PATH }, res)
    assert.equal(res.status, 503)
    assert.equal(res.ended, true)
    assert.equal(res.text, '')
    broken.dispose()
  }
})

test('PTC run_code calls containing ask_user_question or ask_question emit ask notices', () => {
  const h = makeContext()
  apply(h.ctx)
  const res = attach(h)

  emitEvent(h, session('s1', 'PTC会话'), turnStart(5))
  emitEvent(h, session('s1', 'PTC会话'), {
    type: 'tool/call',
    data: { turn: 5, name: 'run_code', args: { code: 'const x = await tools.read({ path: "a" });' } },
  })
  assert.equal(noticesOf(res).length, 0, 'ordinary PTC run_code does not notify')

  emitEvent(h, session('s1', 'PTC会话'), {
    type: 'tool/call',
    data: { turn: 5, name: 'run_code', args: { code: 'return await tools.ask_user_question({ questions: [] })' } },
  })
  emitEvent(h, session('s1', 'PTC会话'), turnEnd(5))

  emitEvent(h, session('s2', 'PTC会话2'), turnStart(1))
  emitEvent(h, session('s2', 'PTC会话2'), {
    type: 'tool/call',
    data: { turn: 1, name: 'run_code', input: { code: 'await ask_question({ q: "ok?" })' } },
  })
  emitEvent(h, session('s2', 'PTC会话2'), turnEnd(1))

  const notices = noticesOf(res)
  assert.equal(notices.length, 2)
  assert.deepEqual(notices.map(n => n.kind), ['ask', 'ask'])
  h.dispose()
})
