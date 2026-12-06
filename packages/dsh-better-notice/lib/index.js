/**
 * dsh-notice — Host half.
 *
 * Watches the durable session events of every main session and the public task
 * board settlement event, decides with {@link NoticePolicy} whether the user
 * should be told, publishes the resulting notification onto the plugin's SSE
 * endpoint, and flashes the DSH taskbar button while DSH is in the background.
 *
 * Nothing here is DSH-core-specific: the plugin uses only the documented cordis
 * service/event surface, so it composes with any deployment that serves
 * `webServer` and the session event bus, and degrades to "no notification
 * transport" rather than failing to mount when one is absent.
 *
 * EVENT FACTS this file depends on, all verified against the shipped
 * distribution rather than assumed:
 *
 *   - `turn/start` states `event.data.turn`; so do the other turn-bearing
 *     events. `goal/change` states NO turn. `SessionHeader` states no turn
 *     either, so the current turn is TRACKED here (see {@link TurnTracker}).
 *   - `goal/change` data is exactly `{ kind: 'goal/change', version: 1,
 *     operation, goal, roundsStarted, createdAt, updatedAt }`.
 *   - A board settlement event carries `{ taskId, executionId, outcome }` and
 *     NO session id; the session is read off the task's own execution record.
 *
 * @module dsh-notice
 */

import { NoticeHub, NOTICE_PATH, readLastEventId } from './bus.js'
import {
  NoticePolicy,
  TurnTracker,
  isSubagentSession,
  sessionIdOf,
  titleFromEvent,
  turnKey,
} from './policy.js'
import { TaskbarFlasher } from './win32-flash.js'

/** Task board extension id; also the key of this extension's integration payload. */
export const EXTENSION_ID = 'dsh-notice'
/** Task board contract version this plugin was built against. */
export const TASK_BOARD_API_VERSION = 1
/** Cordis service name the task board publishes its host face under. */
export const TASK_BOARD_SERVICE_NAME = 'taskBoard'
/** The ask tool whose call means the model is waiting on the user. */
export const ASK_TOOL_NAME = 'ask_user_question'
const PTC_ASK_RE = /\b(?:ask_user_question|ask_question)\s*\(/

function extractPtcCode(event) {
  const data = event?.data
  if (!data || typeof data !== 'object') return ''
  for (const candidate of [data.arguments, data.args, data.input]) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      if (typeof candidate.code === 'string') return candidate.code
    } else if (typeof candidate === 'string' && candidate.trim() !== '') {
      try {
        const parsed = JSON.parse(candidate)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.code === 'string') {
          return parsed.code
        }
      } catch {
        // Ignore malformed or partial JSON strings.
      }
    }
  }
  return ''
}

/**
 * Whether a `tool/call` event invokes `ask_user_question` directly or via PTC `run_code`.
 * Supports DSH 0.2.x serialized `data.arguments` JSON strings as well as object `args`/`input`.
 * @param event - session event.
 * @returns true when the model is asking the user a question.
 */
export function isAskToolCall(event) {
  if (event?.type !== 'tool/call') return false
  const name = event.data?.name ?? event.data?.toolName
  if (name === ASK_TOOL_NAME || name === 'ask_question') return true
  if (name === 'run_code') {
    return PTC_ASK_RE.test(extractPtcCode(event))
  }
  return false
}

function resolveService(scope, name) {
  try {
    const direct = scope?.[name]
    if (direct !== undefined) return direct
  } catch { /* uninjected property throws in Cordis */ }
  try {
    return scope?.get?.(name, false)
  } catch {
    return undefined
  }
}

function isRejectionStatus(value) {
  return Number.isInteger(value) && value >= 400 && value < 600
}

function checkAdmission(connection, req) {
  try {
    const admit = connection?.admit
    if (admit !== undefined) {
      if (typeof admit !== 'function') return 503
      const result = admit.call(connection, req)
      if (!result || typeof result !== 'object' || Array.isArray(result)) return 503
      if ('rejection' in result) return isRejectionStatus(result.rejection) ? result.rejection : 503
      const peer = result.peer
      return peer && typeof peer === 'object' && !Array.isArray(peer) ? undefined : 503
    }
    if (typeof connection?.requestRejection === 'function') {
      const status = connection.requestRejection(req)
      return status === undefined || isRejectionStatus(status) ? status : 503
    }
  } catch {
    // Admission must not degrade to open access if the Host service fails.
  }
  return 503
}

