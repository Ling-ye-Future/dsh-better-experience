import { GIT_SCM_LOG_LIMITS, type GitCommitFileEntry, type GitFileStatus, type GitLogCommit, type GitRef, type GitRemoteInfo, type GitResetMode } from '../shared/index.js'
import { type DiscoveredRepository } from './discover.js'
import { GitScmError } from './errors.js'
import { GitExecutable, runGit, type GitRunResult } from './git.js'
import { type HostServiceView } from './services.js'

/**
 * The only shape a caller-supplied commit hash may have: a plain hexadecimal
 * object id.
 *
 * Both bounds matter. The lower one lets the client send the abbreviated hash
 * its history page showed it; the upper one is git's own object-id width. What
 * the pattern excludes is the point — `HEAD~1`, `main^`, `--foo`, `origin/main`,
 * `hash:path`, and every other revision expression is refused before git sees
 * anything, so the resolution step is the only thing that can widen a hash into
 * a revision.
 */
export const OBJECT_ID = /^[0-9a-fA-F]{4,64}$/

/** The canonical form {@link GitScmHost} requires before it hands git a hash. */
export const CANONICAL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * Read the reset mode, which is a closed set rather than free text.
 *
 * The value is interpolated into the argument `--<mode>`, so an unvalidated
 * mode would be an option-injection hole; only the three documented modes are
 * ever spelled into that argument.
 * @param input - the caller-supplied mode.
 * @returns the mode.
 * @throws {GitScmError} `git-scm/invalid-request` for anything else.
 */
export function readResetMode(input: unknown): GitResetMode {
  if (input !== 'soft' && input !== 'mixed' && input !== 'hard') {
    throw new GitScmError('git-scm/invalid-request', 'mode must be "soft", "mixed", or "hard"')
  }
  return input
}

/**
 * Take the first non-empty line of a command's output.
 * @param text - the command's stdout or stderr.
 * @returns the line, or `undefined` when there is none.
 */
export function firstLine(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

// ── Stage 2: history, refs, and diagnostics ──────────────────────────────────

/** Both fields and fixed-width records use Git's NUL termination. */
const LOG_FIELD = '\u0000'

/** The refs of one repository, plus the name set the log route's fence checks against. */
interface RefListing {
  readonly refs: readonly GitRef[]
  readonly names: ReadonlySet<string>
}

/**
 * Read every branch, remote-tracking branch, and tag of a repository.
 * @param executable - the git resolution cache.
 * @param services - the Host service view.
 * @param repository - the repository to read.
 * @param signal - the request's cancellation.
 * @returns the refs and the set of names they may be addressed by.
 */
export async function listRefs(
  executable: GitExecutable,
  services: HostServiceView,
  repository: DiscoveredRepository,
  signal?: AbortSignal,
): Promise<RefListing> {
  const result = await runGit(executable, services, {
    cwd: repository.root,
    // %(objectname) for the hash; %(refname:short) gives `main`,
    // `origin/main`, and `v1.2` without the `refs/…` prefix.
    args: [
      'for-each-ref',
      '--format=%(objectname)%09%(refname:short)%09%(refname)',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ],
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
  })

  const refs: GitRef[] = []
  const names = new Set<string>()
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const tab = trimmed.indexOf('\t')
    if (tab < 0) continue
    const hash = trimmed.slice(0, tab)
    const rest = trimmed.slice(tab + 1)
    const shortTab = rest.indexOf('\t')
    if (shortTab < 0) continue
    const short = rest.slice(0, shortTab)
    const full = rest.slice(shortTab + 1)
    const kind: GitRef['kind'] | undefined = full.startsWith('refs/heads/')
      ? 'branch'
      : full.startsWith('refs/remotes/')
        ? 'remote-branch'
        : full.startsWith('refs/tags/')
          ? 'tag'
          : undefined
    if (kind === undefined || hash === '') continue
    const remote =
      kind === 'remote-branch' && short.includes('/') ? short.slice(0, short.indexOf('/')) : undefined
    names.add(short)
    refs.push({
      name: short,
      kind,
      hash,
      ...(remote === undefined ? {} : { remote }),
    })
  }
  return { refs, names }
}

/**
 * Read the configured remotes of a repository.
 * @param executable - the git resolution cache.
 * @param services - the Host service view.
 * @param repository - the repository to read.
 * @param signal - the request's cancellation.
 * @returns one entry per remote, fetch and push URLs included.
 */
