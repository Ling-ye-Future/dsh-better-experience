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
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { GIT_SCM_MAX_DIFF_BYTES, type GitBranchCreateRequest, type GitBranchDeleteRequest, type GitBranchRenameRequest, type GitBranchValue, type GitCheckoutRequest, type GitCheckoutValue, type GitCloneRequest, type GitCloneValue, type GitCommitDiffRequest, type GitCommitDiffValue, type GitCommitFilesRequest, type GitCommitFilesValue, type GitCommitIdentity, type GitCommitRequest, type GitCommitWithIdentityRequest, type GitDiffRequest, type GitDiffValue, type GitDiscoverValue, type GitFetchRequest, type GitIdentityDefaultValue, type GitIdentityLibrary, type GitIdentityRequest, type GitIdentitySelection, type GitIdentityValue, type GitInitRequest, type GitInitValue, type GitInitWithIdentityRequest, type GitInitWithIdentityValue, type GitLogRequest, type GitLogValue, type GitMutationValue, type GitOutputRequest, type GitOutputValue, type GitPathsRequest, type GitPullRequest, type GitPushRequest, type GitRefsRequest, type GitRefsValue, type GitRemoteConfigRequest, type GitRepositorySnapshot, type GitResetRequest, type GitResetValue, type GitRevertRequest, type GitRevertValue, type GitSavedIdentity, type GitSessionRequest, type GitShowFileRequest, type GitShowFileValue, type GitStashEntry, type GitStashListRequest, type GitStashListValue, type GitStashPopRequest, type GitStashRequest, type GitStashValue, type GitSyncRequest } from '../shared/index.js'
import { discoverRepositories, type DiscoveredRepository, type DiscoveryResult } from './discover.js'
import { GitScmError } from './errors.js'
import { GitExecutable, cancelledError, setGitOutputRing } from './git.js'
import { GitOutputRing } from './output.js'
import { assertRepoId, assertRepoPaths } from './paths.js'
import { hostServices, type HostServiceView } from './services.js'
import { type CommitGenerationChange } from './commit-message.js'
import { type DraftMutation, cleanMutation } from './service-mutation-value.js'
import type { GitScmOperationContext } from './service-context.js'
import { runWorkspace, runRepository, runRefresh, runDiscover } from './service-status.js'
import { runDiff, runDiffBatch, runCommitFiles, runCommitDiff, runShowFile, runFirstParent, runIsUntracked } from './service-diff.js'
import { runStage, runUnstage, runDiscard, runCommit, runCommitWithIdentity, runCommitIndex, runIdentity, runIdentityLibrary, runIdentityEditor, runDefaultIdentity, runWriteDefaultIdentity } from './service-commit.js'
import { runLog, runRefs, runOutput } from './service-history.js'
import { runSync, runNetworkOptions, runFetch, runPull, runPush, runSync_, runRemoteConfig, runCheckout, runBranchCreate, runBranchRename, runBranchDelete, runStash, runStashPop } from './service-branch.js'
import { runClone, runInit, runInitWithIdentity, runInitialize, runStashList, runRevert, runReset } from './service-worktree.js'
import { runResolveCommitHash, runStashEntries, runRefsValue, runAssertRemoteExists, runUpstreamTarget, runConfiguredRemote, runAssertUpstream } from './service-references.js'
import { requireString } from './service-request.js'
import { installGitScmRoutes } from './service-routes.js'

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
  /** Scan staged additions for possible credentials or local paths before committing (default true). */
  readonly privacyCheckBeforeCommit?: boolean | { get(): boolean }
  /** The Loader delivers a volatile reference; direct registrations can pass a static list. */
  readonly commitIdentities?: readonly GitSavedIdentity[] | { get(): readonly GitSavedIdentity[] }
}

