/**
 * `git status --porcelain=v2 -z --branch` reading and parsing.
 *
 * The parser is a pure function over the command's stdout, which is what makes
 * the awkward parts of the format testable without a repository: rename records
 * carry their original path as a *separate* NUL-terminated field, paths are
 * never quoted under `-z` (so they may contain spaces and any non-ASCII byte),
 * and the branch facts arrive as `#`-prefixed header records.
 *
 * ## How one path becomes one or two entries
 *
 * An ordinary record carries two status characters: `X` for the index against
 * `HEAD`, and `Y` for the working tree against the index. A file that is both
 * staged and modified afterwards has both set, and the contract identifies a
 * change by `(path, area)` precisely so that this produces **two** entries
 * rather than one lossy one.
 *
 * ## What the counts mean
 *
 * `staged`, `worktree`, `untracked`, and `conflicted` partition the change list:
 * every entry belongs to exactly one. An untracked file is therefore counted
 * under `untracked`, not under `worktree`, because a UI badge reading
 * "5 modified" must not include files git has never seen.
 *
 * A conflict (`u` record) is reported as a single entry in the `worktree` area
 * with status `conflicted`. The wire contract admits only two areas, and a
 * conflict is resolved in the working tree; counting it separately keeps it out
 * of both `staged` and `worktree`.
 * @module @local/dsh-git-scm/host/status
 */
import type {
  GitChangeArea,
  GitChangeEntry,
  GitFileStatus,
  GitRepositorySnapshot,
  GitStatusCounts,
} from '../shared/index.js'
import type { DiscoveredRepository } from './discover.js'
import { GitScmError } from './errors.js'
import { type GitExecutable, runGit } from './git.js'
import type { HostServiceView } from './services.js'

/** A parsed status, before it is bound to a repository identity. */
export interface ParsedStatus {
  /** Current branch name; absent on a detached HEAD or an unborn branch. */
  readonly branch: string | undefined
  /** True when HEAD points at a commit rather than a branch. */
  readonly detached: boolean
  /** True when the branch has no commits yet. */
  readonly unborn: boolean
  /** Every changed path, staged entries first, each area sorted by path. */
  readonly changes: readonly GitChangeEntry[]
  readonly counts: GitStatusCounts
  /** True when this repository has staged changes ready to commit. */
  readonly hasStagedChanges: boolean
}

/**
 * Map one porcelain status character to the wire vocabulary.
 * @param code - one character of the `XY` pair.
 * @returns the status, or `undefined` for "unmodified".
 */
function classifyCode(code: string): GitFileStatus | undefined {
  switch (code) {
    case '':
    case '.':
      return undefined
    case 'M':
      return 'modified'
    // A type change (regular file to symlink, say) is a modification to the UI.
    case 'T':
      return 'modified'
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'U':
      return 'conflicted'
    default:
      // An unrecognized code is reported as `unknown` rather than dropped: a
      // silently missing path is worse than one the UI cannot label.
      return 'unknown'
  }
}

/**
 * Split the first `count` space-separated tokens off a record.
 *
 * A record's trailing field is a path, and under `-z` a path may contain
 * spaces, so the path cannot be recovered by splitting on spaces — it is
 * whatever remains after a fixed number of tokens.
 * @param field - one NUL-terminated record.
 * @param count - how many leading tokens the record shape defines.
 * @returns the leading tokens and the unparsed remainder.
 */
function takeTokens(field: string, count: number): { tokens: string[]; rest: string } {
  const tokens: string[] = []
  let index = 0
  for (let taken = 0; taken < count; taken += 1) {
    const space = field.indexOf(' ', index)
    if (space === -1) {
      tokens.push(field.slice(index))
      return { tokens, rest: '' }
    }
    tokens.push(field.slice(index, space))
    index = space + 1
  }
  return { tokens, rest: field.slice(index) }
}

/**
 * Drop the trailing separator git appends to an untracked directory.
 * @param path - a raw path from a status record.
 * @returns the path without trailing slashes.
 */
function trimTrailingSlash(path: string): string {
  let end = path.length
  while (end > 0 && path.charAt(end - 1) === '/') end -= 1
  return path.slice(0, end)
}

/**
 * Append one entry, skipping an unmodified side.
 * @param entries - the accumulator.
 * @param code - the status character for this side.
 * @param area - which side of the index this entry describes.
 * @param path - the repository-relative path.
 * @param from - the previous path, for a rename or copy.
 */
function pushSide(
  entries: GitChangeEntry[],
  code: string,
  area: GitChangeArea,
  path: string,
  from: string | undefined,
): void {
  const status = classifyCode(code)
  if (status === undefined) return
  entries.push(from === undefined ? { path, area, status } : { path, area, status, from })
}

/** Order two entries by path, in byte order so the result is deterministic. */
function byPath(left: GitChangeEntry, right: GitChangeEntry): number {
  if (left.path < right.path) return -1
  if (left.path > right.path) return 1
  return 0
}

/**
 * Parse one `git status --porcelain=v2 -z --branch` stdout stream.
 * @param text - the command's decoded stdout.
 * @returns the branch facts, the change list, and the counts.
 */
