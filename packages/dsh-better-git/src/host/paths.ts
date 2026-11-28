/**
 * Repository-relative path validation — the Host's second safety fence.
 *
 * The browser never sends a filesystem path or a working directory. It sends a
 * path the Host itself put in a status snapshot, and this module is what makes
 * that a *checked* claim rather than a trusted one: a path is refused unless it
 * normalizes to a non-empty relative path that cannot escape its repository
 * root.
 *
 * The rules are deliberately fail-closed:
 *
 * - No empty string, no NUL byte.
 * - No backslash. Every path the Host emits uses `/` as its separator on every
 *   platform, so a backslash is either a client bug or an attempt to smuggle a
 *   Windows separator past the checks below.
 * - No absolute path, POSIX or drive-letter.
 * - `..` may only cancel a segment that was already consumed. A `..` that would
 *   climb above the repository root refuses the whole path rather than being
 *   clamped, because clamping would silently act on a different file.
 * @module @local/dsh-git-scm/host/paths
 */
import { isAbsolute, relative, sep } from 'node:path'

import { GitScmError } from './errors.js'

/**
 * Normalize one repository-relative path.
 * @param input - the candidate, typed `unknown` because it arrives from the wire.
 * @returns the normalized `/`-separated path, or `undefined` when it is not a
 *   path this Host will act on.
 */
export function normalizeRepoPath(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined
  if (input === '') return undefined
  if (input.includes('\0')) return undefined
  if (input.includes('\\')) return undefined
  if (isAbsolute(input)) return undefined
  if (/^[A-Za-z]:/.test(input)) return undefined

  const segments: string[] = []
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length === 0) return undefined
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.length === 0 ? undefined : segments.join('/')
}

/**
 * Normalize one path or refuse the request.
 * @param input - the candidate.
 * @param field - request field name, used in the refusal message.
 * @returns the normalized path.
 * @throws {GitScmError} `git-scm/path-outside-repository` when it is not one.
 */
export function assertRepoPath(input: unknown, field: string): string {
  const normalized = normalizeRepoPath(input)
  if (normalized === undefined) {
    throw new GitScmError(
      'git-scm/path-outside-repository',
      `${field} is not a repository-relative path inside the repository`,
    )
  }
  return normalized
}

/**
 * Normalize a non-empty list of paths, dropping duplicates.
 * @param input - the candidate list.
 * @param field - request field name, used in refusal messages.
 * @returns the normalized, de-duplicated paths in request order.
 * @throws {GitScmError} `git-scm/invalid-request` for a malformed list, or
 *   `git-scm/path-outside-repository` for one bad member.
 */
export function assertRepoPaths(input: unknown, field: string): readonly string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new GitScmError(
      'git-scm/invalid-request',
      `${field} must be a non-empty array of repository-relative paths`,
    )
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const candidate of input) {
    const path = assertRepoPath(candidate, `${field} entry`)
    if (seen.has(path)) continue
    seen.add(path)
    normalized.push(path)
  }
  return normalized
}

/**
 * Validate the opaque repository identity the client echoes back.
 *
 * This is **not** a path check, because `repoId` is never interpreted as a
 * path: the Host looks it up in the repository set it discovered itself during
 * the same request. The only thing worth refusing here is a value that could
 * not have come from a discovery pass.
 * @param input - the candidate identity.
 * @returns the identity, unchanged.
 * @throws {GitScmError} `git-scm/invalid-request` when it is not a usable key.
 */
export function assertRepoId(input: unknown): string {
  if (typeof input !== 'string' || input === '' || input.includes('\0')) {
    throw new GitScmError('git-scm/invalid-request', 'repoId must be a non-empty string')
  }
  return input
}

/**
 * Test whether one absolute path stays inside a root.
 *
 * A second, independent check on the absolute paths the Host composes for git:
 * even if a future caller forgot to normalize, a path that resolves outside the
 * repository root never reaches `git`.
 * @param root - absolute repository root.
 * @param candidate - absolute candidate path.
 * @returns true when the candidate is the root itself or below it.
 */
export function isWithinRoot(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate)
  if (relativePath === '') return true
  if (isAbsolute(relativePath)) return false
  return relativePath !== '..' && !relativePath.startsWith(`..${sep}`)
}
