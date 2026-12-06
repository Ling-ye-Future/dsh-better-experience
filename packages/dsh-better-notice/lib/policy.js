/**
 * Notification policy: the pure decision core of dsh-notice.
 *
 * This module holds no I/O. It turns the durable session/task-board events the
 * Host observes into at most one notification per meaningful boundary, and it
 * is the single place the suppression and priority rules live:
 *
 *   - an `ask` notifies immediately, and remembers its `(sessionId, turn)` so
 *     the ordinary completion that follows is suppressed;
 *   - a final error is never suppressed, so it may follow an ask, and it makes
 *     the turn terminal so a late goal change cannot contradict it;
 *   - a goal completion outranks an ordinary turn completion and claims the turn
 *     so the turn/end that usually follows the goal reports nothing;
 *   - different main sessions are independent.
 *
 * TURN TRACKING. `goal/change` carries NO turn. Its durable payload is exactly
 * `{ kind: 'goal/change', version: 1, operation, goal, roundsStarted, createdAt,
 * updatedAt }` (verified at its only construction site in the shipped
 * distribution). A session header carries no turn either — `SessionHeader` is
 * `{ version, id, createdAt, cwd?, parentSession?, isSeeded, origin?,
 * delegationDepth?, agentPreset? }`. The turn is therefore TRACKED: `turn/start`
 * states `event.data.turn`, and every other turn-bearing event states it too, so
 * {@link TurnTracker} keeps the current turn per session and a goal change is
 * filed under it. There is no `session.header.turn` to fall back to.
 *
 * @module dsh-notice/policy
 */

/** Notification classes, most severe first. */
export const KINDS = ['error', 'task', 'goal', 'turn', 'ask']

/** Severity order used to pick one winner per coalescing key (index 0 wins). */
const PRIORITY = ['error', 'goal', 'turn']

/** `turn/end` reason kinds that are abnormal and therefore reported as errors. */
const ABNORMAL_TURN_KINDS = new Set(['error', 'blocked', 'max-tokens', 'aborted'])

/**
 * Whether a session belongs to a delegated subagent.
 *
 * The brief excludes subagents, whose turns would otherwise produce a stream of
 * notifications the user never asked for. `origin` is recorded when the child
 * session is composed, so it is present on the header from creation. A fork
 * shares the parent's lineage but deliberately carries no subagent origin and
 * is an independent conversation, so it is NOT excluded by this test.
 * @param session - the session whose header is inspected.
 * @returns true when the session is a delegated subagent.
 */
export function isSubagentSession(session) {
  const header = session?.header ?? session
  return Boolean(
    header?.origin === 'subagent'
    || header?.parentSession
    || header?.parentSessionId
    || header?.kind === 'subagent',
  )
}

