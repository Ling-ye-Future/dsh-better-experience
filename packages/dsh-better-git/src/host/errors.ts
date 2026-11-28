/**
 * One error type for every Host-side refusal, carrying the wire code.
 *
 * The routes answer with a {@link GitScmResult} envelope, so an operation never
 * throws past the route boundary: it throws a {@link GitScmError}, the route
 * converts it, and the code is the one the client switches on. Keeping the code
 * on the error rather than at each call site is what stops every failure from
 * collapsing into `internal`.
 * @module @local/dsh-git-scm/host/errors
 */
import { gitScmFailure, type GitScmErrorCode, type GitScmFailure } from '../shared/index.js'

/** Longest git stderr retained in an envelope's `detail`, in characters. */
const DETAIL_LIMIT = 4096

/**
 * A refusal the Host can classify.
 *
 * `detail` carries verbatim git stderr when there was any, so the UI can offer
 * a diagnostic disclosure instead of a paraphrase.
 */
export class GitScmError extends Error {
  /** The stable wire code the client switches on. */
  readonly code: GitScmErrorCode
  /** Verbatim diagnostic text, trimmed and bounded; absent when there is none. */
  readonly detail: string | undefined

  /**
   * @param code - stable wire code.
   * @param message - human-readable, non-localized summary.
   * @param detail - verbatim git stderr or provider diagnostic, when available.
   */
  constructor(code: GitScmErrorCode, message: string, detail?: string) {
    super(message)
    this.name = 'GitScmError'
    this.code = code
    this.detail = detail === undefined ? undefined : truncateDetail(detail)
  }
}

/**
 * Bound and trim a diagnostic string so one failing command cannot inflate a
 * response body.
 * @param text - raw diagnostic text.
 * @returns the trimmed text, truncated to the detail ceiling.
 */
export function truncateDetail(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= DETAIL_LIMIT ? trimmed : `${trimmed.slice(0, DETAIL_LIMIT)}…`
}

/**
 * Read a message off an unknown thrown value.
 * @param error - the thrown value.
 * @returns its message, or its string form.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Convert any thrown value into the wire failure envelope.
 * @param error - the thrown value.
 * @returns a classified failure, never a bare `internal` when a code was known.
 */
export function toFailure(error: unknown): GitScmFailure {
  if (error instanceof GitScmError) {
    return gitScmFailure(error.code, error.message, error.detail)
  }
  return gitScmFailure('git-scm/internal', errorMessage(error))
}
