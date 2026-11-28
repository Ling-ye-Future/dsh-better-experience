/**
 * Change-list presentation logic: grouping, path splitting, and status badges.
 *
 * The wire contract describes a change as `(path, area, status)`. The panel shows
 * it as one row inside one of four groups, and every decision that maps between
 * the two lives here rather than inside a component, so it can be tested without
 * a DOM.
 *
 * ## Why `(path, area)` and not `path`
 *
 * One path can appear twice — staged *and* modified — which the contract states
 * explicitly. Keying a list by path alone would collapse those two rows into one
 * and make React reuse the wrong element, so {@link changeIdentity} keys by both.
 *
 * ## Why grouping is by `status` first, then `area`
 *
 * `untracked` and `conflicted` are their own groups because they are their own
 * user problems: an untracked path has no HEAD side to diff against, and a
 * conflicted path is mid-merge. Everything else is split by which side of the
 * index it sits on.
 * @module @local/dsh-git-scm/client/changes
 */

import type {
  GitChangeArea,
  GitChangeEntry,
  GitFileStatus,
  GitRepositorySnapshot,
  GitStatusCounts,
} from '../shared/index.js'
import type { GitScmLocaleKey } from './locales.js'

/** The four collapsible groups one repository's change list is drawn in. */
export type GitChangeGroupId = 'staged' | 'worktree' | 'untracked' | 'conflicted'

/**
 * Display order of the groups.
 *
 * Staged first, because that is what a commit will contain; conflicts last, so
 * they never displace the list the user is working through.
 */
export const GIT_CHANGE_GROUP_ORDER: readonly GitChangeGroupId[] = [
  'staged',
  'worktree',
  'untracked',
  'conflicted',
]

/** Dictionary key naming each group. */
const GROUP_LABEL_KEY: Readonly<Record<GitChangeGroupId, GitScmLocaleKey>> = {
  staged: 'group.staged',
  worktree: 'group.worktree',
  untracked: 'group.untracked',
  conflicted: 'group.conflicted',
}

/**
 * Which group one change belongs to.
 * @param entry - the change.
 * @returns its group.
 */
export function groupOf(entry: GitChangeEntry): GitChangeGroupId {
  if (entry.status === 'conflicted') return 'conflicted'
  if (entry.status === 'untracked') return 'untracked'
  return entry.area === 'staged' ? 'staged' : 'worktree'
}

/** The dictionary key naming a group. */
export function groupLabelKey(group: GitChangeGroupId): GitScmLocaleKey {
  return GROUP_LABEL_KEY[group]
}

/** One group's entries, in the order the contract delivered them. */
export interface GitChangeGroup {
  readonly id: GitChangeGroupId
  readonly entries: readonly GitChangeEntry[]
}

/**
 * Split a repository's changes into the four groups, dropping empty ones.
 *
 * Entries keep their contract order inside a group, so the panel never reorders
 * a list the Host already sorted.
 * @param changes - every change in the snapshot.
 * @returns the non-empty groups, in {@link GIT_CHANGE_GROUP_ORDER}.
 */
export function groupChanges(changes: readonly GitChangeEntry[]): readonly GitChangeGroup[] {
  const buckets: Record<GitChangeGroupId, GitChangeEntry[]> = {
    staged: [],
    worktree: [],
    untracked: [],
    conflicted: [],
  }
  for (const entry of changes) buckets[groupOf(entry)].push(entry)
  const groups: GitChangeGroup[] = []
  for (const id of GIT_CHANGE_GROUP_ORDER) {
    const entries = buckets[id]
    if (entries.length > 0) groups.push({ id, entries })
  }
  return groups
}

/**
 * Identity of one row: its path and which side of the index it describes.
 *
 * The separator is a NUL because no git path may contain one, so two different
 * `(path, area)` pairs can never collide into the same key.
 * @param entry - the change.
 * @returns a key unique within one repository's change list.
 */
export function changeIdentity(entry: GitChangeEntry): string {
  return `${entry.area}\u0000${entry.path}`
}

/**
 * Whether two changes address the same row.
 * @param left - one change.
 * @param right - another change.
 * @returns whether they are the same `(path, area)` pair.
 */
export function sameChange(left: GitChangeEntry, right: GitChangeEntry): boolean {
  return left.path === right.path && left.area === right.area
}

/** A repository-relative path split for display. */
export interface GitPathParts {
  /** Everything up to the last separator, including it; empty at the top level. */
  readonly dir: string
  /** The last segment. */
  readonly base: string
}