/**
 * Resolve the optional task board host face.
 *
 * Deliberately resolved lazily and tolerantly: the board is an optional
 * companion plugin, so a deployment without it must still mount dsh-notice and
 * simply lose the card-settlement notifications.
 * @param ctx - the plugin context.
 * @returns the board face, or undefined when this deployment serves none.
 */
export function resolveTaskBoard(ctx) {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME)
    return face !== undefined && typeof face.registerExtension === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the execution session ids the board currently has open.
 *
 * Only executions that have NOT settled are collected. A settled execution's
 * session is finished, so keeping it in the exclusion set would silently and
 * permanently mute that session id — and a later, unrelated session reusing the
 * id (or a card re-run) would never notify again.
 *
 * `execution.sessionId` is read from the execution record itself, which is the
 * same authoritative record the settlement handler reads.
 * @param face - the board host face.
 * @returns the open execution session ids.
 */
export function boardSessionIds(face) {
  const ids = new Set()
  const collect = (task) => {
    for (const execution of task?.executions ?? []) {
      // `endedAt === undefined` is the unsettled marker; any other value
      // (including null) means the execution already settled.
      if (execution?.endedAt !== undefined) continue
      const sessionId = execution?.sessionId
      if (typeof sessionId === 'string' && sessionId !== '') ids.add(sessionId)
    }
  }
  try {
    const listed = face?.tasks?.list?.()
    if (Array.isArray(listed)) {
      for (const entry of listed) {
        const taskId = entry?.id
        // Prefer the live record; fall back to the listed row when `get` is
        // absent or answers nothing.
        const fresh = typeof taskId === 'string' && taskId !== '' ? face.tasks.get?.(taskId) : undefined
        collect(fresh ?? entry)
      }
    }
  } catch { /* an unreadable ledger excludes nothing */ }
  return ids
}

/**
 * Resolve the session id and title of one settled execution.
 *
 * The settlement event carries no session id, so it is read from the task's own
 * execution list by matching `executionId`. Only an execution that has settled
 * (`endedAt` present) is accepted, so a still-running sibling is never mistaken
 * for the one that just ended.
 * @param face - the board host face.
 * @param event - the settlement event (`{ taskId, executionId, outcome }`).
 * @returns the session id and the card title, each possibly undefined.
 */
export function settledExecutionInfo(face, event) {
  const out = { sessionId: undefined, title: undefined }
  try {
    const taskId = event?.taskId
    if (typeof taskId !== 'string' || taskId === '') return out
    const task = face?.tasks?.get?.(taskId)
    if (task !== null && typeof task === 'object' && typeof task.title === 'string') out.title = task.title
    const executions = Array.isArray(task?.executions) ? task.executions : []
    const executionId = event?.executionId
    const execution = executions.find(candidate => candidate?.id === executionId)
    if (execution !== undefined && typeof execution.sessionId === 'string' && execution.sessionId !== '') {
      out.sessionId = execution.sessionId
    }
  } catch { /* an unreadable record costs the exclusion, never the notice */ }
  return out
}

/**
 * Synchronize native attention with one notification decision.
 *
 * Windows stops `FLASHW_TIMERNOFG` when the window gains focus, but that native
 * transition cannot update JavaScript state. Every background notice therefore
 * stops and starts again instead of trusting a cached activation flag.
 * @param flasher - taskbar attention adapter.
 * @param foreground - whether DSH owns the foreground window.
 */
export function syncTaskbar(flasher, foreground) {
  try { flasher.stop() } catch { /* degradation is owned by the adapter */ }
  if (!foreground) {
    try { flasher.start() } catch { /* notification delivery must continue */ }
  }
}

/**
 * Activate the Host half.
 * @param ctx - the plugin context (webServer and session events used when served).
 */