/** Read a session's id, tolerating a missing or malformed header. */
export function sessionIdOf(session) {
  const id = session?.header?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Read a session's human-facing title.
 *
 * A session header carries NO title: the title arrives separately as the
 * `session/title` event, whose payload is `SessionTitleEventData` =
 * `{ title, messageSeqs, source }`, and is registered through
 * {@link NoticePolicy.setTitle}. This reads the header defensively so a caller
 * can hand a session object that has had its title folded on.
 * @param session - the session whose title is wanted.
 * @returns the title, or undefined when none is known yet.
 */
export function sessionTitleOf(session) {
  for (const holder of [session, session?.header]) {
    const title = holder?.title
    if (typeof title === 'string' && title.trim() !== '') return title.trim()
  }
  return undefined
}

/**
 * Read the title a `session/title` event announces.
 *
 * This is the real source of a session's display name, so a caller that wants
 * titles must feed these events in. Only the title is read — never message
 * content, which is what keeps the notification free of conversation text.
 * @param event - a durable session event.
 * @returns the announced title, or undefined when this is not a title event.
 */
export function titleFromEvent(event) {
  if (event?.type !== 'session/title') return undefined
  const title = event?.data?.title
  return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined
}

/**
 * Read the turn number an event states about its own session.
 *
 * `turn/start`, `turn/end`, `tool/call`, `step/*` and `assistant/*` all carry
 * `data.turn`. Reading it from every one of them is what keeps a session's
 * current turn accurate, which the session-scoped `goal/change` depends on.
 * @param event - a durable session event.
 * @returns the turn number, or undefined when the event states no usable one.
 */
export function eventTurn(event) {
  const turn = event?.data?.turn
  return Number.isSafeInteger(turn) ? turn : undefined
}

/**
 * The per-session current-turn map.
 *
 * A goal change carries no turn of its own, so the turn it belongs to has to be
 * tracked from the events that DO state one. Bounded by TTL and capacity: an
 * agent session runs many turns and a long-lived Host never restarts.
 */
export class TurnTracker {
  #now
  #ttlMs
  #maxEntries
  /** sessionId -> `{ turn, at }` */
  #turns = new Map()

  /**
   * @param options - tuning; all optional.
   * @param options.now - clock, injectable for tests.
   * @param options.ttlMs - how long an untouched session's turn is remembered.
   * @param options.maxEntries - hard capacity of the map.
   */
  constructor(options = {}) {
    this.#now = options.now ?? (() => Date.now())
    this.#ttlMs = options.ttlMs ?? 10 * 60 * 1000
    this.#maxEntries = options.maxEntries ?? 512
  }

  /** Drop entries older than the TTL, then enforce capacity (oldest first). */
  #sweep() {
    const cutoff = this.#now() - this.#ttlMs
    for (const [key, entry] of this.#turns) if (entry.at < cutoff) this.#turns.delete(key)
    while (this.#turns.size > this.#maxEntries) {
      const oldest = this.#turns.keys().next()
      if (oldest.done === true) break
      this.#turns.delete(oldest.value)
    }
  }

  /**
   * Record the turn an event states, if it states one.
   *
   * Called for EVERY session event, including the ones that notify nobody: an
   * ordinary `tool/call` produces no notification but still says which turn the
   * session is on, which is exactly what the next goal change needs.
   * @param sessionId - the owning session.
   * @param event - the durable session event.
   * @returns the turn now tracked, or undefined when nothing was stated.
   */
  observe(sessionId, event) {
    const turn = eventTurn(event)
    if (turn === undefined) return undefined
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    this.#turns.delete(sessionId)
    this.#turns.set(sessionId, { turn, at: this.#now() })
    this.#sweep()
    return turn
  }

  /**
   * The turn most recently stated by a session.
   * @param sessionId - the owning session.
   * @returns the tracked turn, or undefined when the session has stated none.
   */
  current(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return this.#turns.get(sessionId)?.turn
  }

  /** Forget one session's tracked turn. */
  forget(sessionId) {
    this.#turns.delete(sessionId)
  }

  /** Forget every session. */
  clear() {
    this.#turns.clear()
  }

  /** Current number of remembered sessions (for capacity tests). */
  get size() {
    return this.#turns.size
  }
}

/**
 * Classify one `turn/end` reason.
 * @param reason - the durable `reason` payload (`{kind, ...}`).
 * @returns 'error' for an abnormal end, otherwise 'turn'.
 */
export function turnEndKind(reason) {
  const kind = reason?.kind
  return ABNORMAL_TURN_KINDS.has(kind) ? 'error' : 'turn'
}

/**
 * The short Simplified-Chinese body for one turn-end reason. Deliberately a
 * fixed phrase per abnormal kind: the reason's error detail is never rendered,
 * because a notification must not leak error text.
 * @param reason - the durable `reason` payload.
 * @returns the body text.
 */
export function turnEndBody(reason) {
  switch (reason?.kind) {
    case 'error': return '回合异常结束'
    case 'blocked': return '回合被阻止'
    case 'max-tokens': return '回合达到令牌上限'
    case 'aborted': return '回合被中断'
    default: return '回合已完成'
  }
}

/**
 * Build the deterministic coalescing key for one turn of one session. The ask
 * suppression, the completion priority, and the terminal guard all operate on
 * this key, so an ask, the goal that closes it, and the turn/end that follows
 * must all resolve to the same value.
 * @param sessionId - owning session id.
 * @param turn - durable turn number.
 * @returns the key, or undefined when the inputs cannot identify a turn.
 */
export function turnKey(sessionId, turn) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (!Number.isSafeInteger(turn) || turn < 0) return undefined
  return `${sessionId}#${turn}`
}

/**
 * The decision core. One instance owns the recent-ask memory, the pending
 * completion slots, the terminal guard, the per-session titles, and the TTL and
 * capacity bounds of all of them.
 */