/** Default diff ceiling: the contract's own maximum. */
export const DEFAULT_MAX_DIFF_BYTES = GIT_SCM_MAX_DIFF_BYTES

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
    return runWorkspace.call(this.operationContext(), sessionId, signal)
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
    return runRepository.call(this.operationContext(), sessionId, repoId, signal)
  }

  /**
   * Read one repository's working-tree snapshot.
   * @param sessionId - the Session owning the workspace.
   * @param repoId - the repository identity.
   * @param signal - the request's cancellation.
   * @returns the refreshed snapshot.
   */
  async refresh(sessionId: string, repoId: string, signal?: AbortSignal): Promise<GitRepositorySnapshot> {
    return runRefresh.call(this.operationContext(), sessionId, repoId, signal)
  }

  /**
   * Discover every repository in one Session's workspace.
   * @param request - the Session request.
   * @param signal - the request's cancellation.
   * @returns the discovery result, including a snapshot of each repository.
   */
  async discover(request: GitSessionRequest, signal?: AbortSignal): Promise<GitDiscoverValue> {
    return runDiscover.call(this.operationContext(), request, signal)
  }

  /**
   * Read one path's unified diff.
   * @param request - the diff request.
   * @param signal - the request's cancellation.
   * @returns the diff text, clipped to the configured ceiling.
   */
  async diff(request: GitDiffRequest, signal?: AbortSignal): Promise<GitDiffValue> {
    return runDiff.call(this.operationContext(), request, signal)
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
    return runDiffBatch.call(this.operationContext(), sessionId, repoId, changes, signal)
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
    return runCommitFiles.call(this.operationContext(), request, signal)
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
    return runCommitDiff.call(this.operationContext(), request, signal)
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
    return runShowFile.call(this.operationContext(), request, signal)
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
    return runFirstParent.call(this.operationContext(), repository, hash, signal)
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
    return runIsUntracked.call(this.operationContext(), repository, path, signal)
  }

  /**
   * Stage the given paths.
   * @param request - the paths request.
   * @param signal - the request's cancellation.
   * @returns what the mutation produced, with the refreshed snapshot.
   */
  async stage(request: GitPathsRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return runStage.call(this.operationContext(), request, signal)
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
    return runUnstage.call(this.operationContext(), request, signal)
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
    return runDiscard.call(this.operationContext(), request, signal)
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
    return runCommit.call(this.operationContext(), request, signal)
  }

  async commitWithIdentity(request: GitCommitWithIdentityRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return runCommitWithIdentity.call(this.operationContext(), request, signal)
  }

  private async commitIndex(
    request: GitCommitRequest,
    signal: AbortSignal | undefined,
    selection?: GitIdentitySelection,
  ): Promise<GitMutationValue> {
    return runCommitIndex.call(this.operationContext(), request, signal, selection)
  }

  /** Read or edit the profile-wide library, or retry a repository-local default write. */
  async identity(request: GitIdentityRequest, signal?: AbortSignal): Promise<GitIdentityValue | GitIdentityLibrary | GitIdentityDefaultValue> {
    return runIdentity.call(this.operationContext(), request, signal)
  }

  private identityLibrary(): GitIdentityLibrary {
    return runIdentityLibrary.call(this.operationContext())
  }

  private identityEditor() {
    return runIdentityEditor.call(this.operationContext())
  }

  private async defaultIdentity(cwd: string, signal?: AbortSignal): Promise<GitCommitIdentity | null> {
    return runDefaultIdentity.call(this.operationContext(), cwd, signal)
  }

  private async writeDefaultIdentity(cwd: string, identity: GitCommitIdentity): Promise<boolean> {
    return runWriteDefaultIdentity.call(this.operationContext(), cwd, identity)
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
    return runLog.call(this.operationContext(), request, signal)
  }

  /**
   * Read every branch, tag, and remote of one repository.
   * @param request - the refs request.
   * @param signal - the request's cancellation.
   * @returns the refs, grouped.
   * @throws {GitScmError} classified per the contract.
   */
  async refs(request: GitRefsRequest, signal?: AbortSignal): Promise<GitRefsValue> {
    return runRefs.call(this.operationContext(), request, signal)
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
    return runOutput.call(this.operationContext(), request, signal)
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
    return runSync.call(this.operationContext(), sessionId, repoId, signal, operation)
  }

  /** Build the run options one network command runs with. */
  private networkOptions(repository: DiscoveredRepository, signal?: AbortSignal) {
    return runNetworkOptions.call(this.operationContext(), repository, signal)
  }

  /**
   * Fetch from one remote, or all of them.
   * @param request - the fetch request.
   * @param signal - the request's cancellation.
   * @returns what the fetch produced, with the refreshed snapshot.
   */
  async fetch(request: GitFetchRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return runFetch.call(this.operationContext(), request, signal)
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
    return runPull.call(this.operationContext(), request, signal)
  }

  /**
   * Push the current branch (or a named one) to its upstream.
   * @param request - the push request.
   * @param signal - the request's cancellation.
   * @returns what the push produced, with the refreshed snapshot.
   */
  async push(request: GitPushRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return runPush.call(this.operationContext(), request, signal)
  }

  /**
   * Pull then push in one turn.
   * @param request - the sync request.
   * @param signal - the request's cancellation.
   * @returns the combined result, with the snapshot after both commands.
   */
  async sync_(request: GitSyncRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return runSync_.call(this.operationContext(), request, signal)
  }

  /** Change exactly one repository remote setting, without opening a transport. */
  async remoteConfig(request: GitRemoteConfigRequest, signal?: AbortSignal): Promise<GitMutationValue> {
    return runRemoteConfig.call(this.operationContext(), request, signal)
  }

  /**
   * Check out a branch, optionally creating it.
   * @param request - the checkout request.
   * @param signal - the request's cancellation.
   * @returns what the checkout produced, with the refreshed snapshot and HEAD.
   */
  async checkout(request: GitCheckoutRequest, signal?: AbortSignal): Promise<GitCheckoutValue> {
    return runCheckout.call(this.operationContext(), request, signal)
  }

  /**
   * Create a branch, optionally switching to it.
   * @param request - the branch-create request.
   * @param signal - the request's cancellation.
   * @returns the mutation result with the post-change refs.
   */
  async branchCreate(request: GitBranchCreateRequest, signal?: AbortSignal): Promise<GitBranchValue> {
    return runBranchCreate.call(this.operationContext(), request, signal)
  }

  /**
   * Rename a branch.
   * @param request - the branch-rename request.
   * @param signal - the request's cancellation.
   * @returns the mutation result with the post-change refs.
   */
  async branchRename(request: GitBranchRenameRequest, signal?: AbortSignal): Promise<GitBranchValue> {
    return runBranchRename.call(this.operationContext(), request, signal)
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
    return runBranchDelete.call(this.operationContext(), request, signal)
  }

  /**
   * Stash the working tree and index.
   * @param request - the stash request.
   * @param signal - the request's cancellation.
   * @returns the mutation result.
   */
  async stash(request: GitStashRequest, signal?: AbortSignal): Promise<GitStashValue> {
    return runStash.call(this.operationContext(), request, signal)
  }

  /**
   * Pop one stash entry back onto the working tree.
   * @param request - the stash-pop request.
   * @param signal - the request's cancellation.
   * @returns the mutation result.
   */
  async stashPop(request: GitStashPopRequest, signal?: AbortSignal): Promise<GitStashValue> {
    return runStashPop.call(this.operationContext(), request, signal)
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
    return runClone.call(this.operationContext(), request, signal)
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
    return runInit.call(this.operationContext(), request, signal)
  }

  async initWithIdentity(request: GitInitWithIdentityRequest, signal?: AbortSignal): Promise<GitInitWithIdentityValue> {
    return runInitWithIdentity.call(this.operationContext(), request, signal)
  }

  private async initialize(
    request: GitInitRequest,
    signal: AbortSignal | undefined,
    identity?: GitCommitIdentity,
  ): Promise<GitInitWithIdentityValue> {
    return runInitialize.call(this.operationContext(), request, signal, identity)
  }

  /**
   * List the repository's stash entries.
   * @param request - the stash-list request.
   * @param signal - the request's cancellation.
   * @returns the entries, newest first, with plain indexes.
   */
  async stashList(request: GitStashListRequest, signal?: AbortSignal): Promise<GitStashListValue> {
    return runStashList.call(this.operationContext(), request, signal)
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
    return runRevert.call(this.operationContext(), request, signal)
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
    return runReset.call(this.operationContext(), request, signal)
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
    return runResolveCommitHash.call(this.operationContext(), repository, input, signal)
  }

  /** Read the stash list of one already-resolved repository. */
  private async stashEntries(repository: DiscoveredRepository, signal?: AbortSignal): Promise<readonly GitStashEntry[]> {
    return runStashEntries.call(this.operationContext(), repository, signal)
  }

  /** Build the refs value for an already-resolved repository. */
  private async refsValue(repository: DiscoveredRepository, signal?: AbortSignal): Promise<GitRefsValue> {
    return runRefsValue.call(this.operationContext(), repository, signal)
  }

  /** Refuse when a named remote is not configured on the repository. */
  private async assertRemoteExists(
    repository: DiscoveredRepository,
    remote: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return runAssertRemoteExists.call(this.operationContext(), repository, remote, signal)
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
    return runUpstreamTarget.call(this.operationContext(), repository, branch, remote, known, signal)
  }

  /** Read the remote the current branch already tracks, if it tracks one. */
  private async configuredRemote(repository: DiscoveredRepository, signal?: AbortSignal): Promise<string | undefined> {
    return runConfiguredRemote.call(this.operationContext(), repository, signal)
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
    return runAssertUpstream.call(this.operationContext(), repository, signal, action)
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

  private operationContext(): GitScmOperationContext {
    return {
      assertRemoteExists: this.assertRemoteExists.bind(this),
      assertUpstream: this.assertUpstream.bind(this),
      chains: this.chains,
      commitIndex: this.commitIndex.bind(this),
      config: this.config,
      configuredRemote: this.configuredRemote.bind(this),
      deadlineMs: this.deadlineMs,
      defaultIdentity: this.defaultIdentity.bind(this),
      diff: this.diff.bind(this),
      executable: this.executable,
      firstParent: this.firstParent.bind(this),
      identityEditor: this.identityEditor.bind(this),
      identityLibrary: this.identityLibrary.bind(this),
      initialize: this.initialize.bind(this),
      invalidateDiscovery: this.invalidateDiscovery.bind(this),
      isUntracked: this.isUntracked.bind(this),
      maxDiffBytes: this.maxDiffBytes,
      mutate: this.mutate.bind(this),
      networkOptions: this.networkOptions.bind(this),
      outputRing: this.outputRing,
      readPathsRequest: this.readPathsRequest.bind(this),
      refsValue: this.refsValue.bind(this),
      repository: this.repository.bind(this),
      resolveCommitHash: this.resolveCommitHash.bind(this),
      runDiscovery: this.runDiscovery.bind(this),
      services: this.services,
      stashEntries: this.stashEntries.bind(this),
      sync: this.sync.bind(this),
      upstreamTarget: this.upstreamTarget.bind(this),
      workspace: this.workspace.bind(this),
      writeDefaultIdentity: this.writeDefaultIdentity.bind(this),
      writeWorktree: this.writeWorktree.bind(this),
    }
  }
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
  installGitScmRoutes(ctx, host, services)
}