export function parsePorcelainV2(text: string): ParsedStatus {
  const entries: GitChangeEntry[] = []
  let branch: string | undefined
  let detached = false
  let unborn = false

  // Under `-z` every record is NUL-terminated and nothing is quoted, so the
  // split is exact — including for a rename, whose original path is the very
  // next field.
  const fields = text.split('\0')

  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field === undefined || field === '') continue
    const kind = field.charAt(0)

    if (kind === '#') {
      // Branch headers are NUL-terminated under `-z` like every other record.
      // They are also split on newlines here, so the parser does not depend on
      // that convention holding for headers specifically — a wrong assumption
      // would silently drop the branch name rather than fail loudly.
      for (const line of field.split('\n')) {
        if (line.startsWith('# branch.oid ')) {
          if (line.slice('# branch.oid '.length) === '(initial)') unborn = true
        } else if (line.startsWith('# branch.head ')) {
          const head = line.slice('# branch.head '.length)
          if (head === '(detached)') detached = true
          else branch = head
        }
      }
      continue
    }

    if (kind === '1') {
      const { tokens, rest } = takeTokens(field, 8)
      const path = trimTrailingSlash(rest)
      if (path === '') continue
      const xy = tokens[1] ?? ''
      pushSide(entries, xy.charAt(0), 'staged', path, undefined)
      pushSide(entries, xy.charAt(1), 'worktree', path, undefined)
      continue
    }

    if (kind === '2') {
      const { tokens, rest } = takeTokens(field, 9)
      const path = trimTrailingSlash(rest)
      // The original path is its own NUL-terminated field, consumed here so the
      // loop does not read it as a record of its own.
      const original = fields[index + 1]
      index += 1
      const from = original === undefined ? undefined : trimTrailingSlash(original)
      if (path === '') continue
      const xy = tokens[1] ?? ''
      pushSide(entries, xy.charAt(0), 'staged', path, from)
      pushSide(entries, xy.charAt(1), 'worktree', path, from)
      continue
    }

    if (kind === 'u') {
      // `u XY sub m1 m2 m3 mW h1 h2 h3 path`
      const { rest } = takeTokens(field, 10)
      const path = trimTrailingSlash(rest)
      if (path === '') continue
      entries.push({ path, area: 'worktree', status: 'conflicted' })
      continue
    }

    if (kind === '?') {
      // `? path`
      const path = trimTrailingSlash(field.slice(2))
      if (path === '') continue
      entries.push({ path, area: 'worktree', status: 'untracked' })
      continue
    }

    // `!` ignored records are not part of the change list.
  }

  // The contract's ordering is exactly "staged entries first, each area sorted
  // by path". The worktree area is therefore sorted as one list, not
  // pre-grouped by status: the client groups by status itself, and a wire list
  // that were only partly sorted would break any consumer that took the
  // contract at its word.
  const staged = entries.filter((entry) => entry.area === 'staged').sort(byPath)
  const worktree = entries.filter((entry) => entry.area === 'worktree').sort(byPath)
  const conflicted = worktree.filter((entry) => entry.status === 'conflicted')
  const untracked = worktree.filter((entry) => entry.status === 'untracked')
  const modified = worktree.filter(
    (entry) => entry.status !== 'conflicted' && entry.status !== 'untracked',
  )

  return {
    branch,
    detached,
    unborn,
    changes: [...staged, ...worktree],
    counts: {
      staged: staged.length,
      worktree: modified.length,
      untracked: untracked.length,
      conflicted: conflicted.length,
    },
    hasStagedChanges: staged.length > 0,
  }
}

/**
 * Read one repository's working-tree snapshot.
 * @param executable - the git resolution cache.
 * @param services - the Host service view.
 * @param repository - the repository the Host itself discovered.
 * @param signal - the request's cancellation.
 * @returns the snapshot, ready to send.
 * @throws {GitScmError} `git-scm/output-too-large` when the status stream
 *   overflowed its ceiling — a clipped stream would parse into a wrong list,
 *   so it is refused rather than reported.
 */
export async function readRepositorySnapshot(
  executable: GitExecutable,
  services: HostServiceView,
  repository: DiscoveredRepository,
  signal?: AbortSignal,
): Promise<GitRepositorySnapshot> {
  const result = await runGit(executable, services, {
    cwd: repository.root,
    args: ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'],
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
  })

  if (result.stdoutTruncated) {
    throw new GitScmError(
      'git-scm/output-too-large',
      `git status for ${repository.repoId} produced more output than the Host will parse`,
    )
  }

  const parsed = parsePorcelainV2(result.stdout)
  return {
    repoId: repository.repoId,
    name: repository.name,
    changes: parsed.changes,
    counts: parsed.counts,
    hasStagedChanges: parsed.hasStagedChanges,
    // An unborn branch keeps its name: git reports it, and a repository created
    // by `git init` has a branch the user expects to see. `unborn` is what says
    // the branch has no commits yet; only a detached HEAD has no name at all.
    ...(parsed.branch === undefined ? {} : { branch: parsed.branch }),
    ...(parsed.detached ? { detached: true } : {}),
    ...(parsed.unborn ? { unborn: true } : {}),
  }
}
