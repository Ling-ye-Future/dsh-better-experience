/**
 * Failure classification for the browser half.
 *
 * Two different things can go wrong on a call to the Host's `/api` routes, and
 * they must not be conflated:
 *
 * - **Transport failure** — the request never reached a route handler, or the
 *   fence in front of it refused. The Host answers 401/403 (not authenticated),
 *   404 (no such route: the Host half is not loaded), 413 (body over the
 *   ceiling), or something else unexpected. There is no envelope to read, so the
 *   HTTP status is the only signal and the UI must say so.
 * - **Business failure** — the route ran and answered `200` with
 *   `{ ok: false, code, message, detail? }`. The Host returns 200 for these on
 *   purpose, so a client that switched on the status code would report success
 *   for a rejected commit.
 *
 * Everything here is pure: no DOM, no fetch, no React. That is what lets the
 * classification be unit-tested directly.
 * @module @local/dsh-git-scm/client/errors
 */

import type { GitScmErrorCode, GitScmFailure, GitScmResult } from '../shared/index.js'
import type { GitScmLocaleKey } from './locales.js'

/** Which of the failure families a call produced. */
export type GitScmFailureKind =
  /** The route answered below the envelope, or the fence refused the request. */
  | 'transport'
  /** The request never produced a response. */
  | 'network'
  /** A response arrived but its body was not a `GitScmResult` envelope. */
  | 'unrecognized'
  /** The route answered `{ ok: false, code, message }`. */
  | 'failure'

/** Every field a {@link GitScmClientError} carries. */
export interface GitScmClientErrorInfo {
  readonly kind: GitScmFailureKind
  /** The Host's stable code, when the envelope carried one. */
  readonly code?: GitScmErrorCode
  /** The Host's non-localized message, or a synthesized one for transport cases. */
  readonly message: string
  /** Verbatim git stderr, when the Host disclosed it. */
  readonly detail?: string
  /** The HTTP status, for the transport family. */
  readonly status?: number
}

/**
 * The one error type this client throws.
 *
 * A single type carrying a discriminant is deliberate: the panel maps it to
 * localized copy in exactly one place, and a caller that only wants "did it
 * work" reads `kind`.
 */
export class GitScmClientError extends Error {
  /** Which failure family produced this error. */
  readonly kind: GitScmFailureKind
  /** The Host's stable code, when there was one. */
  readonly code: GitScmErrorCode | undefined
  /** Verbatim git stderr, when the Host disclosed it. */
  readonly detail: string | undefined
  /** The HTTP status, for the transport family. */
  readonly status: number | undefined

  /**
   * @param info - the classified failure.
   */
  constructor(info: GitScmClientErrorInfo) {
    super(info.message)
    this.name = 'GitScmClientError'
    this.kind = info.kind
    this.code = info.code
    this.detail = info.detail
    this.status = info.status
  }
}

/**
 * Whether a thrown value is an abort rather than a real failure.
 *
 * A cancelled request is not an error the user should see: the panel aborts on
 * unmount and on tab teardown, and both would otherwise paint a failure banner
 * over a panel that is going away. `DOMException` is checked by name rather than
 * by `instanceof` because the name is the stable part across environments.
 * @param error - the thrown value.
 * @returns whether it came from an aborted request.
 */
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const name: unknown = (error as { readonly name?: unknown }).name
  return name === 'AbortError'
}

/** The HTTP-status cases the fence can produce that deserve their own copy. */
export type GitScmTransportCase = 'unauthorized' | 'routeMissing' | 'tooLarge' | 'transport'

/**
 * Classify an HTTP status from a call that produced no usable envelope.
 *
 * 401 and 403 are the same outcome for this UI (re-authenticate), and both are
 * separated from a generic transport failure because the user's next action
 * differs.
 * @param status - the response status.
 * @returns the transport case to localize.
 */
export function classifyHttpStatus(status: number): GitScmTransportCase {
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 404) return 'routeMissing'
  if (status === 413) return 'tooLarge'
  return 'transport'
}

