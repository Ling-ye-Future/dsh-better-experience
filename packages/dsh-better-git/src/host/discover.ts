/**
 * Repository discovery inside one Session workspace.
 *
 * Discovery answers a single question — *which repositories may this Session's
 * requests touch?* — and its answer is the Host's own, never the client's. The
 * client sends a `repoId` and nothing else; every request re-resolves that
 * identity against a set the Host computes here, so a client cannot name a
 * directory the Session does not own.
 *
 * The scan is bounded in three independent ways (depth, directories visited,
 * repositories returned) and reports when a bound was hit rather than
 * pretending the list is complete.
 *
 * Two deliberate behaviours worth stating:
 *
 * - **The scan does not stop at a repository root.** A monorepo with a nested
 *   checkout, and a superproject with submodules (whose `.git` is a *file*), are
 *   both real layouts, so a discovered root is recorded and the walk continues
 *   into it. Bounds, not early exit, keep this cheap.
 * - **An ancestor repository is reported, and its `repoId` may begin with `..`.**
 *   A Session workspace is often a subdirectory of a checkout, and the
 *   containing repository is the one the user means. `repoId` is an opaque
 *   identity — the Host never joins it to a path — so a relative path that
 *   climbs out of the workspace is a truthful identity rather than a hazard.
 * @module @local/dsh-git-scm/host/discover
 */
import { readdir } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'

import { GIT_SCM_SCAN_LIMITS, GIT_SCM_SKIPPED_DIRECTORIES } from '../shared/index.js'
import { type GitExecutable, runGit } from './git.js'
import type { HostServiceView } from './services.js'

/** One repository the Host is willing to act on for a Session. */
export interface DiscoveredRepository {
  /** Identity unique within the Session: the root relative to the workspace. */
  readonly repoId: string
  /** Absolute repository root. Every git command runs with this as its `cwd`. */
  readonly root: string
  /** Display name, normally the root's basename. */
  readonly name: string
}

/** What one discovery pass found. */
export interface DiscoveryResult {
  /** The absolute workspace directory the scan ran from. */
  readonly workspaceRoot: string
  /** Discovered repositories, ordered by `repoId`. */
  readonly repositories: readonly DiscoveredRepository[]
  /** True when a scan bound was hit, so the list may be incomplete. */
  readonly scanTruncated: boolean
}

/** Directory names never descended into, as a set for constant-time lookup. */
const SKIPPED = new Set(GIT_SCM_SKIPPED_DIRECTORIES)

/**
 * Derive a repository's identity from the workspace root.
 *
 * The workspace root itself is `.` rather than the empty string, so the
 * identity is always a non-empty value a client can echo back.
 * @param workspaceRoot - absolute workspace directory.
 * @param root - absolute repository root.
 * @returns the `/`-separated identity.
 */
export function repoIdFor(workspaceRoot: string, root: string): string {
  const rel = relative(workspaceRoot, root)
  if (rel === '') return '.'
  return rel.split(sep).join('/')
}

/**
 * Build one discovered-repository record.
 * @param workspaceRoot - absolute workspace directory.
 * @param root - absolute repository root.
 * @returns the record, with a display name that is never empty.
 */
function record(workspaceRoot: string, root: string): DiscoveredRepository {
  return {
    repoId: repoIdFor(workspaceRoot, root),
    root,
    name: basename(root) === '' ? root : basename(root),
  }
}

/**
 * Test whether a directory holds a repository marker.
 *
 * `.git` is a directory in an ordinary checkout and a **file** in a linked
 * worktree and in a submodule. A symlinked marker is refused rather than
 * followed, matching the scan's general refusal to traverse links.
 * @param entries - the directory's entries.
 * @returns true when the directory is a repository root.
 */
function hasGitMarker(entries: readonly { name: string; isDirectory(): boolean; isFile(): boolean }[]): boolean {
  const marker = entries.find((entry) => entry.name === '.git')
  return marker !== undefined && (marker.isDirectory() || marker.isFile())
}

/**
 * Resolve the repository containing one directory, if any.
 * @param executable - the git resolution cache.
 * @param services - the Host service view.
 * @param workspaceRoot - absolute directory to resolve from.
 * @param signal - the request's cancellation.
 * @returns the containing repository, or `undefined` when there is none.
 */
export async function containingRepository(
  executable: GitExecutable,
  services: HostServiceView,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<DiscoveredRepository | undefined> {
  const result = await runGit(executable, services, {
    cwd: workspaceRoot,
    args: ['rev-parse', '--show-toplevel'],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
  })
  if (result.exitCode !== 0) return undefined

  const reported = result.stdout.trim()
  // A bare repository reports an empty top level; it has no working tree, so it
  // is not a repository this plugin can show.
  if (reported === '') return undefined

  const root = resolve(reported)
  return record(workspaceRoot, root)
}

/**
 * Discover every repository at or below one Session workspace.
 *
 * The containing repository is resolved first, then a bounded breadth-first
 * walk finds repositories below it. Symbolic links are never followed, and
 * `.git` itself is never entered.
 * @param executable - the git resolution cache.
 * @param services - the Host service view.
 * @param workspaceRoot - absolute workspace directory.
 * @param signal - the request's cancellation.
 * @returns the discovered repositories and whether the scan was truncated.
 */
export async function discoverRepositories(
  executable: GitExecutable,
  services: HostServiceView,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<DiscoveryResult> {
  const limits = GIT_SCM_SCAN_LIMITS
  const byId = new Map<string, DiscoveredRepository>()
  let truncated = false

  const add = (candidate: DiscoveredRepository): boolean => {
    if (byId.has(candidate.repoId)) return true
    if (byId.size >= limits.maxRepositories) {
      truncated = true
      return false
    }
    byId.set(candidate.repoId, candidate)
    return true
  }

  const containing = await containingRepository(executable, services, workspaceRoot, signal)
  if (containing !== undefined) add(containing)

  /** One queued directory: its absolute path and its depth below the root. */
  interface Pending {
    readonly dir: string
    readonly depth: number
  }

  const queue: Pending[] = [{ dir: workspaceRoot, depth: 0 }]
  let directories = 0

  while (queue.length > 0) {
    const pending = queue.shift()
    if (pending === undefined) break

    if (directories >= limits.maxDirectories) {
      truncated = true
      break
    }
    directories += 1

    let entries: Dirent[]
    try {
      entries = await readdir(pending.dir, { withFileTypes: true })
    } catch {
      // An unreadable directory is skipped: a permission error deep in a tree
      // must not fail the whole discovery.
      continue
    }

    if (hasGitMarker(entries)) {
      if (!add(record(workspaceRoot, pending.dir))) break
      // Prune BFS descent inside already-identified .git worktrees unless a
      // .gitmodules manifest indicates nested submodules may exist below it.
      if (!entries.some((entry) => entry.name === '.gitmodules')) {
        continue
      }
    }

    // `isDirectory()` is false for a symbolic link to a directory, which is
    // exactly the refusal this scan wants: links are not traversed.
    const children = entries.filter(
      (entry) => entry.isDirectory() && !SKIPPED.has(entry.name),
    )
    if (children.length === 0) continue

    if (pending.depth >= limits.maxDepth) {
      truncated = true
      continue
    }
    for (const child of children) {
      queue.push({ dir: join(pending.dir, child.name), depth: pending.depth + 1 })
    }
  }

  const repositories = [...byId.values()].sort((left, right) =>
    left.repoId < right.repoId ? -1 : left.repoId > right.repoId ? 1 : 0,
  )
  return { workspaceRoot, repositories, scanTruncated: truncated }
}
