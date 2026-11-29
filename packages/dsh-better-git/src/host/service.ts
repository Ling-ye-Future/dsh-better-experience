/**
 * Route registration and request orchestration for the Host half.
 *
 * This module owns the exact Fetch routes on Connection's shared `/api`
 * channel and the Session-scoped logic behind each one. It replaces the retired
 * Typert-Remote service: the transport is HTTP, not a Remote namespace.
 *
 * ## The two fences every request passes
 *
 * 1. **Session.** A request carries a `sessionId` and nothing else about
 *    location. The Host resolves that Session's working directory itself, and
 *    refuses with `git-scm/session-unavailable` when there is none. The browser
 *    therefore cannot point the plugin at a directory.
 * 2. **Discovery.** A request carries a `repoId`, which is an *identity* the
 *    Host minted during its own discovery pass — never a path. Every request
 *    re-runs discovery and looks the identity up in the result, so a client
 *    cannot name a repository the Session does not currently own, and a stale
 *    identity cannot be replayed against a directory that has since changed.
 *
 * Both fences are re-derived per request rather than cached, because a Session's
 * workspace is not immutable and a cached mapping is exactly the thing that
 * would let a client escape it.
 *
 * ## Concurrency
 *
 * Reads run concurrently. Mutations of one canonical worktree are serialized
 * through {@link MutationChains}, because two `git add` processes racing on one
 * `index.lock` is a real failure and not a theoretical one. Different
 * repositories never block each other.
 *
 * ## Response shape
 *
 * Every route answers **HTTP 200** with a {@link GitScmResult} envelope, in both
 * the success and the failure branch. The envelope's `ok` is the protocol; the
 * status code is not used to signal a classified failure, so the client reads
 * one shape for every outcome instead of guessing at two.
 * @module @local/dsh-git-scm/host/service
 */
import { open as openFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { Context } from '@deepseek-ai/cordis'

import {
  GIT_LOG_HEAD_REF,
  GIT_SCM_LOG_LIMITS,
  GIT_SCM_MAX_DIFF_BYTES,
  GIT_SCM_MAX_REQUEST_BYTES,
  GIT_SCM_NETWORK_LIMITS,
  GIT_SCM_ROUTES,
  gitScmSuccess,
  type GitBranchCreateRequest,
  type GitBranchDeleteRequest,
  type GitBranchRenameRequest,
  type GitBranchValue,
  type GitChangeEntry,
  type GitCheckoutRequest,
  type GitCheckoutValue,
  type GitCloneRequest,
  type GitCloneValue,
  type GitCommitDiffRequest,
  type GitCommitDiffValue,
  type GitCommitFileEntry,
  type GitCommitFilesRequest,
  type GitCommitFilesValue,
  type GitCommitIdentity,
  type GitCommitRequest,
  type GitCommitWithIdentityRequest,
  type GitDiffRequest,
  type GitDiffValue,
  type GitDiscoverValue,
  type GitFetchRequest,
  type GitFileStatus,
  type GitIdentityDefaultValue,
  type GitIdentityEdit,
  type GitIdentityLibrary,
  type GitIdentityRequest,
  type GitIdentitySelection,
  type GitIdentityValue,
  type GitInitRequest,
  type GitInitValue,
  type GitInitWithIdentityRequest,
  type GitInitWithIdentityValue,
  type GitLogCommit,
  type GitLogRequest,
  type GitLogValue,
  type GitMutationValue,
  type GitOutputRequest,
  type GitOutputValue,
  type GitPathsRequest,
  type GitPullRequest,
  type GitPushRequest,
  type GitRef,
  type GitRefsRequest,
  type GitRefsValue,
  type GitRemoteConfigRequest,
  type GitRemoteInfo,
  type GitRepositorySnapshot,
  type GitResetMode,
  type GitResetRequest,
  type GitResetValue,
  type GitRevertRequest,
  type GitRevertValue,
  type GitSavedIdentity,
  type GitSessionRequest,
  type GitShowFileRequest,
  type GitShowFileValue,
  type GitStashEntry,
  type GitStashListRequest,
  type GitStashListValue,
  type GitStashPopRequest,
  type GitStashRequest,
  type GitStashValue,
  type GitSyncRequest,
} from '../shared/index.js'
import { assertCloneFolder, assertCloneUrl, assertRemoteUrl, assertSafeName } from './branch-names.js'
import { discoverRepositories, type DiscoveredRepository, type DiscoveryResult } from './discover.js'
import { GitScmError, errorMessage, toFailure } from './errors.js'
import { GitExecutable, cancelledError, pathspecArgs, runGit, runGitHead, setGitOutputRing, type GitRunResult } from './git.js'
import {
  assertCommitIdentity,
  assertIdentityId,
  assertIdentityRevision,
  editIdentityList,
  gitCommitIdentityEnvironment,
  identityConflict,
  identityRevision,
  parseGitAuthorIdentity,
  readSavedIdentities,
} from './identity.js'
import { GitOutputRing } from './output.js'
import { assertRepoId, assertRepoPath, assertRepoPaths, isWithinRoot } from './paths.js'
import { hostServices, type HostServiceView } from './services.js'
import { readRepositorySnapshot } from './status.js'
import {
  COMMIT_GENERATION_LIMITS,
  commitGenerationKey,
  generateCommitMessage,
  type CommitGenerationChange,
} from './commit-message.js'

/**
 * Deployment policy for this plugin, read from the `git-scm` row's `config`.
 */
export interface Config {
  /**
   * Largest diff body returned whole, in bytes. A larger diff comes back
   * clipped with `truncated: true` rather than failing the call. Clamped to
   * {@link GIT_SCM_MAX_DIFF_BYTES}, which is the contract's hard ceiling.
   */
  readonly maxDiffBytes?: number
  /** Wall-clock ceiling for one git command, in milliseconds. */
  readonly deadlineMs?: number
  /** The Loader delivers a volatile reference; direct registrations can pass a static list. */
  readonly commitIdentities?: readonly GitSavedIdentity[] | { get(): readonly GitSavedIdentity[] }
}

/** Default diff ceiling: the contract's own maximum. */
export const DEFAULT_MAX_DIFF_BYTES = GIT_SCM_MAX_DIFF_BYTES

/**
 * Candidate spellings of the empty side of an untracked-file comparison.
 *
 * Showing an untracked file's contents as a diff means comparing it against an
 * empty side, which git expresses with its null device. Git for Windows accepts
 * both spellings in different builds — the POSIX `/dev/null` and the native
 * `nul` — and the wrong one is a fatal usage error rather than a diff, so both
 * are tried in order and the first that behaves like a diff wins. The
 * discriminator is the exit code: `--no-index` exits 0 when the sides are
 * identical, 1 when they differ, and 128+ on a fatal error.
 */
const NULL_DEVICES: readonly string[] =
  process.platform === 'win32' ? ['/dev/null', 'nul'] : ['/dev/null']

/**
 * Serializes mutations per key, so two writes to one index cannot interleave.
 *
 * A chain is dropped once it settles and is still the tail, so the map does not
 * grow with the number of repositories a Session has ever touched.
 */
export class MutationChains {
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Run one mutation after every previously queued mutation of the same key.
   *
   * A predecessor's failure never cancels its successor: each queued operation
   * runs regardless of how the one before it settled.
   * @param key - the serialization key, normally the canonical worktree path.
   * @param operation - the mutation to run.
   * @returns the operation's own result or rejection.
   */
  run<Value>(key: string, operation: () => Promise<Value>): Promise<Value> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const settled = previous.then(operation, operation)
    const tail = settled.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return settled
  }

  /** Number of keys with an unsettled chain. Read by tests. */
  get pending(): number {
    return this.tails.size
  }

  /** Whether a chain is currently unsettled for a key. */
  has(key: string): boolean {
    return this.tails.has(key)
  }
}

/** Run a list of tasks with a bounded number in flight. */
async function mapLimit<Item, Value>(
  items: readonly Item[],
  limit: number,
  task: (item: Item) => Promise<Value>,
): Promise<Value[]> {
  const results: Value[] = new Array<Value>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      const item = items[index]
      if (item === undefined) return
      results[index] = await task(item)
    }
  })
  await Promise.all(workers)
  return results
}

/** Compare two change lists for the `applied` flag. */
function sameChanges(
  left: readonly GitChangeEntry[],
  right: readonly GitChangeEntry[],
): boolean {
  if (left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    return (
      other !== undefined &&
      entry.path === other.path &&
      entry.area === other.area &&
      entry.status === other.status &&
      entry.from === other.from
    )
  })
}

/**
 * A mutation result before absent fields are dropped.
 *
 * `exactOptionalPropertyTypes` makes `{ detail?: string }` refuse an explicit
 * `undefined`, so the operation builds this draft — where `detail` is honestly
 * `string | undefined` — and {@link cleanMutation} converts it to the wire
 * shape with the key absent rather than present-and-undefined.
 */
interface DraftMutation {
  readonly applied: boolean
  readonly detail: string | undefined
  readonly repository: GitRepositorySnapshot | undefined
  /**
   * The repository's refs after the change, when the operation maintains the
   * branch tree (Stage-3 branch CRUD). Absent elsewhere, and dropped by
   * {@link cleanMutation} when absent.
   */
  readonly refs?: GitRefsValue | undefined
  /**
   * The branch HEAD names after a checkout. Absent elsewhere, and dropped by
   * {@link cleanMutation} when absent.
   */
  readonly branch?: string | undefined
  /**
   * Whether git stopped mid-operation with conflict markers in the working
   * tree, which only a revert can report. Absent for every other operation and
   * dropped by {@link cleanMutation} when absent, so the field reaches the wire
   * only when the operation actually had an answer to give.
   */
  readonly conflicted?: boolean | undefined
}

/**
 * Read the request body as a JSON object, bounded by the contract's ceiling.
 * @param request - the incoming Fetch request.
 * @returns the parsed object.
 * @throws {GitScmError} `git-scm/invalid-request` for a missing, oversized, or
 *   non-object body.
 */
