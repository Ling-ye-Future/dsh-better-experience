import { type GitCommitIdentity, type GitCommitFilesValue, type GitIdentityDefaultValue, type GitIdentityLibrary, type GitLogValue, type GitOutputValue, type GitRefsValue, type GitStashListValue, type GitShowFileValue } from '../shared/index.js'
import { GitScmClientError, isAbortError } from './errors.js'

/**
 * Run one request, releasing its controller when it settles.
 *
 * An abort is reported as `null` rather than thrown: cancellation is the
 * caller's own doing, and a panel that is going away must not paint a failure
 * banner over itself on the way out.
 * @param ctrl - the request's controller.
 * @param send - the request, given its signal.
 * @param register - the in-flight set this request belongs to.
 * @returns the result, or `null` when it was cancelled.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isStashListValue(value: unknown): value is GitStashListValue {
  return isRecord(value) && Array.isArray(value['entries'])
}

export function isLogValue(value: unknown): value is GitLogValue {
  if (!isRecord(value) || !Array.isArray(value['commits']) || typeof value['truncated'] !== 'boolean') return false
  const next = value['nextSkip']
  return next === undefined || next === null || (typeof next === 'number' && Number.isSafeInteger(next) && next > 0)
}

export function isRefsValue(value: unknown): value is GitRefsValue {
  return (
    isRecord(value) &&
    Array.isArray(value['branches']) &&
    Array.isArray(value['remoteBranches']) &&
    Array.isArray(value['tags']) &&
    Array.isArray(value['remotes'])
  )
}

export function isOutputValue(value: unknown): value is GitOutputValue {
  return isRecord(value) && Array.isArray(value['entries'])
}

/**
 * Guard for the commit-files route's value.
 *
 * Only `files` is checked, matching `isLogValue`'s shape: the guard is the
 * trust boundary at the network edge, not a validator of every entry, and the
 * component reads `path`/`status` defensively through the same helpers the
 * change list already uses.
 */
export function isCommitFilesValue(value: unknown): value is GitCommitFilesValue {
  return isRecord(value) && Array.isArray(value['files'])
}

/**
 * Guard for the show-file route's value.
 *
 * `missing` and `binary` are the two fields the gap reader branches on, so a
 * body that does not state them is refused here rather than reaching a renderer
 * that would have to guess — the same fail-closed rule `isLogValue` applies to
 * `truncated`. The remaining fields (`text`, `rev`, `path`) are read by the
 * renderer defensively.
 */
export function isShowFileValue(value: unknown): value is GitShowFileValue {
  return (
    isRecord(value) &&
    typeof value['text'] === 'string' &&
    typeof value['missing'] === 'boolean' &&
    typeof value['binary'] === 'boolean'
  )
}

export async function run<Value>(
  ctrl: AbortController,
  send: (signal: AbortSignal) => Promise<Value>,
  register: Set<AbortController>,
): Promise<Value | null> {
  register.add(ctrl)
  try {
    return await send(ctrl.signal)
  } catch (error) {
    if (isAbortError(error)) return null
    throw error
  } finally {
    register.delete(ctrl)
  }
}

export function isCommitIdentity(value: unknown): value is GitCommitIdentity {
  return isRecord(value) && typeof value['name'] === 'string' && typeof value['email'] === 'string'
}

export function isIdentityLibrary(value: unknown): value is GitIdentityLibrary {
  return isRecord(value) && typeof value['revision'] === 'string' && typeof value['canManage'] === 'boolean' &&
    Array.isArray(value['profiles']) && value['profiles'].every((entry: unknown) =>
      isRecord(entry) && typeof entry['id'] === 'string' && isCommitIdentity(entry))
}

export function isIdentityDefault(value: unknown): value is GitIdentityDefaultValue {
  return isRecord(value) && typeof value['identitySaved'] === 'boolean' &&
    (value['defaultIdentity'] === null || isCommitIdentity(value['defaultIdentity']))
}

export function identityConflictError(): GitScmClientError {
  return new GitScmClientError({ kind: 'failure', code: 'git-scm/identity-conflict', message: '' })
}