/**
 * Read a decoded response body as a `GitScmResult` envelope.
 *
 * The check is structural and total: anything that is not an object carrying a
 * boolean `ok` is rejected, so a stray HTML error page or an empty body becomes
 * `unrecognized` instead of being trusted as success. A success envelope whose
 * `value` is absent still passes — `value: undefined` is the envelope's shape,
 * and every route in this contract returns a value.
 * @param value - the decoded JSON body, of unknown shape.
 * @returns the envelope, or `null` when the body is not one.
 */
export function readEnvelope(value: unknown): GitScmResult<unknown> | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (record['ok'] === true) return { ok: true, value: record['value'] }
  if (record['ok'] !== false) return null
  const code = record['code']
  const message = record['message']
  if (typeof code !== 'string' || typeof message !== 'string') return null
  const detail = record['detail']
  return typeof detail === 'string'
    ? { ok: false, code: code as GitScmErrorCode, message, detail }
    : { ok: false, code: code as GitScmErrorCode, message }
}

/**
 * Build the error for a `{ ok: false }` envelope.
 * @param failure - the envelope's failure branch.
 * @returns the classified error.
 */
export function failureError(failure: GitScmFailure): GitScmClientError {
  return new GitScmClientError(
    failure.detail === undefined
      ? { kind: 'failure', code: failure.code, message: failure.message }
      : { kind: 'failure', code: failure.code, message: failure.message, detail: failure.detail },
  )
}

/**
 * Build the error for a response that never reached a route handler.
 * @param status - the HTTP status.
 * @param message - a synthesized, non-localized message.
 * @returns the classified error.
 */
export function transportError(status: number, message: string): GitScmClientError {
  return new GitScmClientError({ kind: 'transport', status, message })
}

/**
 * Build the error for a request that produced no response at all.
 * @param message - a synthesized, non-localized message.
 * @returns the classified error.
 */
export function networkError(message: string): GitScmClientError {
  return new GitScmClientError({ kind: 'network', message })
}

/**
 * Build the error for a response body that was not an envelope.
 * @param status - the HTTP status the body arrived with.
 * @returns the classified error.
 */
export function unrecognizedError(status: number): GitScmClientError {
  return new GitScmClientError({
    kind: 'unrecognized',
    status,
    message: `git-scm: unrecognized response body (HTTP ${String(status)})`,
  })
}

/**
 * Map a stable Host error code to its dictionary key.
 *
 * Total over {@link GitScmErrorCode} on purpose: a new code on the wire becomes
 * a compile error here rather than a blank label in the panel.
 * @param code - the code the Host reported.
 * @returns the key to translate.
 */
export function errorCodeKey(code: GitScmErrorCode): GitScmLocaleKey {
  switch (code) {
    case 'git-scm/git-unavailable':
      return 'error.gitUnavailable'
    case 'git-scm/session-unavailable':
      return 'error.sessionUnavailable'
    case 'git-scm/no-repository':
      return 'error.noRepository'
    case 'git-scm/repository-unavailable':
      return 'error.repositoryUnavailable'
    case 'git-scm/invalid-request':
      return 'error.invalidRequest'
    case 'git-scm/path-outside-repository':
      return 'error.pathOutsideRepository'
    case 'git-scm/nothing-staged':
      return 'error.nothingStaged'
    case 'git-scm/ai-unavailable':
      return 'error.aiUnavailable'
    case 'git-scm/ai-failed':
      return 'error.aiFailed'
    case 'git-scm/no-changes':
      return 'error.noChanges'
    case 'git-scm/empty-message':
      return 'error.emptyMessage'
    case 'git-scm/identity-invalid':
      return 'error.identityInvalid'
    case 'git-scm/identity-conflict':
      return 'error.identityConflict'
    case 'git-scm/identity-unavailable':
      return 'error.identityUnavailable'
    case 'git-scm/identity-save-failed':
      return 'error.identitySaveFailed'
    case 'git-scm/identity-duplicate':
      return 'error.identityDuplicate'
    case 'git-scm/identity-limit':
      return 'error.identityLimit'
    case 'git-scm/git-failed':
      return 'error.gitFailed'
    case 'git-scm/timeout':
      return 'error.timeout'
    case 'git-scm/output-too-large':
      return 'error.outputTooLarge'
    case 'git-scm/sync-conflict':
      return 'error.syncConflict'
    case 'git-scm/no-upstream':
      return 'error.noUpstream'
    case 'git-scm/checkout-conflict':
      return 'error.checkoutConflict'
    case 'git-scm/branch-not-found':
      return 'error.branchNotFound'
    case 'git-scm/remote-already-exists':
      return 'error.remoteAlreadyExists'
    case 'git-scm/remote-not-found':
      return 'error.remoteNotFound'
    case 'git-scm/remote-url-invalid':
      return 'error.remoteUrlInvalid'
    case 'git-scm/remote-config-conflict':
      return 'error.remoteConfigConflict'
    case 'git-scm/remote-config-failed':
      return 'error.remoteConfigFailed'
    case 'git-scm/clone-refused':
      return 'error.cloneRefused'
    case 'git-scm/init-refused':
      return 'error.initRefused'
    case 'git-scm/revert-conflict':
      return 'error.revertConflict'
    case 'git-scm/commit-unreachable':
      return 'error.commitUnreachable'
    case 'git-scm/commit-not-found':
      return 'error.commitNotFound'
    case 'git-scm/privacy-findings':
      return 'error.privacyFindings'
    case 'git-scm/internal':
      return 'error.internal'
  }
}