/**
 * Split a path into its dimmed directory part and its emphasized file name.
 *
 * Only forward slashes are separators, because the contract says every path the
 * Host sends is forward-slashed regardless of platform.
 * @param path - a repository-relative path.
 * @returns the two display parts.
 */
export function splitPath(path: string): GitPathParts {
  const cut = path.lastIndexOf('/')
  if (cut < 0) return { dir: '', base: path }
  return { dir: path.slice(0, cut + 1), base: path.slice(cut + 1) }
}

/**
 * Format a split directory prefix without its trailing slash, for filename-first rows.
 * @param dir - the `dir` part returned by {@link splitPath}.
 * @returns the directory without a trailing slash.
 */
export function displayDir(dir: string): string {
  return dir.endsWith('/') ? dir.slice(0, -1) : dir
}

/**
 * Ordered entries sharing a diff area, in the exact group order the change list draws.
 *
 * Used by the diff panel's file selector and Prev/Next controls when reviewing
 * working-tree or staged changes, so stepping through files follows the list order.
 * @param changes - all changes of the repository.
 * @param area - which side of the index is being reviewed.
 * @returns the entries on that side, in display order.
 */
export function areaDiffEntries(
  changes: readonly GitChangeEntry[],
  area: GitChangeArea,
): readonly GitChangeEntry[] {
  const out: GitChangeEntry[] = []
  for (const group of groupChanges(changes)) {
    for (const entry of group.entries) {
      if (entry.area === area) out.push(entry)
    }
  }
  return out
}

/**
 * Choose which changed file the diff panel should show after a working-tree or
 * staged mutation removes or moves the current file.
 *
 * Prefers the next remaining file in the same change group (falling back to the
 * previous one when the last item in the group was acted on, then to any remaining
 * file in the same diff area). Returns `null` when nothing remains on that side,
 * signalling the panel to return to the change list.
 * @param previousChanges - the repository's changes before the mutation.
 * @param nextChanges - the repository's changes after the mutation.
 * @param currentPath - the path currently open in the diff panel.
 * @param currentArea - the area currently open in the diff panel.
 * @returns the next entry to open, or `null` to close the diff panel.
 */
export function nextDiffNeighbor(
  previousChanges: readonly GitChangeEntry[],
  nextChanges: readonly GitChangeEntry[],
  currentPath: string,
  currentArea: GitChangeArea,
): GitChangeEntry | null {
  const stillPresent = nextChanges.find(
    (entry) => entry.path === currentPath && entry.area === currentArea,
  )
  if (stillPresent !== undefined) return stillPresent

  const prevTarget = previousChanges.find(
    (entry) => entry.path === currentPath && entry.area === currentArea,
  )
  const prevPool =
    prevTarget !== undefined
      ? previousChanges.filter((entry) => groupOf(entry) === groupOf(prevTarget))
      : areaDiffEntries(previousChanges, currentArea)
  const nextPool =
    prevTarget !== undefined
      ? nextChanges.filter((entry) => groupOf(entry) === groupOf(prevTarget))
      : areaDiffEntries(nextChanges, currentArea)

  if (nextPool.length > 0) {
    const nextByPath = new Map<string, GitChangeEntry>()
    for (const entry of nextPool) nextByPath.set(entry.path, entry)
    const oldIndex = prevPool.findIndex((entry) => entry.path === currentPath)
    if (oldIndex >= 0) {
      for (let idx = oldIndex + 1; idx < prevPool.length; idx += 1) {
        const candidate = prevPool[idx]
        const match = candidate === undefined ? undefined : nextByPath.get(candidate.path)
        if (match !== undefined) return match
      }
      for (let idx = oldIndex - 1; idx >= 0; idx -= 1) {
        const candidate = prevPool[idx]
        const match = candidate === undefined ? undefined : nextByPath.get(candidate.path)
        if (match !== undefined) return match
      }
    }
    return nextPool[0] ?? null
  }

  // That group is now clean; check whether another group in the same area still has files
  // (for example, staging the last modified file while untracked files remain).
  const remainingInArea = areaDiffEntries(nextChanges, currentArea)
  return remainingInArea[0] ?? null
}

/** Status → the single-letter badge, following git's own porcelain vocabulary. */
const STATUS_LETTER: Readonly<Record<GitFileStatus, string>> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
  conflicted: '!',
  unknown: '?',
}

