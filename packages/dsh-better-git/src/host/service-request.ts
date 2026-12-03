import { GIT_SCM_MAX_REQUEST_BYTES } from '../shared/index.js'
import { GitScmError, errorMessage } from './errors.js'

/**
 * Read the request body as a JSON object, bounded by the contract's ceiling.
 * @param request - the incoming Fetch request.
 * @returns the parsed object.
 * @throws {GitScmError} `git-scm/invalid-request` for a missing, oversized, or
 *   non-object body.
 */
export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > GIT_SCM_MAX_REQUEST_BYTES) {
      throw new GitScmError(
        'git-scm/invalid-request',
        `the request body exceeds the ${GIT_SCM_MAX_REQUEST_BYTES} byte ceiling`,
      )
    }
  }

  let text: string
  try {
    text = await request.text()
  } catch (error) {
    throw new GitScmError('git-scm/invalid-request', 'the request body could not be read', errorMessage(error))
  }
  if (text.length > GIT_SCM_MAX_REQUEST_BYTES) {
    throw new GitScmError(
      'git-scm/invalid-request',
      `the request body exceeds the ${GIT_SCM_MAX_REQUEST_BYTES} byte ceiling`,
    )
  }
  if (text.trim() === '') {
    throw new GitScmError('git-scm/invalid-request', 'the request body must be a JSON object')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new GitScmError('git-scm/invalid-request', 'the request body must be valid JSON', errorMessage(error))
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GitScmError('git-scm/invalid-request', 'the request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/**
 * Read a required non-empty string field.
 * @param body - the parsed request body.
 * @param field - the field name.
 * @returns the field's value.
 * @throws {GitScmError} `git-scm/invalid-request` when it is absent or empty.
 */
export function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value === '') {
    throw new GitScmError('git-scm/invalid-request', `${field} must be a non-empty string`)
  }
  return value
}

/**
 * Read a required string field that a name validator will further check.
 * Distinct from {@link requireString} only in documentation: the returned value
 * is always passed through `assertSafeName` by the caller.
 * @param body - the parsed request body.
 * @param field - the field name.
 * @returns the field's value.
 */
export function requireString2(body: Record<string, unknown>, field: string): string {
  return requireString(body, field)
}

/** Build the one response shape every route uses. */
export function envelopeResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // A status snapshot is never cacheable: it describes a mutable working
      // tree at one instant.
      'cache-control': 'no-store',
    },
  })
}