export async function listRemotes(
  executable: GitExecutable,
  services: HostServiceView,
  repository: DiscoveredRepository,
  signal?: AbortSignal,
): Promise<readonly GitRemoteInfo[]> {
  const result = await runGit(executable, services, {
    cwd: repository.root,
    args: ['remote', '-v'],
    readOnly: true,
    sensitive: true,
    ...(signal === undefined ? {} : { signal }),
  })

  const byName = new Map<string, { fetchUrl?: string; pushUrl?: string }>()
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const tab = trimmed.indexOf('\t')
    if (tab < 0) continue
    const name = trimmed.slice(0, tab)
    const rest = trimmed.slice(tab + 1)
    // `git remote -v` prints `<url>\t(fetch|push)`.
    const url = rest.replace(/\s+\((fetch|push)\)$/, '')
    const direction = rest.endsWith('(push)') ? 'pushUrl' : 'fetchUrl'
    const entry = byName.get(name) ?? {}
    if (entry[direction] === undefined) entry[direction] = url
    byName.set(name, entry)
  }

  return [...byName.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, urls]) => ({
      name,
      fetchUrl: urls.fetchUrl ?? '',
      pushUrl: urls.pushUrl ?? urls.fetchUrl ?? '',
    }))
}

/** Decode complete NUL-delimited records; clipping must never look like EOF. */
export function logFields(result: GitRunResult, width: number): string[] {
  if (result.stdoutTruncated) {
    throw new GitScmError('git-scm/output-too-large', 'git log produced more output than the Host will parse')
  }
  if (result.stdout === '') return []
  const fields = result.stdout.split(LOG_FIELD)
  if (fields.pop() !== '' || fields.length % width !== 0) {
    throw new GitScmError('git-scm/git-failed', 'git log returned an incomplete record')
  }
  return fields
}

/** Parse the seven metadata fields of each commit in Git traversal order. */
export function parseLog(fields: readonly string[]): GitLogCommit[] {
  const commits: GitLogCommit[] = []
  for (let offset = 0; offset < fields.length; offset += 7) {
    const [hash, abbreviated, parents, author, email, at, subject] = fields.slice(offset, offset + 7)
    if (hash === undefined || !CANONICAL_OBJECT_ID.test(hash) || subject === undefined) {
      throw new GitScmError('git-scm/git-failed', 'git log returned an invalid record')
    }
    const date = Number.parseInt(at ?? '', 10)
    commits.push({
      hash,
      abbreviatedHash: abbreviated ?? hash.slice(0, 7),
      parents: parents === undefined || parents === '' ? [] : parents.split(' '),
      author: author ?? '',
      authorEmail: email ?? '',
      date: Number.isFinite(date) ? date * 1000 : 0,
      subject,
      refs: [],
    })
  }
  return commits
}

/**
 * Parse a `git diff-tree --name-status -z` stream into commit file entries.
 *
 * The `-z` form is the only one that survives arbitrary filenames: the plain
 * form quotes a path containing a newline, a quote, or non-ASCII bytes, and no
 * amount of unquoting on this side recovers the original reliably. Here every
 * record ends at a NUL and paths are never quoted, so the split is exact.
 *
 * The record grammar is positional, which is why this is a walk rather than a
 * `split('\0')`: a status letter introduces the record, and the number of paths
 * that follow depends on the letter. `R` and `C` carry **two** paths — the old
 * one first, then the new one — while every other letter carries one. Reading
 * fields by index would therefore mis-align the entire stream the moment a
 * rename appears, so the cursor advances by however many paths the letter
 * claims and an empty field is skipped rather than interpreted.
 * @param stdout - the raw NUL-separated body.
 * @returns one entry per touched path, in the order git reported them.
 */
export function parseNameStatus(stdout: string): GitCommitFileEntry[] {
  const fields = stdout.split('\0')
  const entries: GitCommitFileEntry[] = []
  let index = 0
  while (index < fields.length) {
    const status = fields[index] ?? ''
    index += 1
    if (status === '') continue

    const letter = status[0] ?? ''
    // Only a rename or a copy names two paths; every other record names one.
    const pathCount = letter === 'R' || letter === 'C' ? 2 : 1
    const paths: string[] = []
    for (let taken = 0; taken < pathCount; taken += 1) {
      const value = fields[index] ?? ''
      index += 1
      paths.push(value)
    }

    const destination = paths[paths.length - 1] ?? ''
    // A record whose destination is empty cannot describe a file; skipping it
    // keeps a stray separator from producing an entry with a path of ''.
    if (destination === '') continue

    const mapped = mapNameStatus(letter)
    // The source path is only meaningful for the two record types that have
    // one, so every other status reports no `from` at all rather than a
    // duplicate of its own path.
    const from = pathCount === 2 ? paths[0] : undefined
    entries.push({
      path: destination,
      status: mapped,
      ...(from === undefined || from === '' ? {} : { from }),
    })
  }
  return entries
}