export class NoticePolicy {
  #now
  #ttlMs
  #maxEntries
  /** `${sessionId}#${turn}` -> timestamp of the ask that claimed that turn. */
  #askedTurns = new Map()
  /** `${sessionId}#${turn}` -> best pending completion for that turn. */
  #pending = new Map()
  /** `${sessionId}#${turn}` -> the turn already reported as finally failed. */
  #terminal = new Map()
  /** Session ids belonging to task-board executions whose turns are excluded. */
  #boardSessions = new Set()
  /** sessionId -> display title, learned from `session/title`. */
  #titles = new Map()
  /** Per-session current turn, for the turn-less `goal/change`. */
  #turns

  /**
   * @param options - tuning; all optional.
   * @param options.now - clock, injectable for tests.
   * @param options.ttlMs - how long an ask suppresses a later completion.
   * @param options.maxEntries - hard capacity of each memory map.
   * @param options.turns - a shared {@link TurnTracker}, injectable for tests.
   */
  constructor(options = {}) {
    this.#now = options.now ?? (() => Date.now())
    this.#ttlMs = options.ttlMs ?? 10 * 60 * 1000
    this.#maxEntries = options.maxEntries ?? 512
    this.#turns = options.turns ?? new TurnTracker(options)
  }

  /** The turn tracker this policy files turn-less events under. */
  get turns() {
    return this.#turns
  }

  /**
   * Replace the set of sessions owned by live task-board executions. Their own
   * turn and goal events are excluded, because the board reports the card's
   * whole settlement separately; without this the user would get a notification
   * for every turn of a card and then one more when the card settled.
   * @param sessionIds - the execution session ids to exclude.
   */
  setBoardSessions(sessionIds) {
    this.#boardSessions = new Set(sessionIds)
  }

  /** Whether a session's own turn/goal boundaries are excluded from notification. */
  isBoardSession(sessionId) {
    return sessionId !== undefined && this.#boardSessions.has(sessionId)
  }