async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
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
function requireString(body: Record<string, unknown>, field: string): string {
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
function requireString2(body: Record<string, unknown>, field: string): string {
  return requireString(body, field)
}

/** Build the one response shape every route uses. */
function envelopeResponse(value: unknown): Response {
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

/**
 * The Host half's operations, independent of the transport.
 *
 * Kept separate from route registration so the operations can be driven
 * directly by tests with a stand-in context.
 */
export class GitScmHost {
  private static readonly DISCOVERY_TTL_MS = 3_000
  private readonly services: HostServiceView
  private readonly executable: GitExecutable
  private readonly chains = new MutationChains()
  private readonly maxDiffBytes: number
  private readonly deadlineMs: number | undefined
  /** The diagnostics ring, shared by every git command this Host runs. */
  private readonly outputRing: GitOutputRing
  /** Short-lived per-workspace discovery cache (invalidated on mutations/init/clone). */
  private readonly discoveryCache = new Map<string, { readonly expiresAt: number; readonly result: DiscoveryResult }>()

  /**
   * @param ctx - the plugin's own Host context.
   * @param config - deployment policy from the plugin row.
   */
  constructor(ctx: Context, private readonly config: Config = {}) {
    this.services = hostServices(ctx)
    this.executable = new GitExecutable(this.services)
    const configured = config.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES
    this.maxDiffBytes = Math.max(1, Math.min(configured, GIT_SCM_MAX_DIFF_BYTES))
    this.deadlineMs = config.deadlineMs
    this.outputRing = new GitOutputRing()
    setGitOutputRing(this.outputRing)
  }

  private invalidateDiscovery(workspaceRoot?: string): void {
    if (workspaceRoot === undefined) {
      this.discoveryCache.clear()
      return
    }
    this.discoveryCache.delete(workspaceRoot)
  }

  private async runDiscovery(workspaceRoot: string, signal?: AbortSignal, forceFresh = false): Promise<DiscoveryResult> {
    if (!forceFresh) {
      const cached = this.discoveryCache.get(workspaceRoot)
      if (cached !== undefined && cached.expiresAt > Date.now()) {
        return cached.result
      }
    }
    const result = await discoverRepositories(this.executable, this.services, workspaceRoot, signal)
    this.discoveryCache.set(workspaceRoot, {
      expiresAt: Date.now() + GitScmHost.DISCOVERY_TTL_MS,
      result,
    })
    return result
  }

  /** The configured diff ceiling, in bytes. Read by tests. */
  get diffByteLimit(): number {
    return this.maxDiffBytes
  }

  /**
   * Resolve one Session's working directory.
   *
   * Two sources, in order, because a Session may be live or cold:
   *
   * 1. **The live store.** `ctx.sessions.get(sessionId)` answers the in-memory
   *    Session when one is attached, and its `header.cwd` is the directory this
   *    Host started it in. Reading it resumes nothing: no Agent turn is begun.
   * 2. **Persistence.** A Session not currently attached — the ordinary case
   *    after a Host restart — is resolved from its stored header instead,
   *    `ctx.get('sessionPersistence').stat(sessionId).header.cwd`. That service
   *    may legitimately be absent, in which case only live Sessions resolve.
   *
   * Availability is decided solely by whether the service object itself is
   * `undefined`; there is no per-method shape probe, because a probe on a
   * member the deployed class does not have is exactly how this resolution path
   * once failed on every request.
   * @param sessionId - durable Session identity from the request.
   * @param signal - the request's cancellation.
   * @returns the absolute working directory.
   * @throws {GitScmError} `git-scm/session-unavailable` when neither service
   *   exists, when the Session is unknown, or when it carries no working
   *   directory.
   */
  async workspace(sessionId: string, signal?: AbortSignal): Promise<string> {
    const sessions = this.services.sessions()
    const persistence = this.services.sessionPersistence()
    // A Host that exposes neither store cannot resolve any Session at all, and
    // that is a different fact from "this Session has no cwd" — so it is
    // reported before any resolving work, not after it comes up empty.
    if (sessions === undefined && persistence === undefined) {
      throw new GitScmError(
        'git-scm/session-unavailable',
        'this Host exposes neither the live Session store nor Session persistence, so no workspace can be resolved',
      )
    }

    const live = sessions?.get(sessionId)?.header
    let stored: { readonly cwd?: string | undefined } | undefined
    if (live?.cwd === undefined && persistence !== undefined) {
      try {
        stored = (await persistence.stat(sessionId, { signal }))?.header
      } catch (error) {
        throw new GitScmError(
          'git-scm/session-unavailable',
          `no Session ${JSON.stringify(sessionId)} is available in this Host`,
          errorMessage(error),
        )
      }
    }
    const header = live?.cwd !== undefined ? live : stored

    const cwd = header?.cwd
    if (typeof cwd !== 'string' || cwd === '') {
      throw new GitScmError(
        'git-scm/session-unavailable',
        `Session ${JSON.stringify(sessionId)} has no working directory to scan`,
      )
    }
    return resolve(cwd)
  }

  /**
   * Resolve a repository identity against a fresh discovery pass.
   *
   * The identity is looked up in the Host's own result and is never joined to a
   * path, which is what makes the client-supplied string inert.
   * @param sessionId - the Session owning the workspace.
   * @param repoId - the identity the client echoed back.
   * @param signal - the request's cancellation.
   * @returns the workspace root and the discovered repository.
   * @throws {GitScmError} `git-scm/no-repository` when the workspace holds none,
   *   or `git-scm/repository-unavailable` when this identity is not one of them.
   */
  async repository(
    sessionId: string,
    repoId: string,
    signal?: AbortSignal,
  ): Promise<{ workspaceRoot: string; repository: DiscoveredRepository }> {
    const workspaceRoot = await this.workspace(sessionId, signal)
    let discovery = await this.runDiscovery(workspaceRoot, signal, false)
    let repository = discovery.repositories.find((candidate) => candidate.repoId === repoId)
    if (repository !== undefined) return { workspaceRoot, repository }

    // Re-check without cache on a miss in case a repository was just created externally.
    discovery = await this.runDiscovery(workspaceRoot, signal, true)
    repository = discovery.repositories.find((candidate) => candidate.repoId === repoId)
    if (repository !== undefined) return { workspaceRoot, repository }

    if (discovery.repositories.length === 0) {
      throw new GitScmError(
        'git-scm/no-repository',
        'no git repository was found in the Session workspace',
      )
    }
    throw new GitScmError(
      'git-scm/repository-unavailable',
      `the Session does not currently own a repository with id ${JSON.stringify(repoId)}`,
    )
  }

  /**
   * Read one repository's working-tree snapshot.
   * @param sessionId - the Session owning the workspace.
   * @param repoId - the repository identity.
   * @param signal - the request's cancellation.
   * @returns the refreshed snapshot.
   */
  async refresh(sessionId: string, repoId: string, signal?: AbortSignal): Promise<GitRepositorySnapshot> {
    const { repository } = await this.repository(sessionId, repoId, signal)
    return readRepositorySnapshot(this.executable, this.services, repository, signal)
  }

  /**
   * Discover every repository in one Session's workspace.
   * @param request - the Session request.
   * @param signal - the request's cancellation.
   * @returns the discovery result, including a snapshot of each repository.
   */
  async discover(request: GitSessionRequest, signal?: AbortSignal): Promise<GitDiscoverValue> {
    const sessionId = requireString(request as unknown as Record<string, unknown>, 'sessionId')
    const workspaceRoot = await this.workspace(sessionId, signal)
    const discovery = await this.runDiscovery(workspaceRoot, signal, true)

    // Snapshots are read concurrently but with a small ceiling: each one is a
    // `git status`, and 32 simultaneous git processes is not a kindness to a
    // laptop.
    const repositories = await mapLimit(discovery.repositories, 4, (repository) =>
      readRepositorySnapshot(this.executable, this.services, repository, signal),
    )

    return {
      repositories,
      scanTruncated: discovery.scanTruncated,
      workspaceRoot,
    }
  }

  /**
   * Read one path's unified diff.
   * @param request - the diff request.
   * @param signal - the request's cancellation.
   * @returns the diff text, clipped to the configured ceiling.
   */
  async diff(request: GitDiffRequest, signal?: AbortSignal): Promise<GitDiffValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const path = assertRepoPath(body['path'], 'path')
    const area = body['area']
    if (area !== 'staged' && area !== 'worktree') {
      throw new GitScmError('git-scm/invalid-request', 'area must be "staged" or "worktree"')
    }

    const { repository } = await this.repository(sessionId, repoId, signal)

    // The absolute path is checked against the root before git ever sees it, as
    // a second, independent fence behind `assertRepoPath`.
    const absolute = join(repository.root, path)
    if (!isWithinRoot(repository.root, absolute)) {
      throw new GitScmError(
        'git-scm/path-outside-repository',
        `path ${JSON.stringify(path)} escapes its repository root`,
      )
    }

    // Only an untracked file needs the empty-side comparison; everything else
    // is compared against the index or HEAD by git itself.
    const untracked =
      area === 'worktree' ? await this.isUntracked(repository, path, signal) : false

    const options = {
      cwd: repository.root,
      headChars: this.maxDiffBytes,
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    }

    if (!untracked) {
      const args =
        area === 'staged'
          ? ['diff', '--cached', ...DIFF_FLAGS, ...pathspecArgs([path])]
          : ['diff', ...DIFF_FLAGS, ...pathspecArgs([path])]
      const result = await runGitHead(this.executable, this.services, { ...options, args })
      return {
        path,
        area,
        text: result.text,
        truncated: result.truncated,
        binary: BINARY_MARKER.test(result.text),
      }
    }

    // An untracked file is compared against the empty side. `--no-index` exits
    // 1 to mean "these differ", which is the normal answer here, so a non-zero
    // exit is only a real failure when it is not that one.
    let diagnostic: string | undefined
    for (const nullDevice of NULL_DEVICES) {
      try {
        const result = await runGitHead(this.executable, this.services, {
          ...options,
          args: ['diff', '--no-index', ...DIFF_FLAGS, ...pathspecArgs([nullDevice, path])],
          tolerateNonZero: true,
        })
        if (result.exitCode === 0 || result.exitCode === 1) {
          return {
            path,
            area,
            text: result.text,
            truncated: result.truncated,
            binary: BINARY_MARKER.test(result.text),
          }
        }
        diagnostic = result.stderr
      } catch (error) {
        // A deadline or cancellation must not be retried against another
        // spelling; only a genuine usage failure moves to the next candidate.
        if (!(error instanceof GitScmError)) throw error
        if (error.code !== 'git-scm/git-failed') throw error
        diagnostic = error.detail ?? error.message
      }
    }
    throw new GitScmError(
      'git-scm/git-failed',
      `could not diff the untracked path ${JSON.stringify(path)} against an empty side`,
      diagnostic,
    )
  }

  /**
   * Read diffs for commit-message generation in one aggregated pass per area
   * instead of spawning up to 100 sequential `host.diff()` + `git ls-files` calls.
   */
  async diffBatch(
    sessionId: string,
    repoId: string,
    changes: readonly CommitGenerationChange[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, GitDiffValue>> {
    const out = new Map<string, GitDiffValue>()
    if (changes.length === 0) return out
    const { repository } = await this.repository(sessionId, repoId, signal)

    const validChanges = changes.filter((entry) => {
      const path = assertRepoPath(entry.path, 'path')
      const absolute = join(repository.root, path)
      if (!isWithinRoot(repository.root, absolute)) {
        throw new GitScmError('git-scm/path-outside-repository', `path ${JSON.stringify(path)} escapes its repository root`)
      }
      return true
    })

    const stagedPaths = Array.from(
      new Set(validChanges.filter((entry) => entry.area === 'staged').map((entry) => entry.path)),
    )
    const worktreeTrackedPaths = Array.from(
      new Set(
        validChanges
          .filter((entry) => entry.area === 'worktree' && entry.status !== 'untracked')
          .map((entry) => entry.path),
      ),
    )
    const untrackedPaths = Array.from(
      new Set(
        validChanges
          .filter((entry) => entry.area === 'worktree' && entry.status === 'untracked')
          .map((entry) => entry.path),
      ),
    )

    const headChars = Math.max(this.maxDiffBytes, COMMIT_GENERATION_LIMITS.inputBytes * 2)
    const runBatchDiff = async (area: 'staged' | 'worktree', paths: readonly string[]): Promise<void> => {
      if (paths.length === 0) return
      const args =
        area === 'staged'
          ? ['-c', 'core.quotePath=false', 'diff', '--cached', '--no-renames', ...DIFF_FLAGS, ...pathspecArgs(paths)]
          : ['-c', 'core.quotePath=false', 'diff', '--no-renames', ...DIFF_FLAGS, ...pathspecArgs(paths)]
      const result = await runGitHead(this.executable, this.services, {
        cwd: repository.root,
        args,
        headChars,
        readOnly: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const patches = splitAggregatedDiff(result.text, new Set(paths), result.truncated)
      for (const path of paths) {
        const patch = patches.get(path)
        out.set(commitGenerationKey(area, path), {
          path,
          area,
          text: patch?.text ?? '',
          truncated: patch?.truncated ?? result.truncated,
          binary: patch?.binary ?? false,
        })
      }
    }

    await runBatchDiff('staged', stagedPaths)
    await runBatchDiff('worktree', worktreeTrackedPaths)

    const maxReadBytes = COMMIT_GENERATION_LIMITS.diffBytes + 1
    for (const path of untrackedPaths) {
      signal?.throwIfAborted()
      const absolute = join(repository.root, path)
      try {
        const handle = await openFile(absolute, 'r')
        try {
          const buffer = Buffer.allocUnsafe(maxReadBytes)
          let offset = 0
          while (offset < maxReadBytes) {
            const { bytesRead } = await handle.read(buffer, offset, maxReadBytes - offset, offset)
            if (bytesRead <= 0) break
            offset += bytesRead
          }
          const slice = buffer.subarray(0, offset)
          const probeEnd = Math.min(slice.length, 8192)
          let binary = false
          for (let i = 0; i < probeEnd; i += 1) {
            if (slice[i] === 0) {
              binary = true
              break
            }
          }
          if (binary) {
            out.set(commitGenerationKey('worktree', path), {
              path,
              area: 'worktree',
              text: `Binary files /dev/null and b/${path} differ\n`,
              truncated: false,
              binary: true,
            })
          } else {
            const clipped = slice.length > COMMIT_GENERATION_LIMITS.diffBytes
            const raw = (clipped ? slice.subarray(0, COMMIT_GENERATION_LIMITS.diffBytes) : slice).toString('utf8')
            const lines = raw === '' ? [] : (raw.endsWith('\n') ? raw.slice(0, -1).split('\n') : raw.split('\n'))
            const patch =
              lines.length === 0
                ? `--- /dev/null\n+++ b/${path}\n`
                : `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`
            out.set(commitGenerationKey('worktree', path), {
              path,
              area: 'worktree',
              text: patch,
              truncated: clipped,
              binary: false,
            })
          }
        } finally {
          await handle.close()
        }
      } catch (error) {
        if (signal?.aborted) throw error
        // Fallback to standard single-file diff if file vanished or was a directory/submodule.
        out.set(commitGenerationKey('worktree', path), await this.diff({ sessionId, repoId, path, area: 'worktree' }, signal))
      }
    }

    return out
  }

  /**
   * List every path one commit touched, with its line counts.
   *
   * The comparison is always against the commit's **first parent**, which is
   * the semantics `git show` uses and the one a history view means by "what did
   * this commit change". For a merge that deliberately excludes the second
   * side: the second parent's own commits are listed under their own hashes, so
   * including them here would double-report them and produce a file list far
   * larger than the merge itself. A root commit has no parent at all, so it is
   * compared against the empty tree with `--root`.
   *
   * `--find-renames` is passed explicitly rather than left to configuration:
   * whether a move is reported as a rename or as a delete plus an add changes
   * the file list a user reads, so it must not drift with a machine's
   * `diff.renames` setting.
   *
   * ## Why this runs two commands instead of one
   *
   * `--name-status` and `--numstat` cannot be combined: given both, git honours
   * only the last one and replaces the output entirely, so one `diff-tree` can
   * never carry the status and the counts together. The statuses therefore come
   * from the `--name-status` read this route has always made, and the counts
   * from a second `--numstat` read over the same pair of commits.
   *
   * Two reads of one commit pair cannot disagree: both sides are immutable
   * objects named by hash, so the diff between them is a pure function of the
   * pair and the same options. The alternative — a two-stage `--raw --numstat`
   * read that reconstructs statuses from raw modes — would replace the
   * `--name-status` parser that real-git tests already cover, and take on that
   * regression risk to save one process on a route a user opens per commit.
   *
   * @param request - the commit-files request.
   * @param signal - the request's cancellation.
   * @returns the touched paths, sorted by path, each with its counts when git
   *   can count them.
   * @throws {GitScmError} `git-scm/commit-not-found` for an unusable hash, or
   *   `git-scm/git-failed` when the listing command failed.
   */
  async commitFiles(
    request: GitCommitFilesRequest,
    signal?: AbortSignal,
  ): Promise<GitCommitFilesValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const { repository } = await this.repository(sessionId, repoId, signal)
    const hash = await this.resolveCommitHash(repository, body['commit'], signal)

    const firstParent = await this.firstParent(repository, hash, signal)
    // The two readings differ only in `--name-status` versus `--numstat`, and
    // both are given the same revisions so the counts describe the same
    // comparison as the statuses. `--root` is what lets the parentless case be
    // read at all.
    const args =
      firstParent === undefined
        ? ['diff-tree', '--root', '-r', '--no-commit-id', '--name-status', '-z', '--find-renames', hash]
        : ['diff-tree', '-r', '--no-commit-id', '--name-status', '-z', '--find-renames', firstParent, hash]
    const numstatArgs =
      firstParent === undefined
        ? ['diff-tree', '--root', '-r', '--no-commit-id', '--numstat', '-z', '--find-renames', hash]
        : ['diff-tree', '-r', '--no-commit-id', '--numstat', '-z', '--find-renames', firstParent, hash]

    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args,
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })

    const counts = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: numstatArgs,
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })

    // Joined on the destination path, which is the one key both readings share:
    // `--numstat` keys a rename by its new path just as `--name-status` reports
    // the new path last.
    const numstat = parseNumstat(counts.stdout)
    const files = parseNameStatus(result.stdout).map((entry) => {
      const counted = numstat.get(entry.path)
      // Absent counts stay absent rather than becoming `undefined` fields, which
      // `exactOptionalPropertyTypes` forbids and which would claim a known
      // `undefined` where the contract says "not countable".
      return counted === undefined
        ? entry
        : { ...entry, additions: counted.additions, deletions: counted.deletions }
    })
    files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    return { files }
  }

  /**
   * Read one path's diff **within one commit**.
   *
   * The same comparison {@link commitFiles} makes, narrowed to a single path:
   * against the commit's first parent, or against the empty tree for a root
   * commit. The two routes share that rule deliberately, so the diff a user
   * opens from the file list can never describe a different comparison than the
   * list that offered it.
   *
   * `text` is git's own unified diff, and an all-empty answer is normal rather
   * than an error: a path that the commit touched only in mode or that the
   * pathspec does not match exits 0 with no output, which is a truthful "no
   * textual change".
   * @param request - the commit-diff request.
   * @param signal - the request's cancellation.
   * @returns the diff text, clipped to the configured ceiling.
   * @throws {GitScmError} `git-scm/commit-not-found` for an unusable hash, or
   *   `git-scm/path-outside-repository` for a path that escapes the root.
   */
  async commitDiff(
    request: GitCommitDiffRequest,
    signal?: AbortSignal,
  ): Promise<GitCommitDiffValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const path = assertRepoPath(body['path'], 'path')
    const { repository } = await this.repository(sessionId, repoId, signal)
    const hash = await this.resolveCommitHash(repository, body['commit'], signal)

    // The absolute path is checked against the root before git ever sees it, as
    // a second, independent fence behind `assertRepoPath` — the same pair the
    // working-tree diff route uses.
    const absolute = join(repository.root, path)
    if (!isWithinRoot(repository.root, absolute)) {
      throw new GitScmError(
        'git-scm/path-outside-repository',
        `path ${JSON.stringify(path)} escapes its repository root`,
      )
    }

    const firstParent = await this.firstParent(repository, hash, signal)
    const args =
      firstParent === undefined
        ? ['diff-tree', '--root', '-p', '--no-commit-id', ...DIFF_FLAGS, '--find-renames', hash, ...pathspecArgs([path])]
        : ['diff', firstParent, hash, ...DIFF_FLAGS, '--find-renames', ...pathspecArgs([path])]

    const result = await runGitHead(this.executable, this.services, {
      cwd: repository.root,
      args,
      headChars: this.maxDiffBytes,
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })

    return {
      commit: hash,
      // The comparison's old side, echoed so a client reading the unchanged
      // lines around a hunk asks the parent for them. Absent for a root
      // commit, whose old side is the empty tree and has no hash to name.
      ...(firstParent === undefined ? {} : { parent: firstParent }),
      path,
      text: result.text,
      truncated: result.truncated,
      binary: BINARY_MARKER.test(result.text),
    }
  }

  /**
   * Read one path's content **at one revision**.
   *
   * `git show <rev>:<path>` prints the blob the named tree entry points at, so
   * the answer is a pure function of two immutable objects and never touches the
   * index or the working tree. That is what makes it usable for a diff's hunk
   * gaps: the client already has the diff `commitDiff` produced and wants the
   * unchanged lines that surround a hunk, which exist only in the two versions
   * being compared.
   *
   * ## Why a non-zero exit means "no such path here", and not a failure
   *
   * Both of the route's inputs have already been proven before git runs: `rev`
   * is the canonical object id `resolveCommitHash` returned after
   * `rev-parse --verify <id>^{commit}` proved this repository has that commit,
   * and `path` is a normalized repository-relative path that passed both
   * `assertRepoPath` and the `isWithinRoot` check below. Against those two
   * facts, the only thing `git show <rev>:<path>` can still fail on is the
   * lookup itself — this revision simply has no entry at this path, which is an
   * ordinary case and not an error: a file a later commit added does not exist
   * in the earlier one, a file a commit deleted does not exist in the later
   * one, and the hunk-gap reader must be able to tell that apart from "empty
   * file". So the exit code is treated as data and reported as `missing: true`.
   *
   * The decision deliberately reads **only the exit code**. Git's diagnostic is
   * English prose (`fatal: path 'x' does not exist in '<rev>'`) and git is
   * localized: under a translated locale that string changes, and matching on it
   * would silently turn every legitimate `missing` back into a thrown
   * `git-failed`. A structural fact — the process exited non-zero on inputs that
   * were already validated — is stable across locales and git versions, so that
   * is what the branch is keyed on. The stderr text is carried nowhere, for the
   * same reason it must not be parsed.
   *
   * A directory path is outside this route's contract — callers name paths from
   * {@link commitFiles}, which only ever lists files — but its behaviour is
   * measured and worth stating, because it is not an error either: when the
   * revision really has a **tree** at that path, git exits 0 and prints a tree
   * *listing* (`tree <rev>:<dir>` plus the entry names), which is carried
   * through as `text` with `missing: false`; when the revision has no entry
   * there at all, git exits non-zero and the `missing` branch below answers.
   * Either way nothing is thrown, and neither shape is file content.
   * @param request - the show-file request.
   * @param signal - the request's cancellation.
   * @returns the path's text at that revision, or the `missing` answer.
   * @throws {GitScmError} `git-scm/commit-not-found` for an unusable revision,
   *   or `git-scm/path-outside-repository` for a path that escapes the root.
   */
  async showFile(request: GitShowFileRequest, signal?: AbortSignal): Promise<GitShowFileValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const path = assertRepoPath(body['path'], 'path')
    const { repository } = await this.repository(sessionId, repoId, signal)
    const rev = await this.resolveCommitHash(repository, body['rev'], signal)

    // The absolute path is checked against the root before git ever sees it, as
    // a second, independent fence behind `assertRepoPath` — the same pair the
    // working-tree diff and commit-diff routes use.
    const absolute = join(repository.root, path)
    if (!isWithinRoot(repository.root, absolute)) {
      throw new GitScmError(
        'git-scm/path-outside-repository',
        `path ${JSON.stringify(path)} escapes its repository root`,
      )
    }

    // Both interpolated halves are already canonical: `rev` is a full
    // hex id and `path` is normalized, `/`-separated, and cannot begin with `-`
    // (a leading segment of `-` would still be joined after `<rev>:`, which is
    // one argv element, so it can never be read as an option). `DIFF_FLAGS` can
    // have no effect on a blob read; they are carried for the same reason every
    // other read carries them — one flag set for every text read, so a future
    // driver cannot be introduced on this route alone.
    const result = await runGitHead(this.executable, this.services, {
      cwd: repository.root,
      args: ['show', `${rev}:${path}`, ...DIFF_FLAGS],
      headChars: this.maxDiffBytes,
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })

    if (result.exitCode !== 0) {
      // See the method comment: this is "that revision has no such path", not a
      // failure. The empty `text` is the same answer an empty file gives, and
      // `missing` is the field that tells the two apart.
      return { rev, path, text: '', truncated: false, binary: false, missing: true }
    }

    return {
      rev,
      path,
      text: result.text,
      truncated: result.truncated,
      // Binary is read from the bytes, not from BINARY_MARKER: that marker
      // matches git's diff prose ("Binary files ... differ"), which
      // `git show <rev>:<path>` never prints because it writes the blob's raw
      // bytes instead. A NUL byte is git's own binary criterion; the
      // replacement character is this route's equivalent signal, because
      // runGitHead decodes as UTF-8 and a binary body with no NUL in it
      // decodes to U+FFFD rather than to renderable text.
      binary: result.text.includes('\u0000') || result.text.includes('\uFFFD'),
      missing: false,
    }
  }

  /**
   * Read a commit's first parent, or `undefined` for a root commit.
   *
   * `cat-file -p` prints the commit object itself, so one `parent ` header per
   * parent is the whole answer: there is no history walk to bound and no paging
   * flag that could change it. This is the same read {@link revert} makes to
   * decide whether `-m 1` is needed; only the first parent is used here,
   * because that is the side a commit is compared against.
   * @param repository - the repository holding the commit.
   * @param hash - the canonical hash the request resolved to.
   * @param signal - the request's cancellation.
   * @returns the first parent's hash, or `undefined` when there is none.
   */
  private async firstParent(
    repository: DiscoveredRepository,
    hash: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const commit = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['cat-file', '-p', hash],
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    for (const line of commit.stdout.split('\n')) {
      if (line === '') break // The message body cannot supply a parent.
      if (!line.startsWith('parent ')) continue
      const parent = line.slice('parent '.length).trim()
      return parent.length === hash.length && CANONICAL_OBJECT_ID.test(parent) ? parent : undefined
    }
    return undefined
  }

  /**
   * Test whether one repository path is untracked.
   * @param repository - the repository to test in.
   * @param path - the validated repository-relative path.
   * @param signal - the request's cancellation.
   * @returns true when git has no index entry for the path.
   */
  private async isUntracked(
    repository: DiscoveredRepository,
    path: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['ls-files', '--error-unmatch', ...pathspecArgs([path])],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    return result.exitCode !== 0
  }

  /**
   * Stage the given paths.
   * @param request - the paths request.
   * @param signal - the request's cancellation.
   * @returns what the mutation produced, with the refreshed snapshot.
   */
  async stage(request: GitPathsRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const { sessionId, repoId, paths } = this.readPathsRequest(request)
    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['add', ...pathspecArgs(paths)],
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: !sameChanges(before.changes, after.changes),
        detail: firstLine(result.stderr) || firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Unstage the given paths, leaving the working tree untouched.
   *
   * `git restore --staged` restores the index from HEAD, which is the right
   * operation whenever HEAD exists. On an **unborn** branch there is no HEAD to
   * restore from, and `restore --staged` fails outright, so the index entry is
   * removed with `git update-index --force-remove` instead. That is exactly the
   * right semantics there: on an unborn branch every index entry is newly
   * added, so "unstage" means "drop the entry", and the working-tree file is
   * left alone either way.
   * @param request - the paths request.
   * @param signal - the request's cancellation.
   * @returns what the mutation produced, with the refreshed snapshot.
   */
  async unstage(request: GitPathsRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const { sessionId, repoId, paths } = this.readPathsRequest(request)
    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      const args = before.unborn === true
        ? ['update-index', '--force-remove', ...pathspecArgs(paths)]
        : ['restore', '--staged', ...pathspecArgs(paths)]

      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: !sameChanges(before.changes, after.changes),
        detail: firstLine(result.stderr) || firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Discard working-tree edits to tracked paths.
   *
   * This is the one destructive operation in the contract, and the one the Host
   * must gate itself rather than trusting the client: a path git does not track
   * would be *deleted* by `git restore --worktree`, not restored, and a deleted
   * untracked file is not recoverable from git. Untracked paths are therefore
   * refused, and the refusal is checked twice — against the status snapshot the
   * client's own list came from, and again against `git ls-files`, which is the
   * authority on what the index holds.
   * @param request - the paths request.
   * @param signal - the request's cancellation.
   * @returns what the mutation produced, with the refreshed snapshot.
   * @throws {GitScmError} `git-scm/invalid-request` when a path is not a tracked
   *   working-tree modification.
   */
  async discard(request: GitPathsRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const { sessionId, repoId, paths } = this.readPathsRequest(request)
    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)

      const discardable = new Set(
        before.changes
          .filter((entry) => entry.area === 'worktree' && entry.status !== 'untracked' && entry.status !== 'conflicted')
          .map((entry) => entry.path),
      )
      const untracked = paths.filter((path) => {
        if (discardable.has(path)) return false
        return before.changes.some((entry) => entry.path === path && entry.status === 'untracked')
      })
      if (untracked.length > 0) {
        throw new GitScmError(
          'git-scm/invalid-request',
          `discard is refused for untracked paths, whose contents git cannot restore: ${untracked.join(', ')}`,
        )
      }

      const notDiscardable = paths.filter((path) => !discardable.has(path))
      if (notDiscardable.length > 0) {
        throw new GitScmError(
          'git-scm/invalid-request',
          `discard is refused for paths that are not tracked working-tree modifications: ${notDiscardable.join(', ')}`,
        )
      }
      // The authoritative gate: whatever the snapshot said, git itself decides
      // whether each path is in the index.
      const tracked = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['ls-files', '--error-unmatch', ...pathspecArgs(paths)],
        readOnly: true,
        tolerateNonZero: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      if (tracked.exitCode !== 0) {
        throw new GitScmError(
          'git-scm/invalid-request',
          'discard is refused: at least one path is not tracked by this repository',
          tracked.stderr,
        )
      }

      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['restore', '--worktree', ...pathspecArgs(paths)],
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: !sameChanges(before.changes, after.changes),
        detail: firstLine(result.stderr) || firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Commit the staged index.
   *
   * The message is trimmed and refused when empty, and the index is confirmed
   * non-empty before git runs, so the two most common refusals carry the
   * specific code the client localizes rather than a generic git failure.
   * Nothing is staged implicitly: a commit here commits what the user staged.
   * @param request - the commit request.
   * @param signal - the request's cancellation.
   * @returns what the mutation produced, with the refreshed snapshot.
   * @throws {GitScmError} `git-scm/empty-message` or `git-scm/nothing-staged`.
   */
  async commit(request: GitCommitRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return this.commitIndex(request, signal)
  }

  async commitWithIdentity(request: GitCommitWithIdentityRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return this.commitIndex(request, signal, {
      identityId: assertIdentityId(request.identityId),
      libraryRevision: assertIdentityRevision(request.libraryRevision),
    })
  }

  private async commitIndex(
    request: GitCommitRequest,
    signal: AbortSignal | undefined,
    selection?: GitIdentitySelection,
  ): Promise<GitMutationValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const message = typeof body['message'] === 'string' ? body['message'].trim() : ''
    if (message === '') {
      throw new GitScmError('git-scm/empty-message', 'the commit message must not be empty')
    }

    return this.mutate(sessionId, repoId, signal, async (repository) => {
      // The snapshot already read for the mutation answers "is anything
      // staged?" without a second git process, and porcelain v2 answers it
      // correctly on an unborn branch — where a `diff --cached` against a
      // missing HEAD is version-dependent.
      const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      if (!before.hasStagedChanges && before.counts.conflicted === 0) {
        throw new GitScmError('git-scm/nothing-staged', 'the index has nothing staged to commit')
      }

      let identity: GitSavedIdentity | undefined
      if (selection !== undefined) {
        const library = this.identityLibrary()
        identity = library.profiles.find((profile) => profile.id === selection.identityId)
        if (library.revision !== selection.libraryRevision || identity === undefined) throw identityConflict()
      }
      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['commit', '-m', message],
        ...(identity === undefined ? {} : { env: gitCommitIdentityEnvironment(identity), sensitive: true }),
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: true,
        detail: identity === undefined ? firstLine(result.stdout) || firstLine(result.stderr) : undefined,
        repository: after,
      }
    })
  }

  /** Read or edit the profile-wide library, or retry a repository-local default write. */
  async identity(request: GitIdentityRequest, signal?: AbortSignal): Promise<GitIdentityValue | GitIdentityLibrary | GitIdentityDefaultValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    if (request.action === 'read') {
      const cwd = request.repoId === undefined
        ? await this.workspace(sessionId, signal)
        : (await this.repository(sessionId, assertRepoId(request.repoId), signal)).repository.root
      return { ...this.identityLibrary(), defaultIdentity: await this.defaultIdentity(cwd, signal) }
    }
    if (request.action === 'set-default') {
      const repoId = assertRepoId(request.repoId)
      const identity = assertCommitIdentity(request.identity)
      return this.writeWorktree(
        async () => (await this.repository(sessionId, repoId, signal)).repository,
        signal,
        async ({ root }) => ({
          identitySaved: await this.writeDefaultIdentity(root, identity),
          defaultIdentity: await this.defaultIdentity(root),
        }),
      )
    }
    let edit: GitIdentityEdit
    switch (request.action) {
      case 'add': edit = { action: 'add', identity: assertCommitIdentity(request.identity) }; break
      case 'update': edit = { action: 'update', id: assertIdentityId(request.id), identity: assertCommitIdentity(request.identity) }; break
      case 'delete': edit = { action: 'delete', id: assertIdentityId(request.id) }; break
      default: throw new GitScmError('git-scm/invalid-request', 'unknown identity action')
    }
    const revision = assertIdentityRevision(request.revision)
    await this.workspace(sessionId, signal)
    const writeConfig = this.identityEditor()
    if (writeConfig === undefined) {
      throw new GitScmError('git-scm/identity-unavailable', 'this DSH profile cannot save identities')
    }
    try {
      await writeConfig((current) => {
        if (signal?.aborted === true) throw cancelledError()
        const profiles = readSavedIdentities(current['commitIdentities'])
        if (revision !== identityRevision(profiles)) throw identityConflict()
        return { ...current, commitIdentities: editIdentityList(profiles, edit) }
      })
    } catch (error) {
      if (error instanceof GitScmError) throw error
      throw new GitScmError('git-scm/identity-save-failed', 'DSH could not save the identity library')
    }
    return this.identityLibrary()
  }

  private identityLibrary(): GitIdentityLibrary {
    const configured = this.config.commitIdentities
    const value = configured !== undefined && 'get' in configured ? configured.get() : configured
    const profiles = readSavedIdentities(value)
    return { profiles, revision: identityRevision(profiles), canManage: this.identityEditor() !== undefined }
  }

  private identityEditor() {
    const configured = this.config.commitIdentities
    // Only advertise writes when this Host will see the editor's volatile updates.
    return configured !== undefined && 'get' in configured ? this.services.editOwnConfig?.() : undefined
  }

  private async defaultIdentity(cwd: string, signal?: AbortSignal): Promise<GitCommitIdentity | null> {
    try {
      const result = await runGit(this.executable, this.services, {
        cwd, args: ['var', 'GIT_AUTHOR_IDENT'], readOnly: true, tolerateNonZero: true,
        sensitive: true, stdoutBytes: 4096, signal, deadlineMs: this.deadlineMs,
      })
      return result.exitCode === 0 && !result.stdoutTruncated ? parseGitAuthorIdentity(result.stdout) : null
    } catch (error) {
      if (signal?.aborted === true) throw error
      return null
    }
  }

  private async writeDefaultIdentity(cwd: string, identity: GitCommitIdentity): Promise<boolean> {
    try {
      // Each Git rewrite is atomic, not the pair. Report a partial result and permit retry.
      // Once started, finish the attempt even when the browser leaves the page.
      for (const [key, value] of [['user.name', identity.name], ['user.email', identity.email]] as const) {
        await runGit(this.executable, this.services, {
          cwd, args: ['config', '--local', '--no-includes', '--replace-all', '--', key, value],
          sensitive: true, deadlineMs: this.deadlineMs,
        })
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * Read the commit history of one repository.
   *
   * Every field a caller can influence is either normalized or validated
   * against a list the Host built itself: `branch` must name a ref this
   * request's own refs call reported, so a client cannot hand git an arbitrary
   * revision expression.
   * @param request - the history request.
   * @param signal - the request's cancellation.
   * @returns the commits, oldest-last in the order git reported them.
   * @throws {GitScmError} classified per the contract.
   */
  async log(request: GitLogRequest, signal?: AbortSignal): Promise<GitLogValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const { repository } = await this.repository(sessionId, repoId, signal)

    const limit = clampLimit(body['limit'])
    const skip = clampSkip(body['skip'])

    // The ref whitelist is the injection fence: `git log <rev>` accepts a wide
    // grammar, and the only names it is allowed to see are the ones this
    // repository actually has, plus the dedicated `GIT_LOG_HEAD_REF` sentinel
    // meaning the current `HEAD` lineage alone (`''` queries all refs).
    const knownRefs = await listRefs(this.executable, this.services, repository, signal)
    const rawBranch = typeof body['branch'] === 'string' && body['branch'] !== '' ? body['branch'] : undefined
    const headOnly = rawBranch === GIT_LOG_HEAD_REF && !knownRefs.names.has(rawBranch)
    const branch = headOnly ? undefined : rawBranch
    if (branch !== undefined && !knownRefs.names.has(branch)) {
      throw new GitScmError(
        'git-scm/invalid-request',
        `branch ${JSON.stringify(branch)} is not a ref of this repository`,
      )
    }

    const search = normalizeText(body['search'])
    const author = normalizeText(body['author'])

    // Only `date` and `topological` have a git spelling. `author` and `message`
    // are narrowed on the client, which refuses to draw the graph in those
    // orders (`isGraphOrder`), so `--date-order` is the right base here: the
    // commits still arrive, and the client re-sorts what it received.
    const order = normalizeText(body['sort']) === 'topological' ? '--topo-order' : '--date-order'

    const maxCount = GIT_SCM_LOG_LIMITS.maxCount
    const readLog = (args: readonly string[], tolerateNonZero = false) => runGit(this.executable, this.services, {
      cwd: repository.root,
      args,
      readOnly: true,
      tolerateNonZero,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })

    const headProbe = await readLog(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], true)
    const hasHeadCommit = headProbe.exitCode === 0 && headProbe.stdout.trim() !== ''
    const revArgs: readonly string[] =
      branch !== undefined
        ? ['--end-of-options', branch]
        : headOnly
          ? ['HEAD']
          : ['--branches', '--remotes', '--tags', ...(hasHeadCommit ? ['HEAD'] : [])]

    const ascending = normalizeText(body['direction']) === 'asc'
    const unfilteredDesc = search === undefined && author === undefined && !ascending

    if (unfilteredDesc && skip >= maxCount) {
      const probe = await readLog([
        'log', order, '-z', '--pretty=tformat:%H', `--skip=${maxCount}`, '--max-count=1', ...revArgs, '--',
      ], true)
      if (probe.exitCode !== 0) {
        const snapshot = await readRepositorySnapshot(this.executable, this.services, repository, signal)
        if (snapshot.unborn === true && branch === undefined) {
          return { commits: [], truncated: false, nextSkip: null }
        }
        throw new GitScmError('git-scm/git-failed', 'git log failed', probe.stderr)
      }
      return { commits: [], nextSkip: null, truncated: probe.stdout.trim() !== '' }
    }

    const pageLimit = unfilteredDesc ? Math.min(limit, maxCount - skip) : limit
    const logArgs = unfilteredDesc
      ? [
          'log', order, '-z', '--pretty=tformat:%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%s',
          ...(skip > 0 ? [`--skip=${skip}`] : []),
          `--max-count=${pageLimit + 1}`,
          ...revArgs, '--',
        ]
      : [
          'log', order, '-z', '--pretty=tformat:%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%s',
          `--max-count=${maxCount + 1}`, ...revArgs, '--',
        ]

    // Read the bounded window (or exact single page when unfiltered) without large commit bodies.
    const result = await readLog(logArgs, true)
    if (result.exitCode !== 0) {
      // A machine-readable status distinguishes unborn HEAD from a failed log.
      const snapshot = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      if (snapshot.unborn === true && branch === undefined) {
        return { commits: [], truncated: false, nextSkip: null }
      }
      throw new GitScmError('git-scm/git-failed', 'git log failed', result.stderr)
    }

    const index = parseLog(logFields(result, 7))
    let page: GitLogCommit[]
    let nextSkip: number | null
    let truncated: boolean
    if (unfilteredDesc && index.length <= pageLimit + 1) {
      const hasMore = index.length > pageLimit
      page = index.slice(0, pageLimit)
      const end = skip + page.length
      nextSkip = hasMore && end < maxCount ? end : null
      truncated = hasMore
    } else {
      const matches = index.slice(0, maxCount).filter((commit) => {
        if (search !== undefined && !matchesAny(commit, search)) return false
        if (author !== undefined && !matchesAuthor(commit, author)) return false
        return true
      })
      if (ascending) matches.reverse()
      page = matches.slice(skip, skip + limit)
      const end = skip + page.length
      nextSkip = end < matches.length ? end : null
      truncated = nextSkip !== null || index.length > maxCount
    }
    let headReachable: ReadonlySet<string> | null = null
    if (page.length > 0 && hasHeadCommit && !headOnly) {
      const revList = await readLog(['rev-list', order, `--max-count=${maxCount + 1}`, 'HEAD', '--'], true)
      if (revList.exitCode === 0) {
        headReachable = new Set(revList.stdout.split(/\r?\n/).filter((line) => line !== ''))
      }
    }
    const commits: GitLogCommit[] = []
    // Keep the argument list short on Windows, including with SHA-256 IDs.
    for (let offset = 0; offset < page.length; offset += 128) {
      const batch = page.slice(offset, offset + 128)
      const bodies = logFields(await readLog([
        'log', '--no-walk=unsorted', '-z', '--pretty=tformat:%H%x00%b',
        ...batch.map((commit) => commit.hash), '--',
      ]), 2)
      if (bodies.length !== batch.length * 2 || batch.some((commit, i) => bodies[i * 2] !== commit.hash)) {
        throw new GitScmError('git-scm/git-failed', 'git log returned bodies for unexpected commits')
      }
      commits.push(...batch.map((commit, i) => ({
        ...commit,
        body: bodies[i * 2 + 1]!,
        ...(headOnly
          ? { onCurrentBranch: true }
          : headReachable !== null
            ? { onCurrentBranch: headReachable.has(commit.hash) }
            : {}),
      })))
    }
    attachRefs(commits, knownRefs.refs)
    return { commits, nextSkip, truncated }
  }

  /**
   * Read every branch, tag, and remote of one repository.
   * @param request - the refs request.
   * @param signal - the request's cancellation.
   * @returns the refs, grouped.
   * @throws {GitScmError} classified per the contract.
   */
  async refs(request: GitRefsRequest, signal?: AbortSignal): Promise<GitRefsValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const { repository } = await this.repository(sessionId, repoId, signal)

    const { refs } = await listRefs(this.executable, this.services, repository, signal)
    const remotes = await listRemotes(this.executable, this.services, repository, signal)

    const head = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['symbolic-ref', '--short', 'HEAD'],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })

    const current = head.exitCode === 0 ? head.stdout.trim() : undefined
    const branches = refs
      .filter((ref) => ref.kind === 'branch')
      .sort((left, right) => (left.name === current ? -1 : right.name === current ? 1 : left.name < right.name ? -1 : 1))
    return {
      branches: current === undefined ? branches : branches.map((ref) => (ref.name === current ? { ...ref, isHead: true } : ref)),
      remoteBranches: refs.filter((ref) => ref.kind === 'remote-branch'),
      tags: refs.filter((ref) => ref.kind === 'tag'),
      remotes,
    }
  }

  /**
   * Read the recent git invocations this Host has run **in this repository**.
   *
   * The ring itself is process-wide: one Host process may be serving several
   * Sessions at once, so the unfiltered ring would answer this request with
   * other Sessions' commands — absolute paths, argv, stdout and stderr — and
   * that is a disclosure, not a diagnostic. The repository is resolved through
   * this Session's own discovery first, so a client cannot ask for a root it
   * does not own; the ring is then filtered by that root.
   * @param request - the output request.
   * @param signal - the request's cancellation.
   * @returns the ring, newest first, restricted to this repository's root.
   */
  async output(request: GitOutputRequest, signal?: AbortSignal): Promise<GitOutputValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const { repository } = await this.repository(sessionId, repoId, signal)
    return this.outputRing.read(repository.root)
  }

  // ── Stage 3: network sync, branch tree, stash, and clone ──────────────────

  /**
   * Run one network sync (fetch/pull/push/sync) inside the mutation chain.
   *
   * The network deadline is an order of magnitude above the local one — a
   * clone or fetch over a slow link is legitimate — and the command's own
   * output is clipped before it reaches the wire.
   * @param sessionId - the Session owning the workspace.
   * @param repoId - the repository identity.
   * @param signal - the request's cancellation.
   * @param operation - the sync, given the resolved repository.
   * @returns the sync result with a refreshed snapshot.
   */
  private sync(
    sessionId: string,
    repoId: string,
    signal: AbortSignal | undefined,
    operation: (repository: DiscoveredRepository) => Promise<DraftMutation>,
  ): Promise<GitMutationValue> {
    return this.mutate(sessionId, repoId, signal, operation)
  }

  /** Build the run options one network command runs with. */
  private networkOptions(repository: DiscoveredRepository, signal?: AbortSignal) {
    return {
      cwd: repository.root,
      stdoutBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
      stderrBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
      ...(signal === undefined ? {} : { signal }),
      deadlineMs: GIT_SCM_NETWORK_LIMITS.deadlineMs,
    }
  }

  /**
   * Fetch from one remote, or all of them.
   * @param request - the fetch request.
   * @param signal - the request's cancellation.
   * @returns what the fetch produced, with the refreshed snapshot.
   */
  async fetch(request: GitFetchRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const prune = body['prune'] === true
    const remote = typeof body['remote'] === 'string' && body['remote'] !== '' ? assertSafeName(body['remote'], 'remote') : undefined

    return this.sync(sessionId, repoId, signal, async (repository) => {
      if (remote !== undefined) await this.assertRemoteExists(repository, remote, signal)
      const args = remote === undefined ? ['fetch', '--all'] : ['fetch', remote]
      if (prune) args.push('--prune')
      const result = await runGit(this.executable, this.services, {
        ...this.networkOptions(repository, signal),
        args,
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Pull the current branch's upstream.
   *
   * `--ff-only` is deliberate: a merge pull the user did not ask for is the
   * kind of surprise a panel must not create. A non-fast-forward is reported
   * as `sync-conflict`, which the panel turns into advice (fetch and decide,
   * or pull with a merge on the command line) rather than into a hidden merge
   * commit. A branch that tracks nothing is reported earlier and separately, as
   * `no-upstream`, because nothing was even attempted in that case.
   * @param request - the pull request.
   * @param signal - the request's cancellation.
   * @returns what the pull produced, with the refreshed snapshot.
   */
  async pull(request: GitPullRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const remote = typeof body['remote'] === 'string' && body['remote'] !== '' ? assertSafeName(body['remote'], 'remote') : undefined
    const branch = typeof body['branch'] === 'string' && body['branch'] !== '' ? assertSafeName(body['branch'], 'branch') : undefined
    const setUpstream = body['setUpstream'] === true
    if ((remote === undefined) !== (branch === undefined)) {
      throw new GitScmError('git-scm/invalid-request', 'a pull names either both remote and branch, or neither')
    }
    return this.sync(sessionId, repoId, signal, async (repository) => {
      const target: string[] = []
      if (remote === undefined || branch === undefined) {
        await this.assertUpstream(repository, signal)
      } else {
        // The explicit path exists for a repository whose branch tracks
        // nothing: an unborn one, or a branch created locally. It merges the
        // named remote branch with the same --ff-only rule and never guesses
        // a destination.
        await this.assertRemoteExists(repository, remote, signal)
        // Options come before the positional arguments: git would otherwise
        // read a trailing --set-upstream as a ref name.
        if (setUpstream) target.push('--set-upstream')
        target.push(remote, branch)
      }
      const result = await runGit(this.executable, this.services, {
        ...this.networkOptions(repository, signal),
        args: ['pull', '--ff-only', ...target],
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Push the current branch (or a named one) to its upstream.
   * @param request - the push request.
   * @param signal - the request's cancellation.
   * @returns what the push produced, with the refreshed snapshot.
   */
  async push(request: GitPushRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const remote = typeof body['remote'] === 'string' && body['remote'] !== '' ? assertSafeName(body['remote'], 'remote') : undefined
    const branch = typeof body['branch'] === 'string' && body['branch'] !== '' ? assertSafeName(body['branch'], 'branch') : undefined
    const setUpstream = body['setUpstream'] === true

    return this.sync(sessionId, repoId, signal, async (repository) => {
      const known = await listRefs(this.executable, this.services, repository, signal)
      if (branch !== undefined && !known.names.has(branch)) {
        throw new GitScmError('git-scm/branch-not-found', `branch ${JSON.stringify(branch)} is not a ref of this repository`)
      }
      if (remote !== undefined) await this.assertRemoteExists(repository, remote, signal)

      // `git push -u` with no destination is not the same request as
      // `git push -u origin main`: git refuses the bare form on a branch that
      // tracks nothing, which is exactly the branch this flag exists for. So a
      // `setUpstream` push fills in the two names git needs, from facts the Host
      // reads itself — the current branch, and the remote this repository has —
      // rather than leaving the caller to repeat what the repository already
      // knows.
      const args = ['push']
      if (setUpstream) args.push('-u')
      if (remote !== undefined && branch !== undefined) args.push(remote, branch)
      else if (setUpstream) {
        const target = await this.upstreamTarget(repository, branch, remote, known, signal)
        args.push(target.remote, target.branch)
      } else {
        await this.assertUpstream(repository, signal, 'push')
      }
      const result = await runGit(this.executable, this.services, {
        ...this.networkOptions(repository, signal),
        args,
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Pull then push in one turn.
   * @param request - the sync request.
   * @param signal - the request's cancellation.
   * @returns the combined result, with the snapshot after both commands.
   */
  async sync_(request: GitSyncRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    return this.sync(sessionId, repoId, signal, async (repository) => {
      await this.assertUpstream(repository, signal)
      const pulled = await runGit(this.executable, this.services, {
        ...this.networkOptions(repository, signal),
        args: ['pull', '--ff-only'],
      })
      const pushed = await runGit(this.executable, this.services, {
        ...this.networkOptions(repository, signal),
        args: ['push'],
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      const detail = firstLine(pushed.stderr) ?? firstLine(pulled.stderr) ?? firstLine(pulled.stdout)
      return { applied: true, detail, repository: after }
    })
  }

  /** Change exactly one repository remote setting, without opening a transport. */
  async remoteConfig(request: GitRemoteConfigRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const name = assertSafeName(requireString2(body, 'name'), 'remote name')
    const action = body['action']
    if (action !== 'add' && action !== 'set-fetch-url' && action !== 'set-push-url') {
      throw new GitScmError('git-scm/invalid-request', 'unknown remote configuration action')
    }
    const change = action === 'set-push-url'
      ? { action, url: body['url'] === null ? null : assertRemoteUrl(body['url']) } as const
      : { action, url: assertRemoteUrl(body['url']) } as const

    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const result = (applied: boolean): DraftMutation => ({ applied, detail: undefined, repository: undefined })
      const configFailure = () => new GitScmError('git-scm/remote-config-failed', 'Git could not read or write the repository configuration; check its permissions and config lock')
      const run = async (args: readonly string[], readOnly = false, tolerateNonZero = false) => {
        try {
          return await runGit(this.executable, this.services, {
            cwd: repository.root,
            args,
            readOnly,
            tolerateNonZero,
            sensitive: true,
            signal,
            deadlineMs: this.deadlineMs,
          })
        } catch (error) {
          if (error instanceof GitScmError && error.code === 'git-scm/git-failed') throw configFailure()
          throw error
        }
      }
      const names = await run(['remote'], true)
      if (names.stdoutTruncated) throw configFailure()
      const exists = names.stdout.split(/\r?\n/).includes(name)
      if (change.action === 'add') {
        if (exists) throw new GitScmError('git-scm/remote-already-exists', 'that remote name is already in use')
        const valid = await run(['check-ref-format', `refs/remotes/${name}/HEAD`], true, true)
        if (valid.exitCode !== 0) throw new GitScmError('git-scm/invalid-request', 'that name cannot be used for a Git remote')
        // No -f: this only writes the URL and the standard fetch refspec.
        await run(['remote', 'add', '--', name, change.url])
        return result(true)
      }
      if (!exists) throw new GitScmError('git-scm/remote-not-found', 'that remote is no longer configured')

      const { action, url } = change
      const key = `remote.${name}.${action === 'set-fetch-url' ? 'url' : 'pushurl'}`
      const localFlags = ['--local', '--no-includes']
      const read = async (flags: readonly string[]): Promise<string> => {
        const result = await run(['config', ...flags, '--null', '--show-origin', '--show-scope', '--get-all', '--', key], true, true)
        if (result.exitCode === 1 && result.stdout === '') return '' // no such key
        if (result.exitCode !== 0 || result.stdoutTruncated) throw configFailure()
        return result.stdout
      }
      const [effective, local] = await Promise.all([read(['--includes']), read(localFlags)])
      // One entry is scope NUL, path NUL, value NUL. Comparing provenance as
      // well as values catches included or wider settings even when they agree.
      const fields = local.split('\u0000')
      if (effective !== local || (local !== '' && (fields.length !== 4 || fields[0] !== 'local'))) {
        throw new GitScmError('git-scm/remote-config-conflict', 'this address has multiple values or comes from another Git configuration file; use Git to edit it')
      }
      if (url === null ? local === '' : fields[2] === url) return result(false)
      // Do not use --replace-all or --unset-all: don't overwrite multiple
      // addresses if another Git command changed the configuration meanwhile.
      await run(url === null
        ? ['config', ...localFlags, '--unset', '--', key]
        : ['config', ...localFlags, '--', key, url])
      return result(true)
    })
  }

  /**
   * Check out a branch, optionally creating it.
   * @param request - the checkout request.
   * @param signal - the request's cancellation.
   * @returns what the checkout produced, with the refreshed snapshot and HEAD.
   */
  async checkout(request: GitCheckoutRequest, signal?: AbortSignal): Promise<GitCheckoutValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const branch = assertSafeName(requireString2(body, 'branch'), 'branch')
    const create = body['create'] === true

    const value = await this.mutate<GitCheckoutValue>(sessionId, repoId, signal, async (repository) => {
      const known = await listRefs(this.executable, this.services, repository, signal)
      if (!create && !known.names.has(branch)) {
        throw new GitScmError(
          'git-scm/branch-not-found',
          `branch ${JSON.stringify(branch)} is not a ref of this repository`,
        )
      }

      const args = create ? ['checkout', '-b', branch] : ['checkout', branch]
      // A checkout that would clobber local edits is refused by git; the panel
      // shows the specific conflict code rather than a generic git failure.
      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        tolerateNonZero: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
        args,
      })
      if (result.exitCode !== 0) {
        throw new GitScmError(
          'git-scm/checkout-conflict',
          `checkout of ${JSON.stringify(branch)} was refused; local changes would be overwritten`,
          result.stderr,
        )
      }
      const head = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['symbolic-ref', '--short', 'HEAD'],
        readOnly: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
        branch: head.exitCode === 0 ? head.stdout.trim() : branch,
      }
    })

    const extra = value as GitMutationValue & { branch?: string }
    return {
      applied: value.applied,
      ...(value.detail === undefined ? {} : { detail: value.detail }),
      ...(value.repository === undefined ? {} : { repository: value.repository }),
      branch: extra.branch ?? branch,
    }
  }

  /**
   * Create a branch, optionally switching to it.
   * @param request - the branch-create request.
   * @param signal - the request's cancellation.
   * @returns the mutation result with the post-change refs.
   */
  async branchCreate(request: GitBranchCreateRequest, signal?: AbortSignal): Promise<GitBranchValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const name = assertSafeName(requireString2(body, 'name'), 'name')
    const start = typeof body['start'] === 'string' && body['start'] !== '' ? assertSafeName(body['start'], 'start') : undefined
    const checkout = body['checkout'] === true

    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const knownBefore = await listRefs(this.executable, this.services, repository, signal)
      if (knownBefore.names.has(name)) {
        throw new GitScmError('git-scm/invalid-request', `branch ${JSON.stringify(name)} already exists`)
      }
      if (start !== undefined && !knownBefore.names.has(start)) {
        throw new GitScmError('git-scm/branch-not-found', `start point ${JSON.stringify(start)} is not a ref of this repository`)
      }

      const args = start === undefined ? ['branch', name] : ['branch', name, start]
      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
        args,
      })
      if (checkout) {
        await runGit(this.executable, this.services, {
          cwd: repository.root,
          ...(signal === undefined ? {} : { signal }),
          ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
          args: ['checkout', name],
        })
      }
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      const refs = await this.refsValue(repository, signal)
      const head = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['symbolic-ref', '--short', 'HEAD'],
        readOnly: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
        refs,
        // When the caller asked to switch, the dialog re-labels itself with the
        // branch HEAD actually names; absent otherwise.
        ...(checkout && head.exitCode === 0 ? { branch: head.stdout.trim() } : {}),
      }
    })
  }

  /**
   * Rename a branch.
   * @param request - the branch-rename request.
   * @param signal - the request's cancellation.
   * @returns the mutation result with the post-change refs.
   */
  async branchRename(request: GitBranchRenameRequest, signal?: AbortSignal): Promise<GitBranchValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const from = assertSafeName(requireString2(body, 'from'), 'from')
    const to = assertSafeName(requireString2(body, 'to'), 'to')

    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const known = await listRefs(this.executable, this.services, repository, signal)
      if (!known.names.has(from)) {
        throw new GitScmError('git-scm/branch-not-found', `branch ${JSON.stringify(from)} is not a ref of this repository`)
      }
      if (known.names.has(to)) {
        throw new GitScmError('git-scm/invalid-request', `branch ${JSON.stringify(to)} already exists`)
      }

      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
        args: ['branch', '-m', from, to],
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      const refs = await this.refsValue(repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
        refs,
      }
    })
  }

  /**
   * Delete a branch.
   *
   * The current branch is refused — git refuses it too, but the specific code
   * lets the panel say so before the command runs. A non-force delete of an
   * unmerged branch fails with git's own error, which the panel discloses;
   * a force delete carries the client's confirmation and is sent as `-D`.
   * @param request - the branch-delete request.
   * @param signal - the request's cancellation.
   * @returns the mutation result with the post-change refs.
   */
  async branchDelete(request: GitBranchDeleteRequest, signal?: AbortSignal): Promise<GitBranchValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const name = assertSafeName(requireString2(body, 'name'), 'name')
    const force = body['force'] === true

    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const head = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['symbolic-ref', '--short', 'HEAD'],
        readOnly: true,
        tolerateNonZero: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      if (head.exitCode === 0 && head.stdout.trim() === name) {
        throw new GitScmError('git-scm/invalid-request', `branch ${JSON.stringify(name)} is checked out and cannot be deleted`)
      }
      const known = await listRefs(this.executable, this.services, repository, signal)
      if (!known.names.has(name)) {
        throw new GitScmError('git-scm/branch-not-found', `branch ${JSON.stringify(name)} is not a ref of this repository`)
      }

      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        tolerateNonZero: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
        args: force ? ['branch', '-D', name] : ['branch', '-d', name],
      })
      if (result.exitCode !== 0) {
        throw new GitScmError(
          'git-scm/git-failed',
          `branch ${JSON.stringify(name)} was not deleted; its commits may not be merged`,
          result.stderr,
        )
      }
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      const refs = await this.refsValue(repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
        refs,
      }
    })
  }

  /**
   * Stash the working tree and index.
   * @param request - the stash request.
   * @param signal - the request's cancellation.
   * @returns the mutation result.
   */
  async stash(request: GitStashRequest, signal?: AbortSignal): Promise<GitStashValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const message = typeof body['message'] === 'string' && body['message'].trim() !== '' ? body['message'].trim() : undefined
    const includeUntracked = body['includeUntracked'] === true

    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      if (!before.hasStagedChanges && before.counts.worktree === 0 && before.counts.untracked === 0) {
        throw new GitScmError('git-scm/nothing-staged', 'there is no local change to stash')
      }
      const args = ['stash', 'push']
      if (includeUntracked) args.push('-u')
      if (message !== undefined) args.push('-m', message)
      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
        args,
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: !sameChanges(before.changes, after.changes),
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Pop one stash entry back onto the working tree.
   * @param request - the stash-pop request.
   * @param signal - the request's cancellation.
   * @returns the mutation result.
   */
  async stashPop(request: GitStashPopRequest, signal?: AbortSignal): Promise<GitStashValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const requested = typeof body['index'] === 'number' && Number.isFinite(body['index']) ? Math.floor(body['index']) : 0

    return this.mutate(sessionId, repoId, signal, async (repository) => {
      const entries = await this.stashEntries(repository, signal)
      if (entries.length === 0) {
        throw new GitScmError('git-scm/invalid-request', 'the repository has no stash entries')
      }
      // Only the Host's own list indexes git: the client's number selects
      // *which* entry, and the value git sees is this list's, never a string.
      if (requested < 0 || requested >= entries.length) {
        throw new GitScmError('git-scm/invalid-request', `stash entry ${requested} does not exist`)
      }
      const entry = entries[requested]
      if (entry === undefined) {
        throw new GitScmError('git-scm/invalid-request', `stash entry ${requested} does not exist`)
      }
      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
        args: ['stash', 'pop', `stash@{${entry.index}}`],
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? firstLine(result.stdout),
        repository: after,
      }
    })
  }

  /**
   * Clone a repository into a new directory inside the Session workspace.
   *
   * The fence is doubled: `assertCloneFolder` refuses anything but a plain
   * directory name before the path is built, and `isWithinRoot` re-checks the
   * joined absolute path before git runs. The clone is a *sibling* of the
   * repositories the Session already has — not inside one — because a nested
   * clone would then appear twice in discovery.
   *
   * This deliberately does **not** go through {@link mutate}, which begins by
   * resolving a repository: the target directory does not exist yet, and the
   * whole point of the route is the workspace that has no repository at all —
   * routing it through the repository-resolving path made "clone into an empty
   * workspace" fail every time. The command is still serialized, keyed by the
   * Session alone, because there is no repository to name a finer key with and
   * two clones of one workspace must not race on the same destination.
   * @param request - the clone request.
   * @param signal - the request's cancellation.
   * @returns the discovery result after the clone.
   */
  async clone(request: GitCloneRequest, signal?: AbortSignal): Promise<GitCloneValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    // `repoId` is optional here and is only validated, never resolved: a clone
    // creates its target rather than acting on a repository the Session already
    // discovered, so a request from a workspace with no repository — or one
    // carrying an identity discovery has since retired — is legitimate, and the
    // value is not used. An empty string means "no identity given".
    if (typeof body['repoId'] === 'string' && body['repoId'] !== '') assertRepoId(body['repoId'])
    const folder = assertCloneFolder(typeof body['folder'] === 'string' ? body['folder'] : '')
    const url = assertCloneUrl(typeof body['url'] === 'string' ? body['url'] : '')

    const workspaceRoot = await this.workspace(sessionId, signal)
    const target = join(workspaceRoot, folder)
    if (!isWithinRoot(workspaceRoot, target) || target === workspaceRoot) {
      throw new GitScmError('git-scm/clone-refused', `the target folder ${JSON.stringify(folder)} does not resolve inside the Session workspace`)
    }

    const exists = await runGit(this.executable, this.services, {
      cwd: workspaceRoot,
      args: ['rev-parse', '--resolve-git-dir', folder],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    if (exists.exitCode === 0) {
      throw new GitScmError('git-scm/clone-refused', `the folder ${JSON.stringify(folder)} already contains a git repository`)
    }

    await this.chains.run(`clone\u0000${sessionId}`, async () => {
      // The clone runs from the *workspace*, not from a repository: the target
      // is a sibling of the repositories the Session already has, and `folder`
      // is relative to the workspace root. The network bounds are spelled out
      // because `networkOptions` takes a repository this request may not have.
      await runGit(this.executable, this.services, {
        cwd: workspaceRoot,
        args: ['clone', url, folder],
        stdoutBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
        stderrBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
        deadlineMs: GIT_SCM_NETWORK_LIMITS.deadlineMs,
        ...(signal === undefined ? {} : { signal }),
      })
      return undefined
    })

    this.invalidateDiscovery()
    const discovery = await this.runDiscovery(workspaceRoot, signal, true)
    const repositories = await mapLimit(discovery.repositories, 4, (candidate) =>
      readRepositorySnapshot(this.executable, this.services, candidate, signal),
    )
    return {
      applied: true,
      path: target,
      repositories,
      scanTruncated: discovery.scanTruncated,
      workspaceRoot,
    }
  }

  /**
   * Initialize a git repository at the Session workspace root.
   *
   * This deliberately does **not** go through {@link mutate}, and for a
   * stronger reason than clone's: `mutate` begins by resolving a repository
   * identity through discovery, and the only workspace this route is for is the
   * one that has no repository to resolve. There is nothing to name, so the
   * command is serialized on the Session alone — two inits of one workspace
   * must not race, and no finer key exists.
   *
   * The pre-check is a **business refusal** rather than a bare `git init`
   * failure. Running `git init` inside an existing repository succeeds and
   * re-initializes it, which is not what the caller asked for and would be
   * reported as success; and a workspace that is a *subdirectory* of an outer
   * checkout is the same hazard one level removed. `rev-parse
   * --show-toplevel` answers both cases at once, because it walks up to the
   * ancestor repository, and its answer is what the refusal message quotes so
   * the user can see which repository claimed the workspace.
   * @param request - the init request.
   * @param signal - the request's cancellation.
   * @returns the discovery result after the init.
   * @throws {GitScmError} `git-scm/init-refused` when the workspace root
   *   already lies inside a repository, or the usual classified failures from
   *   `git init` itself.
   */
  async init(request: GitInitRequest, signal?: AbortSignal): Promise<GitInitValue> {
    const { identitySaved: _identitySaved, ...initialized } = await this.initialize(request, signal)
    return initialized
  }

  async initWithIdentity(request: GitInitWithIdentityRequest, signal?: AbortSignal): Promise<GitInitWithIdentityValue> {
    return this.initialize(request, signal, assertCommitIdentity(request.identity))
  }

  private async initialize(
    request: GitInitRequest,
    signal: AbortSignal | undefined,
    identity?: GitCommitIdentity,
  ): Promise<GitInitWithIdentityValue> {
    const sessionId = requireString(request as unknown as Record<string, unknown>, 'sessionId')
    const initialized = await this.writeWorktree(
      async () => ({ root: await this.workspace(sessionId, signal) }),
      signal,
      async ({ root }) => {
        // Check *inside* the write queue, including for two Sessions in the same directory.
        const inside = await runGit(this.executable, this.services, {
          cwd: root, args: ['rev-parse', '--show-toplevel'], readOnly: true, tolerateNonZero: true,
          signal, deadlineMs: this.deadlineMs,
        })
        if (inside.exitCode === 0) {
          throw new GitScmError('git-scm/init-refused', 'the workspace already belongs to a git repository at ' + (inside.stdout.trim() || root))
        }
        if (signal?.aborted === true) throw cancelledError()
        // No branch choice or first commit. After dispatch, finish the init and requested
        // config attempt even if the sidebar is closed (each git call has a deadline).
        await runGit(this.executable, this.services, { cwd: root, args: ['init'], deadlineMs: this.deadlineMs })
        return { workspaceRoot: root, identitySaved: identity !== undefined && await this.writeDefaultIdentity(root, identity) }
      },
    )
    const { workspaceRoot } = initialized
    this.invalidateDiscovery()
    const discovery = await this.runDiscovery(workspaceRoot, signal, true)
    const repositories = await mapLimit(discovery.repositories, 4, (candidate) =>
      readRepositorySnapshot(this.executable, this.services, candidate, signal),
    )
    return {
      ...initialized,
      applied: true,
      path: workspaceRoot,
      repositories,
      scanTruncated: discovery.scanTruncated,
    }
  }

  /**
   * List the repository's stash entries.
   * @param request - the stash-list request.
   * @param signal - the request's cancellation.
   * @returns the entries, newest first, with plain indexes.
   */
  async stashList(request: GitStashListRequest, signal?: AbortSignal): Promise<GitStashListValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const { repository } = await this.repository(sessionId, repoId, signal)
    return { entries: await this.stashEntries(repository, signal) }
  }

  /**
   * Revert one commit, appending its inverse to the current branch.
   *
   * A merge commit has no single inverse, so git needs `-m 1` to be told which
   * side is the mainline; without it `git revert` refuses outright. The parent
   * count is read from git rather than inferred from the log page the client
   * saw, so the answer is this repository's, not the client's recollection.
   *
   * A conflict is **not** an error and is **not** rolled back: git has already
   * applied part of the inverse change, the working tree carries the conflict
   * markers, and `git revert --abort` would throw that work away. The result
   * says so through `conflicted` and the user resolves it.
   * @param request - the revert request.
   * @param signal - the request's cancellation.
   * @returns the revert outcome, with the refreshed snapshot.
   * @throws {GitScmError} `git-scm/commit-not-found` for an unusable hash, or
   *   `git-scm/git-failed` when the revert failed without leaving conflicts.
   */
  async revert(request: GitRevertRequest, signal?: AbortSignal): Promise<GitRevertValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])

    return this.mutate<GitRevertValue>(sessionId, repoId, signal, async (repository) => {
      const hash = await this.resolveCommitHash(repository, body['hash'], signal)

      // A merge commit has two or more parents, and `git revert` refuses one
      // without a mainline. `cat-file -p` prints the commit object itself, so
      // one `parent ` header per parent is the whole answer — there is no walk
      // to bound and no paging flag that could change it. A failure here is
      // impossible in practice: `resolveCommitHash` just proved the object
      // exists, and it is only unreachable if another process pruned it in
      // between, in which case read-only `git-failed` is the honest answer.
      const commit = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['cat-file', '-p', hash],
        readOnly: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const parentCount = commit.stdout
        .split('\n')
        .filter((line) => line.startsWith('parent ')).length

      // `--no-edit` is mandatory rather than tidy: the plugin must never open
      // an editor, and the base environment's `GIT_EDITOR=true` is a second
      // fence behind this flag, not a substitute for it.
      const args = parentCount > 1
        ? ['revert', '--no-edit', '-m', '1', hash]
        : ['revert', '--no-edit', hash]

      // Snapshot the tree before the revert: the failure path below needs this
      // to tell a conflict this revert caused from one that predates it, and
      // the read must happen before the revert runs — a snapshot taken after
      // would already include this revert's own changes.
      const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)

      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args,
        tolerateNonZero: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)

      if (result.exitCode === 0) {
        return {
          applied: true,
          detail: firstLine(result.stdout) ?? firstLine(result.stderr),
          repository: after,
          conflicted: false,
        }
      }
      // A non-zero exit alone cannot tell "conflicted" from "refused", and the
      // post-revert snapshot alone cannot tell a conflict this revert caused
      // from one that predates it (git refuses up front when the index already
      // has unmerged entries, applying nothing). The count must *grow* to be
      // attributable to this revert; a refusal on top of pre-existing conflicts
      // falls through to the `git-failed` throw below.
      if (after.counts.conflicted > before.counts.conflicted) {
        return {
          applied: true,
          detail: firstLine(result.stderr) ?? 'the revert left conflicts to resolve; nothing was rolled back',
          repository: after,
          conflicted: true,
        }
      }
      throw new GitScmError(
        'git-scm/git-failed',
        `revert of ${JSON.stringify(hash)} failed`,
        result.stderr,
      )
    })
  }

  /**
   * Move HEAD to another commit, per the requested mode.
   *
   * The reachability fence is the product decision this route exists to carry:
   * reset is only offered for a commit the current branch already contains, so
   * a reset can undo work on this branch but can never silently move HEAD onto
   * unrelated history. The check runs on the canonical hash, after resolution.
   * @param request - the reset request.
   * @param signal - the request's cancellation.
   * @returns the reset outcome, with the refreshed snapshot.
   * @throws {GitScmError} `git-scm/invalid-request` for an unknown mode,
   *   `git-scm/commit-not-found` for an unusable hash, or
   *   `git-scm/commit-unreachable` when the commit is not on this branch.
   */
  async reset(request: GitResetRequest, signal?: AbortSignal): Promise<GitResetValue> {
    const body = request as unknown as Record<string, unknown>
    const sessionId = requireString(body, 'sessionId')
    const repoId = assertRepoId(body['repoId'])
    const mode = readResetMode(body['mode'])

    return this.mutate<GitResetValue>(sessionId, repoId, signal, async (repository) => {
      const hash = await this.resolveCommitHash(repository, body['hash'], signal)

      // `merge-base --is-ancestor` answers through its exit code alone: 0 when
      // the commit is an ancestor of HEAD, 1 when it is not. On an unborn
      // branch HEAD does not exist, so this fails too — and refusing there is
      // correct, because a repository with no commits has no history to reset.
      const ancestor = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['merge-base', '--is-ancestor', hash, 'HEAD'],
        readOnly: true,
        tolerateNonZero: true,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      if (ancestor.exitCode !== 0) {
        // Read only to refine the message: the refusal itself is the same
        // either way, and an unborn branch deserves to hear which case it is
        // rather than a claim about a branch that has no commits at all.
        const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
        throw new GitScmError(
          'git-scm/commit-unreachable',
          before.unborn === true
            ? `the current branch has no commits yet, so there is no history to reset to ${JSON.stringify(hash)}`
            : 'the commit is not reachable from the current branch, so reset was refused',
          ancestor.stderr,
        )
      }

      // No `tolerateNonZero`: a refusal here is a genuine failure and the
      // command layer's own `git-failed` is the right classification for it.
      const result = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['reset', `--${mode}`, hash],
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      return {
        applied: true,
        detail: firstLine(result.stdout) ?? firstLine(result.stderr),
        repository: after,
      }
    })
  }

  /**
   * Resolve a caller-supplied commit hash to this repository's own canonical
   * object id.
   *
   * The same fence `log` builds for a branch name, for the same reason: git's
   * revision grammar is far wider than "one commit" — it accepts `HEAD~1`,
   * `main^`, `origin/main`, and, worst of all, anything beginning with `-`,
   * which its option parser reads as a flag. Nothing here is passed to git
   * verbatim: the shape check refuses everything but a hex object id, and
   * `rev-parse --verify <hash>^{commit}` then decides whether this repository
   * actually has it. Only the full hexadecimal ID Git produced is used.
   * @param repository - the repository the commit must belong to.
   * @param input - the caller-supplied hash.
   * @param signal - the request's cancellation.
   * @returns the canonical lowercase hash.
   * @throws {GitScmError} `git-scm/invalid-request` when it is not a string, or
   *   `git-scm/commit-not-found` when it is not an object id this repository has.
   */
  private async resolveCommitHash(
    repository: DiscoveredRepository,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    if (typeof input !== 'string' || input === '') {
      throw new GitScmError('git-scm/invalid-request', 'hash must be a non-empty string')
    }
    if (!OBJECT_ID.test(input)) {
      throw new GitScmError(
        'git-scm/commit-not-found',
        'hash must be a hexadecimal object id, not a revision expression',
      )
    }

    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      // `^{commit}` peels a tag or other object to the commit it names, and
      // makes a non-commit (a blob, a tree) fail instead of resolving.
      args: ['rev-parse', '--verify', `${input}^{commit}`],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const resolved = result.exitCode === 0 ? result.stdout.trim() : ''
    if (!CANONICAL_OBJECT_ID.test(resolved)) {
      throw new GitScmError(
        'git-scm/commit-not-found',
        `the repository has no commit ${JSON.stringify(input)}`,
        result.stderr,
      )
    }
    return resolved
  }

  /** Read the stash list of one already-resolved repository. */
  private async stashEntries(repository: DiscoveredRepository, signal?: AbortSignal): Promise<readonly GitStashEntry[]> {
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['stash', 'list', '--format=%gd%x1f%h%x1f%gs'],
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const entries: GitStashEntry[] = []
    for (const line of result.stdout.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      const fields = trimmed.split('\u001f')
      const ref = fields[0] ?? ''
      const hash = fields[1] ?? ''
      const message = fields.slice(2).join('\u001f')
      // The ref is git's own `stash@{N}`; N is the plain index the client
      // echoes back and the Host re-validates.
      const match = /^stash@\{(\d+)\}$/.exec(ref)
      if (match === null) continue
      entries.push({ index: Number.parseInt(match[1] ?? '0', 10), message, hash })
    }
    return entries
  }

  /** Build the refs value for an already-resolved repository. */
  private async refsValue(repository: DiscoveredRepository, signal?: AbortSignal): Promise<GitRefsValue> {
    const { refs } = await listRefs(this.executable, this.services, repository, signal)
    const remotes = await listRemotes(this.executable, this.services, repository, signal)
    const head = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['symbolic-ref', '--short', 'HEAD'],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const current = head.exitCode === 0 ? head.stdout.trim() : undefined
    const branches = refs
      .filter((ref) => ref.kind === 'branch')
      .sort((left, right) => (left.name === current ? -1 : right.name === current ? 1 : left.name < right.name ? -1 : 1))
    return {
      branches: current === undefined ? branches : branches.map((ref) => (ref.name === current ? { ...ref, isHead: true } : ref)),
      remoteBranches: refs.filter((ref) => ref.kind === 'remote-branch'),
      tags: refs.filter((ref) => ref.kind === 'tag'),
      remotes,
    }
  }

  /** Refuse when a named remote is not configured on the repository. */
  private async assertRemoteExists(
    repository: DiscoveredRepository,
    remote: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const remotes = await listRemotes(this.executable, this.services, repository, signal)
    if (!remotes.some((entry) => entry.name === remote)) {
      throw new GitScmError('git-scm/branch-not-found', `remote ${JSON.stringify(remote)} is not configured on this repository`)
    }
  }

  /**
   * Work out which remote and branch a `setUpstream` push should name.
   *
   * `git push -u` needs a destination, and the panel's one-click recovery does
   * not have one to send: the branch it is fixing is the branch that tracks
   * nothing. Both halves are therefore read here:
   *
   * - **The branch** is whichever branch HEAD names. Only a real branch can be
   *   given an upstream, so a detached HEAD is refused with the same code the
   *   pull uses — there is no branch to track anything.
   * - **The remote** is the one the caller named, else the repository's own
   *   upstream remote when it has one, else its only remote. Two or more
   *   remotes with no way to choose between them is refused rather than
   *   guessed: pushing a branch to an arbitrary remote is a side effect a panel
   *   must not invent.
   * @param repository - the resolved repository.
   * @param branch - the branch the caller named, when it named one.
   * @param remote - the remote the caller named, when it named one.
   * @param known - the refs read this operation already made.
   * @param signal - the request's cancellation.
   * @returns the remote and branch to hand git.
   */
  private async upstreamTarget(
    repository: DiscoveredRepository,
    branch: string | undefined,
    remote: string | undefined,
    known: { readonly names: ReadonlySet<string> },
    signal?: AbortSignal,
  ): Promise<{ readonly remote: string; readonly branch: string }> {
    const remotes = await listRemotes(this.executable, this.services, repository, signal)
    const tracked = remote === undefined ? await this.configuredRemote(repository, signal) : undefined
    const only = remotes.length === 1 ? remotes[0]?.name : undefined
    const chosen = remote ?? tracked ?? only
    if (chosen === undefined) {
      throw new GitScmError(
        'git-scm/sync-conflict',
        remotes.length === 0
          ? 'no remote is configured, so there is nothing to set as an upstream; add one first'
          : `this repository has ${remotes.length} remotes and nothing says which one to push to; name it`,
      )
    }
    if (!remotes.some((entry) => entry.name === chosen)) {
      throw new GitScmError('git-scm/branch-not-found', `remote ${JSON.stringify(chosen)} is not configured on this repository`)
    }
    if (branch !== undefined) return { remote: chosen, branch }

    const head = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['symbolic-ref', '--short', 'HEAD'],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const current = head.exitCode === 0 ? head.stdout.trim() : ''
    if (current === '' || !known.names.has(current)) {
      throw new GitScmError(
        'git-scm/no-upstream',
        'HEAD names no branch of this repository, so there is no branch to give an upstream',
        head.stderr,
      )
    }
    return { remote: chosen, branch: current }
  }

  /** Read the remote the current branch already tracks, if it tracks one. */
  private async configuredRemote(repository: DiscoveredRepository, signal?: AbortSignal): Promise<string | undefined> {
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    if (result.exitCode !== 0) return undefined
    const upstream = result.stdout.trim()
    const slash = upstream.indexOf('/')
    return slash <= 0 ? undefined : upstream.slice(0, slash)
  }

  /**
   * Refuse an implicit pull, push or sync when there is no upstream.
   *
   * The check is a read, and it fails before any network command runs, so the
   * panel can say "no upstream" instead of git's "no tracking information".
   */
  private async assertUpstream(
    repository: DiscoveredRepository,
    signal?: AbortSignal,
    action: 'pull' | 'push' = 'pull',
  ): Promise<void> {
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      // The long spelling: `@{u}` is ambiguous on some git versions, and
      // `@{upstream}` is the documented full form.
      args: ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    if (result.exitCode !== 0) {
      throw new GitScmError(
        'git-scm/no-upstream',
        action === 'push'
          ? 'the current branch has no upstream; use “push and set upstream” first'
          : 'the current branch has no upstream to pull from; pull an explicit remote branch, or push with “set upstream” first',
        result.stderr,
      )
    }
  }

  /**
   * Read and validate the shared paths request shape.
   * @param request - the paths request.
   * @returns the Session, the repository identity, and the validated paths.
   */
  private readPathsRequest(request: GitPathsRequest): {
    sessionId: string
    repoId: string
    paths: readonly string[]
  } {
    const body = request as unknown as Record<string, unknown>
    return {
      sessionId: requireString(body, 'sessionId'),
      repoId: assertRepoId(body['repoId']),
      paths: assertRepoPaths(body['paths'], 'paths'),
    }
  }

  /**
   * Run one mutation serialized against every other mutation of the same
   * repository.
   * @param sessionId - the Session owning the workspace.
   * @param repoId - the repository identity.
   * @param signal - the request's cancellation.
   * @param operation - the mutation, given the resolved repository.
   * @returns the mutation result.
   */
  private async mutate<Value extends GitMutationValue = GitMutationValue>(
    sessionId: string,
    repoId: string,
    signal: AbortSignal | undefined,
    operation: (repository: DiscoveredRepository) => Promise<DraftMutation & Omit<Value, keyof GitMutationValue>>,
  ): Promise<Value> {
    return this.writeWorktree(
      async () => (await this.repository(sessionId, repoId, signal)).repository,
      signal,
      async (repository) => cleanMutation(await operation(repository)) as Value,
    )
  }

  private async writeWorktree<Target extends { readonly root: string }, Value>(
    locate: () => Promise<Target>,
    signal: AbortSignal | undefined,
    operation: (target: Target) => Promise<Value>,
  ): Promise<Value> {
    const worktree = async ({ root }: Target): Promise<string> => {
      try {
        return await realpath(root)
      } catch {
        throw new GitScmError('git-scm/repository-unavailable', 'the repository worktree could not be resolved')
      }
    }
    const checkCancelled = () => {
      if (signal?.aborted) throw cancelledError()
    }
    checkCancelled()
    const target = await locate()
    const key = await worktree(target)
    const chainKey = `worktree\u0000${key}`
    const waited = this.chains.has(chainKey)
    return this.chains.run(chainKey, async () => {
      checkCancelled()
      if (waited && await worktree(target) !== key) {
        throw new GitScmError('git-scm/repository-unavailable', 'the repository worktree changed while waiting')
      }
      checkCancelled()
      try {
        return await operation(target)
      } finally {
        this.invalidateDiscovery()
      }
    })
  }
}