export function apply(ctx) {
  const turns = new TurnTracker()
  const policy = new NoticePolicy({ turns })
  const hub = new NoticeHub()
  const disposers = []
  /** Working set for {@link boardSessionIds}, kept off the public policy surface. */
  const boardSessions = new Set()
  /** Guards callbacks while injected child fibers are being torn down. */
  let disposed = false

  const warn = (message, ...rest) => {
    try { ctx.logger?.warn?.(message, ...rest) } catch { /* logging must never throw */ }
  }
  const flasher = new TaskbarFlasher({ warn })

  /**
   * Whether DSH currently owns the foreground.
   *
   * This is the authoritative gate: the client re-checks with
   * `document.hasFocus()` to close the race between this read and delivery, but
   * the Host decides whether an event is worth sending at all, and a host that
   * cannot answer is treated as backgrounded so the notification is not lost.
   */
  const isForeground = () => {
    try {
      return flasher.isForeground() === true
    } catch {
      return false
    }
  }

  /**
   * Publish one decided notification, if DSH is in the background.
   *
   * When DSH is in the foreground the user is already looking at the answer, so
   * nothing is sent and flashing is explicitly stopped. Every background notice
   * re-arms flashing so a prior focus cycle cannot suppress later attention.
   * @param notice - the notification the policy decided on.
   */
  const emit = (notice) => {
    if (disposed || notice === undefined) return
    const foreground = isForeground()
    syncTaskbar(flasher, foreground)
    if (foreground) return
    hub.publish(notice)
  }

  /** Apply the exclusion set the board just handed us. */
  const applyBoardSessions = (ids) => {
    boardSessions.clear()
    for (const id of ids) boardSessions.add(id)
    policy.setBoardSessions(boardSessions)
  }

  // --- session events -------------------------------------------------------

  const offSessionEvent = ctx.on('session/event', (session, event) => {
    try {
      // Subagents run for the parent, not for the user.
      if (isSubagentSession(session)) return
      const sessionId = sessionIdOf(session)
      if (sessionId === undefined) return

      // Record a title before any filtering: a session that never notifies may
      // still be named by the time it does.
      const announced = titleFromEvent(event)
      if (announced !== undefined) policy.setTitle(sessionId, announced)

      // Track the current turn from EVERY turn-bearing event, including the ones
      // that notify nobody. `goal/change` carries no turn, so this is the only
      // way a goal completion can be filed under the turn it belongs to.
      turns.observe(sessionId, event)

      // A task-board execution session reports through the card, not per turn.
      if (policy.isBoardSession(sessionId)) return

      if (isAskToolCall(event)) {
        // The ask names its own turn; fall back to the tracked one.
        const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : turns.current(sessionId)
        emit(policy.noteAsk(sessionId, turn, policy.titleOf(sessionId, session)))
        return
      }
      if (event?.type === 'goal/change') {
        // Only the completing edge is reported; create/edit/pause/block/resume
        // are ordinary goal bookkeeping the user did not ask to be told about.
        if (event.data?.operation !== 'complete') return
        // The payload has no turn, so the tracked turn is authoritative.
        const turn = turns.current(sessionId)
        if (turn === undefined) return
        // A goal change that arrives after the turn's final error must not raise
        // a second, contradictory notification.
        if (policy.isTerminal(sessionId, turn)) return
        emit(policy.noteGoalComplete(sessionId, turn, policy.titleOf(sessionId, session)))
        return
      }
      if (event?.type === 'turn/end') {
        const turn = event.data?.turn
        const notice = policy.noteTurnEnd(sessionId, turn, event.data?.reason, policy.titleOf(sessionId, session))
        // The turn is closed, so its tracked turn is no longer current: clearing
        // it stops a stray goal change from being filed under a finished turn.
        if (turnEndCloses(turn)) turns.forget(sessionId)
        emit(notice)
      }
    } catch (error) {
      // A notification failure must never disturb the session that caused it.
      warn('[dsh-notice] 处理会话事件失败', error)
    }
  }, { global: true })
  if (typeof offSessionEvent === 'function') disposers.push(offSessionEvent)

  // --- task board -----------------------------------------------------------

  const registerTaskBoard = (scope) => {
    const board = resolveTaskBoard(scope)
    if (board === undefined) return () => {}
    let unsubscribeSettled
    let unsubscribeChanged
    let refreshBoardSessions = () => {}
    try {
      const disposeExtension = board.registerExtension({
        id: EXTENSION_ID,
        apiVersion: TASK_BOARD_API_VERSION,
        start(host) {
          refreshBoardSessions = () => { applyBoardSessions(boardSessionIds(host)) }
          refreshBoardSessions()
          try {
            unsubscribeSettled = host.events.onExecutionSettled((event) => {
              try {
                const info = settledExecutionInfo(host, event)
                if (info.sessionId !== undefined) {
                  boardSessions.add(info.sessionId)
                  policy.setBoardSessions(boardSessions)
                }
                emit(policy.noteExecutionSettled(event.outcome, event.taskId, info.title ?? '任务看板卡片'))
                refreshBoardSessions()
              } catch (error) {
                warn('[dsh-notice] 处理任务结算失败', error)
              }
            })
          } catch (error) {
            warn('[dsh-notice] 订阅任务结算失败', error)
          }
          try {
            unsubscribeChanged = host.events.onStatusChanged(() => { refreshBoardSessions() })
          } catch { /* optional refinement */ }
        },
        stop() {
          try { unsubscribeSettled?.() } catch { /* already released */ }
          try { unsubscribeChanged?.() } catch { /* already released */ }
          unsubscribeSettled = undefined
          unsubscribeChanged = undefined
          refreshBoardSessions = () => {}
          applyBoardSessions([])
        },
      })
      return typeof disposeExtension === 'function' ? disposeExtension : () => {}
    } catch (error) {
      warn('[dsh-notice] 注册任务看板扩展失败', error)
      return () => {}
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject([TASK_BOARD_SERVICE_NAME], (scope) => {
      scope.effect(() => registerTaskBoard(scope), 'dsh-notice: task board integration')
    })
  } else {
    const board = resolveTaskBoard(ctx)
    if (board !== undefined) disposers.push(registerTaskBoard(ctx))
  }

  // --- transport ------------------------------------------------------------

  const registerRoute = (scope) => {
    try {
      const disposeRoute = scope.webServer.register({
        kind: 'exact',
        path: NOTICE_PATH,
        handler(req, res) {
          const connection = resolveService(scope, 'connection') ?? resolveService(ctx, 'connection')
          const rejection = checkAdmission(connection, req)
          if (typeof rejection === 'number') {
            res.writeHead(rejection).end()
            return
          }
          if (req.method !== 'GET') {
            res.writeHead(405).end()
            return
          }
          hub.attach(res, readLastEventId(req))
        },
      })
      return typeof disposeRoute === 'function' ? disposeRoute : () => {}
    } catch (error) {
      warn('[dsh-notice] 注册通知端点失败，系统通知不可用', error)
      return () => {}
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (scope) => {
      scope.effect(() => registerRoute(scope), 'dsh-notice: notification route')
    })
  } else if (resolveService(ctx, 'webServer') && resolveService(ctx, 'connection')) {
    disposers.push(registerRoute(ctx))
  } else {
    warn('[dsh-notice] 注册通知端点失败，系统通知不可用')
  }

  ctx.effect(() => () => {
    disposed = true
    // Teardown releases every resource this row owns, in dependency order:
    // listeners first so no new work arrives, then the transport, then the
    // status-bar effect.
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch (error) { warn('[dsh-notice] 释放资源失败', error) }
    }
    hub.dispose()
    flasher.dispose()
    turns.clear()
    boardSessions.clear()
  }, 'dsh-notice: listeners, transport, and taskbar flashing')
}

/**
 * Whether a `turn/end` value identifies a turn. A malformed payload notifies
 * nothing and must not clear a valid tracked turn.
 * @param turn - the payload's `turn` value.
 * @returns true when the value is a usable turn number.
 */
function turnEndCloses(turn) {
  return Number.isSafeInteger(turn) && turn >= 0 && turnKey('x', turn) !== undefined
}

export default apply