/**
 * Parse a `git diff-tree --numstat -z` stream into per-path line counts.
 *
 * `-z` is used for the same reason {@link parseNameStatus} uses it: it is the
 * only form that survives an arbitrary filename, so a path containing a newline,
 * a quote, or non-ASCII bytes is never quoted and never needs unquoting here.
 *
 * The record grammar is positional and differs between the two shapes git
 * prints. An ordinary record is `N\tM\t<path>` — the two counts, then the one
 * path. A rename or a copy is `N\tM\t\0<old>\0<new>`: the counts are followed by
 * an **empty** field, then two paths, because `--numstat` prints the pre-image
 * and post-image names in the same order `--name-status` does. The key is
 * therefore the **new** path: that is the path the file has now, the one
 * {@link GitCommitFileEntry.path} names, and the one a rename is looked up by —
 * keying on the old name would leave every rename in the list uncounted.
 *
 * A count of `-` means git could not count the body (it is binary), and such a
 * record is left **out of the map** rather than stored as `0`. Absence is how
 * this contract already says "not known" — see `GitChangeEntry.binary` — and a
 * `0` here would be a claim that the file changed by nothing, which is a
 * different and false statement. A record that does not parse is skipped for the
 * same reason `mapNameStatus` maps an unknown letter instead of throwing: a
 * shape this parser has not seen must not take down the whole file list.
 * @param stdout - the raw NUL-separated body.
 * @returns the counts per new path, omitting every path git could not count.
 */
export function parseNumstat(
  stdout: string,
): ReadonlyMap<string, { readonly additions: number; readonly deletions: number }> {
  const counts = new Map<string, { readonly additions: number; readonly deletions: number }>()
  const fields = stdout.split('\0')
  let index = 0
  while (index < fields.length) {
    const record = fields[index] ?? ''
    index += 1
    if (record === '') continue

    // The counts are the first two tab-separated fields; whatever follows the
    // second tab is either the single path or nothing at all.
    const firstTab = record.indexOf('\t')
    if (firstTab === -1) continue
    const secondTab = record.indexOf('\t', firstTab + 1)
    if (secondTab === -1) continue

    const additions = Number.parseInt(record.slice(0, firstTab), 10)
    const deletions = Number.parseInt(record.slice(firstTab + 1, secondTab), 10)
    // `-` parses to NaN, and so does any other unreadable count. Writing NaN
    // into the map would put a non-number into the contract, so the record is
    // dropped instead: absence means "not countable".
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue

    let path = record.slice(secondTab + 1)
    if (path === '') {
      // A rename or copy: the pre-image name is one field, the post-image name
      // the next. The trailing empty field after the pair is consumed by the
      // caller's own empty-field skip.
      index += 1
      path = fields[index] ?? ''
      index += 1
    }
    // A record naming no destination cannot be attributed to a file, so it is
    // skipped rather than keyed under ''.
    if (path === '') continue

    counts.set(path, { additions, deletions })
  }
  return counts
}

/**
 * Map one `--name-status` letter onto the contract's status vocabulary.
 *
 * `T` is a type change — a file becoming a symlink, or a regular file becoming
 * a submodule — and is reported as `modified`, because that is what a user sees:
 * the path was there before and is there now, with different content or kind.
 * An unrecognized letter becomes `unknown` rather than throwing, so a future
 * git that adds a status does not break the whole file list.
 * @param letter - the status letter git printed.
 * @returns the contract's status.
 */
function mapNameStatus(letter: string): GitFileStatus {
  switch (letter) {
    case 'A':
      return 'added'
    case 'M':
      return 'modified'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'modified'
    default:
      return 'unknown'
  }
}

/** Attach the refs that point at each commit, mutating the list in place. */
export function attachRefs(commits: readonly GitLogCommit[], refs: readonly GitRef[]): void {
  if (refs.length === 0 || commits.length === 0) return
  const byHash = new Map<string, GitRef[]>()
  for (const ref of refs) {
    const list = byHash.get(ref.hash)
    if (list === undefined) byHash.set(ref.hash, [ref])
    else list.push(ref)
  }
  for (const commit of commits) {
    const pointing = byHash.get(commit.hash)
    if (pointing !== undefined) {
      ;(commit as unknown as { refs: readonly GitRef[] }).refs = pointing
    }
  }
}

/** Clamp the caller's limit into the contract's range. */
export function clampLimit(value: unknown): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : GIT_SCM_LOG_LIMITS.defaultCount
  return Math.max(1, Math.min(parsed, GIT_SCM_LOG_LIMITS.maxCount))
}

/** Clamp the caller's skip into a safe paging offset. */
export function clampSkip(value: unknown): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.max(0, parsed)
}

/** Trim free-text filters; `undefined` when the caller sent nothing usable. */
export function normalizeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Case-insensitive substring match over the fields a search box targets. */
export function matchesAny(commit: GitLogCommit, needle: string): boolean {
  const hay = `${commit.author}\u0000${commit.authorEmail}\u0000${commit.subject}`.toLowerCase()
  return hay.includes(needle.toLowerCase())
}

/** Case-insensitive substring match over author and email. */
export function matchesAuthor(commit: GitLogCommit, needle: string): boolean {
  const hay = `${commit.author}\u0000${commit.authorEmail}`.toLowerCase()
  return hay.includes(needle.toLowerCase())
}