/** Split an aggregated `git diff` body into per-file patches keyed by repo path. */
function splitAggregatedDiff(
  text: string,
  knownPaths: ReadonlySet<string>,
  streamTruncated: boolean,
): ReadonlyMap<string, { readonly text: string; readonly binary: boolean; readonly truncated: boolean }> {
  const out = new Map<string, { readonly text: string; readonly binary: boolean; readonly truncated: boolean }>()
  if (text === '') return out
  const starts: number[] = []
  if (text.startsWith('diff --git ')) starts.push(0)
  let searchFrom = 0
  for (;;) {
    const found = text.indexOf('\ndiff --git ', searchFrom)
    if (found === -1) break
    starts.push(found + 1)
    searchFrom = found + 12
  }
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!
    const end = i + 1 < starts.length ? starts[i + 1]! : text.length
    const patch = text.slice(start, end)
    const lineEnd = patch.indexOf('\n')
    const headerLine = (lineEnd === -1 ? patch : patch.slice(0, lineEnd)).replace(/\r$/, '')
    const rest = headerLine.slice('diff --git '.length)
    let matchedPath: string | undefined
    if (rest.startsWith('a/') && rest.length >= 7 && (rest.length - 5) % 2 === 0) {
      const len = (rest.length - 5) / 2
      const left = rest.slice(2, 2 + len)
      const sep = rest.slice(2 + len, 5 + len)
      const right = rest.slice(5 + len)
      if (sep === ' b/' && left === right && knownPaths.has(right)) {
        matchedPath = right
      }
    }
    if (matchedPath === undefined) {
      for (const candidate of knownPaths) {
        if (
          patch.includes(`\n+++ b/${candidate}\n`) ||
          patch.includes(`\n--- a/${candidate}\n`) ||
          rest.endsWith(` b/${candidate}`) ||
          rest.endsWith(` "b/${candidate.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
        ) {
          matchedPath = candidate
          break
        }
      }
    }
    if (matchedPath !== undefined) {
      const isLast = i === starts.length - 1
      out.set(matchedPath, {
        text: patch,
        binary: BINARY_MARKER.test(patch),
        truncated: isLast && streamTruncated,
      })
    }
  }
  return out
}

/** Flags every diff command carries, so the output is deterministic and inert. */
const DIFF_FLAGS: readonly string[] = [
  '--no-color',
  // An external diff driver or a textconv filter is a configured program this
  // plugin would otherwise execute on request. Neither is needed to show a
  // unified diff, so both are off.
  '--no-ext-diff',
  '--no-textconv',
]

/** Git's own marker for a binary body. */
const BINARY_MARKER = /^(Binary files |GIT binary patch)/m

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
const OBJECT_ID = /^[0-9a-fA-F]{4,64}$/

/** The canonical form {@link GitScmHost} requires before it hands git a hash. */
const CANONICAL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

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
function readResetMode(input: unknown): GitResetMode {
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
function firstLine(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

/**
 * Drop an absent `detail`, so the envelope carries no `undefined` field.
 *
 * `exactOptionalPropertyTypes` makes this a type requirement, but it is also a
 * wire requirement: `JSON.stringify` would drop the key anyway, and building
 * the object without it keeps the value JSON-round-trippable in memory too.
 * @param value - the draft mutation result.
 * @returns the same result with `detail` present only when it has a value.
 */
function cleanMutation(value: DraftMutation): GitMutationValue {
  const applied = { applied: value.applied }
  const withRepository =
    value.repository === undefined ? applied : { ...applied, repository: value.repository }
  const withRefs = value.refs === undefined ? withRepository : { ...withRepository, refs: value.refs }
  const withBranch = value.branch === undefined ? withRefs : { ...withRefs, branch: value.branch }
  const withConflicted =
    value.conflicted === undefined ? withBranch : { ...withBranch, conflicted: value.conflicted }
  if (value.detail === undefined || value.detail === '') return withConflicted
  return { ...withConflicted, detail: value.detail }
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
async function listRefs(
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
async function listRemotes(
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
function logFields(result: GitRunResult, width: number): string[] {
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
function parseLog(fields: readonly string[]): GitLogCommit[] {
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
function parseNameStatus(stdout: string): GitCommitFileEntry[] {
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
function parseNumstat(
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
function attachRefs(commits: readonly GitLogCommit[], refs: readonly GitRef[]): void {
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
function clampLimit(value: unknown): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : GIT_SCM_LOG_LIMITS.defaultCount
  return Math.max(1, Math.min(parsed, GIT_SCM_LOG_LIMITS.maxCount))
}

/** Clamp the caller's skip into a safe paging offset. */
function clampSkip(value: unknown): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.max(0, parsed)
}

/** Trim free-text filters; `undefined` when the caller sent nothing usable. */
function normalizeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Case-insensitive substring match over the fields a search box targets. */
function matchesAny(commit: GitLogCommit, needle: string): boolean {
  const hay = `${commit.author}\u0000${commit.authorEmail}\u0000${commit.subject}`.toLowerCase()
  return hay.includes(needle.toLowerCase())
}

/** Case-insensitive substring match over author and email. */
function matchesAuthor(commit: GitLogCommit, needle: string): boolean {
  const hay = `${commit.author}\u0000${commit.authorEmail}`.toLowerCase()
  return hay.includes(needle.toLowerCase())
}

/**
 * Register the Git routes on Connection's shared `/api` channel.
 *
 * Every registration is wrapped in `ctx.effect`, so the returned asynchronous
 * disposer is bound to this plugin's fiber and the routes are removed on
 * unload. That wrapper is not decoration: `register` hands back the disposer
 * that deletes the route from Connection's map, and nothing else would call it.
 * @param ctx - the plugin's own Host context.
 * @param config - deployment policy from the plugin row.
 */
export function registerGitScmRoutes(ctx: Context, config: Config = {}): void {
  const host = new GitScmHost(ctx, config)
  const services = hostServices(ctx)

  /**
   * Build one route handler from a Host operation.
   * @param operation - the operation, given the parsed body and a signal.
   * @returns the Fetch handler.
   */
  const handler = (
    operation: (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
  ): ((request: Request) => Promise<Response>) => {
    return async (request: Request): Promise<Response> => {
      try {
        const body = await readJsonBody(request)
        const value = await operation(body, request.signal)
        return envelopeResponse(gitScmSuccess(value))
      } catch (error) {
        return envelopeResponse(toFailure(error))
      }
    }
  }

  /** One route per operation, each POST with a JSON body. */
  const routes: ReadonlyArray<{ path: string; operation: (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown> }> = [
    {
      path: GIT_SCM_ROUTES.discover,
      operation: (body, signal) =>
        host.discover(body as unknown as GitSessionRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.refresh,
      operation: (body, signal) =>
        host.refresh(requireString(body, 'sessionId'), assertRepoId(body['repoId']), signal),
    },
    {
      path: GIT_SCM_ROUTES.diff,
      operation: (body, signal) => host.diff(body as unknown as GitDiffRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.commitFiles,
      operation: (body, signal) => host.commitFiles(body as unknown as GitCommitFilesRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.commitDiff,
      operation: (body, signal) => host.commitDiff(body as unknown as GitCommitDiffRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.showFile,
      operation: (body, signal) => host.showFile(body as unknown as GitShowFileRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stage,
      operation: (body, signal) => host.stage(body as unknown as GitPathsRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.unstage,
      operation: (body, signal) => host.unstage(body as unknown as GitPathsRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.discard,
      operation: (body, signal) => host.discard(body as unknown as GitPathsRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.generateCommitMessage,
      operation: async (body, signal) => {
        const sessionId = requireString(body, 'sessionId')
        const repoId = assertRepoId(body['repoId'])
        const language = body['language']
        if (language !== 'zh' && language !== 'en') throw new GitScmError('git-scm/invalid-request', 'language must be zh or en')
        return generateCommitMessage(services, { sessionId, repoId, language }, {
          root: async (abort) => (await host.repository(sessionId, repoId, abort)).repository.root,
          snapshot: (abort) => host.refresh(sessionId, repoId, abort),
          diff: (path, area, abort) => host.diff({ sessionId, repoId, path, area }, abort),
          diffBatch: (changes, abort) => host.diffBatch(sessionId, repoId, changes, abort),
        }, signal)
      },
    },
    {
      path: GIT_SCM_ROUTES.commit,
      operation: (body, signal) => host.commit(body as unknown as GitCommitRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.commitWithIdentity,
      operation: (body, signal) => host.commitWithIdentity(body as unknown as GitCommitWithIdentityRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.identity,
      operation: (body, signal) => host.identity(body as unknown as GitIdentityRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.log,
      operation: (body, signal) => host.log(body as unknown as GitLogRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.refs,
      operation: (body, signal) =>
        host.refs(body as unknown as { readonly sessionId: string; readonly repoId: string }, signal),
    },
    {
      path: GIT_SCM_ROUTES.output,
      operation: (body, signal) =>
        host.output(body as unknown as { readonly sessionId: string; readonly repoId: string }, signal),
    },
    // Stage 3 — network sync, branch tree, stash, and clone.
    {
      path: GIT_SCM_ROUTES.fetch,
      operation: (body, signal) => host.fetch(body as unknown as GitFetchRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.pull,
      operation: (body, signal) => host.pull(body as unknown as GitPullRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.push,
      operation: (body, signal) => host.push(body as unknown as GitPushRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.sync,
      operation: (body, signal) => host.sync_(body as unknown as GitSyncRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.remoteConfig,
      operation: (body, signal) => host.remoteConfig(body as unknown as GitRemoteConfigRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.checkout,
      operation: (body, signal) => host.checkout(body as unknown as GitCheckoutRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.branchCreate,
      operation: (body, signal) => host.branchCreate(body as unknown as GitBranchCreateRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.branchRename,
      operation: (body, signal) => host.branchRename(body as unknown as GitBranchRenameRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.branchDelete,
      operation: (body, signal) => host.branchDelete(body as unknown as GitBranchDeleteRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stash,
      operation: (body, signal) => host.stash(body as unknown as GitStashRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stashPop,
      operation: (body, signal) => host.stashPop(body as unknown as GitStashPopRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.clone,
      operation: (body, signal) => host.clone(body as unknown as GitCloneRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.init,
      operation: (body, signal) => host.init(body as unknown as GitInitRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.initWithIdentity,
      operation: (body, signal) => host.initWithIdentity(body as unknown as GitInitWithIdentityRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stashList,
      operation: (body, signal) => host.stashList(body as unknown as GitStashListRequest, signal),
    },
    // Stage 5 — rollback.
    {
      path: GIT_SCM_ROUTES.revert,
      operation: (body, signal) => host.revert(body as unknown as GitRevertRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.reset,
      operation: (body, signal) => host.reset(body as unknown as GitResetRequest, signal),
    },
  ]

  const connection = services.connection()
  const register = connection?.fetch.register
  if (typeof register !== 'function') {
    throw new Error(
      'git-scm: ctx.connection.fetch.register is unavailable; the plugin cannot serve its routes',
    )
  }

  for (const route of routes) {
    const fetch = handler(route.operation)
    ctx.effect(
      () =>
        register({
          path: route.path,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch,
        }),
      `git-scm: ${route.path} route`,
    )
  }
}