/** Dictionary key naming each status, for the badge's accessible label. */
const STATUS_LABEL_KEY: Readonly<Record<GitFileStatus, GitScmLocaleKey>> = {
  added: 'status.added',
  modified: 'status.modified',
  deleted: 'status.deleted',
  renamed: 'status.renamed',
  copied: 'status.copied',
  untracked: 'status.untracked',
  conflicted: 'status.conflicted',
  unknown: 'status.unknown',
}

/**
 * The one-letter badge for a status.
 * @param status - the status.
 * @returns the letter, e.g. `M`.
 */
export function statusLetter(status: GitFileStatus): string {
  return STATUS_LETTER[status]
}

/**
 * The dictionary key naming a status, used as the badge's accessible label.
 * @param status - the status.
 * @returns the key to translate.
 */
export function statusLabelKey(status: GitFileStatus): GitScmLocaleKey {
  return STATUS_LABEL_KEY[status]
}

/**
 * Whether this row may be discarded.
 *
 * Untracked paths are excluded: `git restore --worktree` has no HEAD side to
 * restore them from, so discarding one would delete the file outright. The Host
 * refuses them for the same reason; refusing them here means the destructive
 * action is never even offered.
 * @param entry - the change.
 * @returns whether a discard control belongs on this row.
 */
export function canDiscard(entry: GitChangeEntry): boolean {
  return entry.area === 'worktree' && entry.status !== 'untracked' && entry.status !== 'conflicted'
}

/**
 * Whether this row may be staged.
 * @param entry - the change.
 * @returns whether a stage control belongs on this row.
 */
export function canStage(entry: GitChangeEntry): boolean {
  return entry.area === 'worktree'
}

/**
 * Whether this row may be unstaged.
 * @param entry - the change.
 * @returns whether an unstage control belongs on this row.
 */
export function canUnstage(entry: GitChangeEntry): boolean {
  return entry.area === 'staged'
}

/**
 * Narrow a path list to the paths that may be discarded.
 *
 * A path is discardable when at least one of its rows is. A path that appears
 * only as untracked is not, which is the guard that keeps a stale click from
 * turning into a file deletion.
 * @param changes - the repository's changes.
 * @param paths - the candidate paths.
 * @returns the discardable subset, in the input order.
 */
export function discardablePaths(
  changes: readonly GitChangeEntry[],
  paths: readonly string[],
): readonly string[] {
  const allowed = new Set<string>()
  for (const entry of changes) {
    if (canDiscard(entry)) allowed.add(entry.path)
  }
  return paths.filter((path) => allowed.has(path))
}

/**
 * Every distinct path in one group, for a group-level action.
 * @param group - the group.
 * @returns the paths, de-duplicated, in group order.
 */
export function groupPaths(group: GitChangeGroup): readonly string[] {
  const seen = new Set<string>()
  const paths: string[] = []
  for (const entry of group.entries) {
    if (seen.has(entry.path)) continue
    seen.add(entry.path)
    paths.push(entry.path)
  }
  return paths
}

/**
 * How the branch row reads for one repository.
 *
 * A detached HEAD has no branch name, so it gets its own label. An unborn branch
 * *does* have one — a repository created by `git init` sits on a real branch
 * that simply has no commits — so the name is shown and {@link GitRepositorySnapshot.unborn}
 * is left to the caller as a separate note rather than replacing the name.
 * @param snapshot - the repository.
 * @returns the dictionary key and its template parameters.
 */
export function branchLabel(snapshot: GitRepositorySnapshot): {
  readonly key: GitScmLocaleKey
  readonly params: Readonly<Record<string, string | number>>
} {
  if (snapshot.detached === true) return { key: 'branch.detached', params: {} }
  if (snapshot.branch !== undefined && snapshot.branch !== '') {
    return { key: 'branch.name', params: { name: snapshot.branch } }
  }
  return { key: 'branch.unborn', params: {} }
}

/**
 * Total rows a repository shows.
 *
 * Computed from the change list rather than read from `counts`, because the list
 * is what the panel actually draws and the two must not be able to disagree on
 * screen. `counts` is still the right thing for a Host-side summary.
 * @param changes - the repository's changes.
 * @returns the row count.
 */
export function changeCount(changes: readonly GitChangeEntry[]): number {
  return changes.length
}

/**
 * The contract's own count summary, re-exported for callers that want it.
 * @param counts - the snapshot's counts.
 * @returns the total across all four buckets.
 */
export function countTotal(counts: GitStatusCounts): number {
  return counts.staged + counts.worktree + counts.untracked + counts.conflicted
}