  /**
   * Record the display title a `session/title` event announced.
   * @param sessionId - owning session.
   * @param title - the announced title.
   */
  setTitle(sessionId, title) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (typeof title !== 'string' || title.trim() === '') return
    this.#titles.delete(sessionId)
    this.#titles.set(sessionId, title.trim())
    while (this.#titles.size > this.#maxEntries) {
      const oldest = this.#titles.keys().next()
      if (oldest.done === true) break
      this.#titles.delete(oldest.value)
    }
  }

  /**
   * The title known for a session, falling back to one carried on the session
   * object itself.
   * @param sessionId - owning session.
   * @param session - the session, for the defensive header read.
   * @returns the title, or undefined.
   */
  titleOf(sessionId, session) {
    const learned = typeof sessionId === 'string' ? this.#titles.get(sessionId) : undefined
    if (learned !== undefined) return learned
    return sessionTitleOf(session)
  }

  /** Drop every entry older than the TTL, then enforce capacity (oldest first). */
  #sweep() {
    const cutoff = this.#now() - this.#ttlMs
    for (const [key, at] of this.#askedTurns) if (at < cutoff) this.#askedTurns.delete(key)
    for (const [key, entry] of this.#pending) if (entry.at < cutoff) this.#pending.delete(key)
    for (const [key, at] of this.#terminal) if (at < cutoff) this.#terminal.delete(key)
    // Map preserves insertion order, so the first keys are the oldest.
    while (this.#askedTurns.size > this.#maxEntries) {
      this.#askedTurns.delete(this.#askedTurns.keys().next().value)
    }
    while (this.#pending.size > this.#maxEntries) {
      this.#pending.delete(this.#pending.keys().next().value)
    }
    while (this.#terminal.size > this.#maxEntries) {
      this.#terminal.delete(this.#terminal.keys().next().value)
    }
  }

  /**
   * Record that a session asked the user a question, claiming that turn so the
   * completion which follows is suppressed.
   * @param sessionId - owning session id.
   * @param turn - the turn the question belongs to.
   * @param title - the session's display title.
   * @returns the immediate notification to emit, or undefined when unfilable.
   */
  noteAsk(sessionId, turn, title) {
    const key = turnKey(sessionId, turn)
    if (key === undefined) return undefined
    this.#askedTurns.set(key, this.#now())
    // A completion already buffered for this turn can never be shown now.
    this.#pending.delete(key)
    this.#sweep()
    return { kind: 'ask', sessionId, turn, title, body: '模型正在等待你的回答' }
  }

  /**
   * Record a goal completion. Like a turn completion it is coalesced per turn
   * and suppressed after an ask, but it outranks an ordinary turn completion and
   * claims the turn, so the `turn/end` that usually follows it reports nothing.
   * @param sessionId - owning session id.
   * @param turn - the turn the goal belongs to.
   * @param title - the session's display title.
   * @returns the notification to emit, or undefined when suppressed.
   */
  noteGoalComplete(sessionId, turn, title) {
    return this.#noteCompletion('goal', sessionId, turn, title, '目标已完成')
  }

  /**
   * Record a turn boundary.
   *
   * A completion is coalesced per `(sessionId, turn)` so exactly one message is
   * shown, while an error is emitted immediately and is never suppressed — a
   * failure that happens after a question must still reach the user. Because a
   * goal completion for the same turn has very often already been emitted (it
   * precedes `turn/end` on the real event stream), the ordinary completion that
   * follows a goal is suppressed by the same key.
   * @param sessionId - the owning session id.
   * @param turn - the durable turn number.
   * @param reason - the `turn/end` reason payload.
   * @param title - the session's display title, already resolved by the caller.
   * @returns the notification to emit, or undefined when suppressed.
   */
  noteTurnEnd(sessionId, turn, reason, title) {
    const kind = turnEndKind(reason)
    const key = turnKey(sessionId, turn)
    if (kind === 'error') {
      // The turn is over and its outcome is final, so nothing further for this
      // turn may be reported: release the ask claim and any buffered
      // completion, and mark the turn terminal so a goal change arriving after
      // the failure cannot produce a second, contradictory notice.
      if (key !== undefined) {
        this.#askedTurns.delete(key)
        this.#pending.delete(key)
        this.#terminal.set(key, this.#now())
      }
      this.#sweep()
      return { kind: 'error', sessionId, turn, title, body: turnEndBody(reason) }
    }
    return this.#noteCompletion('turn', sessionId, turn, title, turnEndBody(reason))
  }

  /**
   * Whether a turn has already been reported as finally failed.
   *
   * This is the terminal guard a late `goal/change` is checked against: a goal
   * completion that arrives after the turn's error arrives must not raise a
   * second, contradictory notification.
   * @param sessionId - owning session id.
   * @param turn - the turn number.
   * @returns true when the turn is already terminal.
   */
  isTerminal(sessionId, turn) {
    const key = turnKey(sessionId, turn)
    if (key === undefined) return false
    this.#sweep()
    return this.#terminal.has(key)
  }

  /**
   * Buffer or emit one completion-class notification for a turn.
   *
   * Emissions are immediate rather than held for a debounce window: the durable
   * events arrive in order, so buffering would only add latency. The pending
   * slot holds the best candidate seen for the turn; a newer, strictly better
   * candidate is emitted and the weaker one is remembered, which is what
   * implements the priority rule and the "goal then turn/end" suppression.
   * @returns the notification to emit, or undefined when suppressed.
   */
  #noteCompletion(kind, sessionId, turn, title, body) {
    const key = turnKey(sessionId, turn)
    if (key === undefined) return undefined
    // Expire stale claims first: an ask that has aged out must not keep
    // suppressing a completion that arrives later.
    this.#sweep()
    // The turn already failed finally; a completion for it would contradict the
    // error the user has already been shown.
    if (this.#terminal.has(key)) return undefined
    // An ask on this turn already told the user everything that turn will say,
    // unless this is the final error (handled by the caller, never routed here).
    if (this.#askedTurns.has(key)) return undefined
    const previous = this.#pending.get(key)
    if (previous !== undefined && PRIORITY.indexOf(previous.kind) <= PRIORITY.indexOf(kind)) {
      // Same or lower priority: the earlier message already covered this turn.
      // This is what makes a goal completion suppress the turn/end behind it,
      // whichever order the two arrive in.
      return undefined
    }
    this.#pending.set(key, { kind, at: this.#now() })
    this.#sweep()
    return { kind, sessionId, turn, title, body }
  }

  /**
   * Build the notification for one task-board execution settlement.
   *
   * Settlement is the card's whole outcome, and it is the only board signal
   * reported: the per-turn events of the execution session are excluded
   * separately. `cancelled` is grouped with `failed`, because both mean the
   * queued work did not complete.
   * @param outcome - the settled outcome (`succeeded|failed|cancelled`).
   * @param taskId - the settled card id.
   * @param title - the card title.
   * @returns the notification to emit.
   */
  noteExecutionSettled(outcome, taskId, title) {
    const failed = outcome !== 'succeeded'
    return {
      kind: failed ? 'error' : 'task',
      taskId,
      title,
      body: failed
        ? (outcome === 'cancelled' ? '任务已取消' : '任务执行失败')
        : '任务执行成功',
    }
  }
}