/** How the panel should present one error. */
export interface GitScmErrorDisplay {
  /** The dictionary key carrying the localized headline. */
  readonly key: GitScmLocaleKey
  /** Template parameters for that key. */
  readonly params: Readonly<Record<string, string | number>>
  /**
   * The non-localized text to disclose under a "details" toggle. Present only
   * when there is something the localized copy cannot express: the Host's own
   * message, and git's stderr when it disclosed it.
   */
  readonly detail?: string
}

/**
 * Decide what the panel shows for a failed call.
 *
 * The Host's `message` is not localized, so it is never the headline — it is
 * disclosed as detail instead. A failure whose code is absent or unrecognized
 * still gets a localized headline rather than rendering nothing.
 * @param error - the classified failure.
 * @returns the localized headline and the optional diagnostic text.
 */
export function describeError(error: GitScmClientError): GitScmErrorDisplay {
  const base = error.kind === 'failure' && error.code !== undefined
    ? { key: errorCodeKey(error.code), params: {} as Readonly<Record<string, string | number>> }
    : transportDisplay(error)
  const detail = joinDetail(error)
  return detail === undefined ? base : { ...base, detail }
}

/**
 * The headline for a failure that carried no usable Host code.
 * @param error - the classified failure.
 * @returns the key and its parameters.
 */
function transportDisplay(error: GitScmClientError): {
  readonly key: GitScmLocaleKey
  readonly params: Readonly<Record<string, string | number>>
} {
  if (error.kind === 'network') return { key: 'error.network', params: {} }
  if (error.kind === 'unrecognized') return { key: 'error.unrecognized', params: {} }
  if (error.kind === 'transport') {
    const status = error.status ?? 0
    switch (classifyHttpStatus(status)) {
      case 'unauthorized':
        return { key: 'error.unauthorized', params: {} }
      case 'routeMissing':
        return { key: 'error.routeMissing', params: {} }
      case 'tooLarge':
        return { key: 'error.tooLarge', params: {} }
      case 'transport':
        return { key: 'error.transport', params: { status } }
    }
  }
  return { key: 'error.internal', params: {} }
}

/**
 * Combine the Host's message and its disclosed stderr into one disclosure body.
 *
 * A transport failure's synthesized message is dropped: the localized headline
 * already says everything it says, and repeating the route path adds noise.
 * @param error - the classified failure.
 * @returns the text to disclose, or `undefined` when there is nothing extra.
 */
function joinDetail(error: GitScmClientError): string | undefined {
  const parts: string[] = []
  if (error.kind === 'failure' || error.kind === 'unrecognized' || error.kind === 'network') {
    if (error.message !== '') parts.push(error.message)
  }
  if (error.detail !== undefined && error.detail !== '') parts.push(error.detail)
  if (parts.length === 0) return undefined
  return parts.join('\n\n')
}
