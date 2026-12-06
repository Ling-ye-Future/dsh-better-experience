/**
 * Wire contract shared by the Host service and the browser client.
 *
 * This module is the only place the two halves agree on shapes. It carries no
 * runtime dependency — no Node built-ins, no DOM, no DSH import — so the same
 * file compiles into the Host half and the browser bundle. Every value here is
 * JSON-representable because it crosses the Host's HTTP route carrier.
 *
 * ## Why the transport is HTTP routes, not a Typert Remote namespace
 *
 * The browser side of a Typert namespace (`ctx.remote.<ns>`) is created only by
 * `ctx.remote.$mount(contribution)` with hand-written `strict` codecs, and the
 * official Typert generator is not part of the installed DSH runtime. The
 * documented, generator-free path is an exact Fetch route on Connection's
 * `/api` channel (`ctx.connection.fetch.register`), which DSH itself uses for
 * payloads of exactly this shape (`/api/changes.diff`). Those routes sit under
 * Connection's `/api` prefix route, so the Host/Origin fence and browser
 * authentication have already run before the handler is reached.
 *
 * ## Why every request is Session-scoped
 *
 * The browser never names a repository path or a working directory. It names a
 * Session, and the Host resolves that Session's working directory itself. This
 * is what keeps the plugin inside the boundary the user approved: a request can
 * only ever touch a repository the Host discovered under a real Session
 * workspace, and a compromised or buggy client cannot point the plugin at an
 * arbitrary directory on disk.
 * @module @local/dsh-git-scm/shared
 */

/** The HTTP path prefix every route in this plugin lives under. */
export const GIT_SCM_API_PREFIX = '/api'

export interface GitGenerateCommitMessageRequest {
  readonly sessionId: string
  readonly repoId: string
  readonly language: 'zh' | 'en'
}
export interface GitGenerateCommitMessageValue {
  readonly title: string
  readonly body: string
  readonly truncated: boolean
}

/**
 * One route per operation, all POST with a JSON body.
 *
 * POST for reads as well as writes: the request always carries a structured
 * Session-scoped payload, and a uniform method keeps one body-validation path
 * on the Host instead of two (query string plus JSON).
 */
export const GIT_SCM_ROUTES = {
  discover: '/api/git.discover',
  refresh: '/api/git.refresh',
  diff: '/api/git.diff',
  commitFiles: '/api/git.commit-files',
  commitDiff: '/api/git.commit-diff',
  // Stage 7 — reading one path's content at one revision. Like `commitDiff` this
  // names a commit the history read showed the client and a path the Host
  // itself listed; a revision the repository does not have this path at is a
  // legitimate answer (`missing`), not a failure.
  showFile: '/api/git.show-file',
  stage: '/api/git.stage',
  unstage: '/api/git.unstage',
  discard: '/api/git.discard',
  commit: '/api/git.commit',
  commitWithIdentity: '/api/git.commit-with-identity',
  identity: '/api/git.identity',
  generateCommitMessage: '/api/git.generate-commit-message',
  // Stage 2 — browsing and diagnostics. Every route here is read-only: the
  // remote operations (fetch, pull, push) and the mutating tree operations
  // (checkout, branch, stash, clone) are later stages.
  log: '/api/git.log',
  refs: '/api/git.refs',
  output: '/api/git.output',
  // Stage 3 — network sync and mutating tree operations. Every route here
  // changes something: the network routes move commits, checkout moves HEAD,
  // the branch routes rewrite the branch list, and clone creates a repository.
  // The client confirms the destructive ones before calling; the Host still
  // re-validates every name against lists it built itself.
  fetch: '/api/git.fetch',
  pull: '/api/git.pull',
  push: '/api/git.push',
  sync: '/api/git.sync',
  remoteConfig: '/api/git.remote-config',
  checkout: '/api/git.checkout',
  branchCreate: '/api/git.branch-create',
  branchRename: '/api/git.branch-rename',
  branchDelete: '/api/git.branch-delete',
  stash: '/api/git.stash',
  stashPop: '/api/git.stash-pop',
  stashList: '/api/git.stash-list',
  clone: '/api/git.clone',
  // Stage 6 — repository creation in place. Like `clone`, this route does not
  // resolve an existing repository: it runs against the Session workspace
  // itself, because the whole point is the workspace that has no repository
  // yet. Unlike `clone`, it creates one where the workspace already is
  // instead of in a new subdirectory.
  init: '/api/git.init',
  initWithIdentity: '/api/git.init-with-identity',
  // Stage 5 — rollback. Both routes rewrite history or add to it: revert
  // appends the inverse commit, reset moves HEAD. Neither accepts a revision
  // expression — the client names a commit the history read showed it, and the
  // Host resolves that to a canonical hash of its own before git sees it.
  revert: '/api/git.revert',
  reset: '/api/git.reset',
} as const

/** Every route this plugin owns. */
export type GitScmRoute = (typeof GIT_SCM_ROUTES)[keyof typeof GIT_SCM_ROUTES]

/** The browser half's identity in the sidebar tab system. */
export const GIT_SCM_TAB_ID = '@local/dsh-better-git'

/** The page kind this plugin owns in the sidebar tab system. */
export const GIT_SCM_TAB_KIND = 'git'

/** Locale namespace owning this plugin's copy. */
export const GIT_SCM_LOCALE_NS = 'gitScm'

/**
 * Why a call could not be served.
 *
 * Stable and finite on purpose: the client switches on the code to choose
 * localized copy, and an unrecognized code falls back to the carried message
 * rather than rendering nothing.
 */
export type GitScmErrorCode =
  /** `git` could not be resolved in the Session's execution environment. */
  | 'git-scm/git-unavailable'
  /** The Session is unknown, or has no working directory to scan. */
  | 'git-scm/session-unavailable'
  /** No repository was discovered for this Session. */
  | 'git-scm/no-repository'
  /** The named repository is not one this Session currently owns. */
  | 'git-scm/repository-unavailable'
  /** A request field was missing, malformed, or outside the allowed set. */
  | 'git-scm/invalid-request'
  /** A path escaped its repository root. */
  | 'git-scm/path-outside-repository'
  /** The index had nothing staged, so there was nothing to commit. */
  | 'git-scm/nothing-staged'
  /** The commit message was empty after trimming. */
  | 'git-scm/empty-message'
  | 'git-scm/identity-invalid'
  | 'git-scm/identity-conflict'
  | 'git-scm/identity-unavailable'
  | 'git-scm/identity-save-failed'
  | 'git-scm/identity-duplicate'
  | 'git-scm/identity-limit'
  | 'git-scm/ai-unavailable'
  | 'git-scm/ai-failed'
  | 'git-scm/no-changes'
  /** A git command exited non-zero. */
  | 'git-scm/git-failed'
  /** A git command exceeded its deadline or the caller cancelled. */
  | 'git-scm/timeout'
  /** A response body exceeded its configured ceiling and was clipped or refused. */
  | 'git-scm/output-too-large'
  /**
   * A network sync could not run to a clean conclusion: no remote configured,
   * credentials missing, or a non-fast-forward that needs a human decision.
   * Distinct from `git-failed` so the panel can offer the right follow-up
   * instead of a generic error.
   */
  | 'git-scm/sync-conflict'
  /**
   * A pull or sync was refused because the current branch tracks nothing.
   *
   * Kept apart from {@link 'git-scm/sync-conflict'} because the two need
   * different advice and because this one is decided *before* any network
   * command runs: nothing was attempted, and nothing was changed. The panel's
   * follow-up is "push with set upstream", which the ambiguous code could not
   * single out.
   */
  | 'git-scm/no-upstream'
  /**
   * A checkout was refused because it would overwrite local modifications.
   * The user must stash or commit first; nothing was changed.
   */
  | 'git-scm/checkout-conflict'
  /**
   * A branch operation named something that does not exist, or the last branch
   * of the repository was asked to delete itself.
   */
  | 'git-scm/branch-not-found'
  | 'git-scm/remote-already-exists'
  | 'git-scm/remote-not-found'
  | 'git-scm/remote-url-invalid'
  | 'git-scm/remote-config-conflict'
  | 'git-scm/remote-config-failed'
  /**
   * Clone was refused before git ran: the target directory is outside the
   * Session workspace, already exists, or the URL was not acceptable.
   */
  | 'git-scm/clone-refused'
  /**
   * Init was refused because the workspace root already lies inside a git
   * repository — either the workspace *is* a repository root, or it is a
   * subdirectory of an ancestor repository. Deliberately distinct from
   * `clone-refused`: that code's localized copy speaks about a clone target,
   * which is not what went wrong here.
   */
  | 'git-scm/init-refused'
  /**
   * A revert landed but could not be completed: git left conflict markers in
   * the working tree. Distinct from `git-failed` because the revert DID happen
   * and the repository is now waiting on a human, not because nothing did.
   */
  | 'git-scm/revert-conflict'
  /**
   * A reset was refused because the target commit is not reachable from the
   * current branch, so moving HEAD there would silently discard unrelated work.
   */
  | 'git-scm/commit-unreachable'
  /** The named commit is not one this repository has. */
  | 'git-scm/commit-not-found'
  /** Staged diff triggered the pre-commit privacy or local-path guard. */
  | 'git-scm/privacy-findings'
  /** Anything the Host could not classify. */
  | 'git-scm/internal'

/** Failure branch carried by every route's response body. */
export interface GitScmFailure {
  readonly ok: false
  readonly code: GitScmErrorCode
  /** Human-readable, non-localized detail. */
  readonly message: string
  /** Optional verbatim git stderr, for a diagnostic disclosure. */
  readonly detail?: string
}

/** Success branch carried by every route's response body. */
export interface GitScmSuccess<Value> {
  readonly ok: true
  readonly value: Value
}

/** Response envelope for every route in this plugin. */
export type GitScmResult<Value> = GitScmSuccess<Value> | GitScmFailure

/** Build a failure envelope. */
export function gitScmFailure(code: GitScmErrorCode, message: string, detail?: string): GitScmFailure {
  return detail === undefined ? { ok: false, code, message } : { ok: false, code, message, detail }
}

/** Build a success envelope. */
export function gitScmSuccess<Value>(value: Value): GitScmSuccess<Value> {
  return { ok: true, value }
}

/** How one path changed, following git's own porcelain vocabulary. */
export type GitFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted'
  | 'unknown'

/**
 * Which side of the index a change sits on.
 *
 * One path can appear twice — once staged and once modified — which is why a
 * change is identified by `(path, area)` rather than by path alone.
 */
export type GitChangeArea = 'staged' | 'worktree'

/** One changed path, in one area. */
export interface GitChangeEntry {
  /** Repository-relative path with forward slashes. */
  readonly path: string
  /** The side of the index this entry describes. */
  readonly area: GitChangeArea
  /** How the path changed. */
  readonly status: GitFileStatus
  /** Previous path, present only for a rename or copy. */
  readonly from?: string
  /**
   * True when the path is known to be binary, so the UI can skip a diff fetch.
   * Absent means "not known to be binary", not "known to be text".
   */
  readonly binary?: boolean
}

/** Counts a client can show without walking the change list. */
export interface GitStatusCounts {
  readonly staged: number
  readonly worktree: number
  readonly untracked: number
  readonly conflicted: number
}

/** One discovered repository, as the client sees it. */
export interface GitRepositorySnapshot {
  /**
   * Stable identity, unique within a Session: the repository root relative to
   * the Session workspace, forward-slashed. The client passes this back and the
   * Host re-resolves it against the Session's own discovery — the client never
   * sends a filesystem path.
   */
  readonly repoId: string
  /** Display name, normally the repository root's basename. */
  readonly name: string
  /**
   * Current branch name, absent only on a detached HEAD.
   *
   * An unborn branch — a repository with no commits yet — still has a branch
   * name and still reports it, so it is carried here and distinguished by
   * {@link unborn}. Showing the name is what a user expects after `git init`:
   * the branch exists, it simply has nothing on it.
   */
  readonly branch?: string
  /** True when HEAD is detached. */
  readonly detached?: boolean
  /** True when the branch has no commits yet. */
  readonly unborn?: boolean
  /** Every changed path, staged entries first, each area sorted by path. */
  readonly changes: readonly GitChangeEntry[]
  readonly counts: GitStatusCounts
  /** True when this repository has staged changes ready to commit. */
  readonly hasStagedChanges: boolean
}

/** What one discovery pass found for a Session. */
export interface GitDiscoverValue {
  /** Discovered repositories, ordered by `repoId`. Empty when there are none. */
  readonly repositories: readonly GitRepositorySnapshot[]
  /**
   * True when the downward scan hit its own limits and stopped early, so the
   * list may be incomplete. The UI states this rather than implying completeness.
   */
  readonly scanTruncated: boolean
  /** The Session workspace directory the scan ran from, for display. */
  readonly workspaceRoot: string
}

/** One file's unified diff. */
export interface GitDiffValue {
  readonly path: string
  readonly area: GitChangeArea
  /** Unified-diff text, already decoded. */
  readonly text: string
  /** True when the body was larger than the configured ceiling and was clipped. */
  readonly truncated: boolean
  /** True when the content is binary and `text` carries a placeholder. */
  readonly binary: boolean
}

/**
 * Request for the commit-files route: which paths one commit touched.
 *
 * Read-only, and named after a commit rather than after the working tree: this
 * answers a question about history, so it is unaffected by whatever is staged
 * or edited right now.
 */
export interface GitCommitFilesRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * The commit to describe, as a hex object id — never a revision expression.
   * The Host resolves it to a canonical hash of its own before git sees it, so
   * `HEAD~1` or `--all` is refused rather than interpreted.
   */
  readonly commit: string
}

/** One path a single commit touched, as the commit-files route reports it. */
export interface GitCommitFileEntry {
  /** Repository-relative path with forward slashes. */
  readonly path: string
  /** How the path changed, in git's own porcelain vocabulary. */
  readonly status: GitFileStatus
  /**
   * The path the file had before the change, present only for a rename or a
   * copy — the same meaning `from` carries in {@link GitChangeEntry}, so the
   * two lists can be rendered by one component.
   */
  readonly from?: string
  /**
   * Lines this file gained, absent when git cannot count them.
   *
   * Present exactly when {@link deletions} is: git reports a binary body's
   * counts as `-`, and a missing field says "not countable" where a `0` would
   * claim the file did not change. A pure rename is `0`/`0` — a real count, and
   * the honest answer for a file that moved without changing.
   */
  readonly additions?: number
  /** Lines this file lost; same presence rule as {@link additions}. */
  readonly deletions?: number
}

/** What the commit-files route returns. */
export interface GitCommitFilesValue {
  /** Every path the commit touched, sorted by path. Empty for an empty commit. */
  readonly files: readonly GitCommitFileEntry[]
}

/** Request for the commit-diff route: one path's diff in one commit. */
export interface GitCommitDiffRequest {
  readonly sessionId: string
  readonly repoId: string
  /** The same object id {@link GitCommitFilesRequest} accepts. */
  readonly commit: string
  /** Repository-relative path the commit touched. */
  readonly path: string
}

/** What the commit-diff route returns. */
export interface GitCommitDiffValue {
  /**
   * The canonical full hash the request resolved to, echoed back so a
   * client that sent an abbreviated id knows which commit it is looking at.
   */
  readonly commit: string
  /**
   * The commit's first parent as a canonical hash, absent for a root commit.
   *
   * The comparison this diff makes is against that parent, so it is the
   * revision a client must read the OLD side of any hunk from: the new side
   * comes from {@link commit}. Reading the old side from `commit` itself would
   * be wrong for every line the commit did not touch, because a line an
   * earlier commit edited reads differently in the two revisions.
   */
  readonly parent?: string
  readonly path: string
  /** Unified-diff text, already decoded. */
  readonly text: string
  /** True when the body was larger than the configured ceiling and was clipped. */
  readonly truncated: boolean
  /**
   * True when the change is binary and `text` therefore carries git's own
   * marker line rather than a hunk.
   */
  readonly binary: boolean
}

/** Request for the show-file route: one path's content at one revision. */
export interface GitShowFileRequest {
  readonly sessionId: string
  readonly repoId: string
  /** The revision to read at: a hex object id, never a revision expression. */
  readonly rev: string
  /** Repository-relative path to read. */
  readonly path: string
}

/** What the show-file route returns. */
export interface GitShowFileValue {
  /** The canonical full hash {@link GitShowFileRequest.rev} resolved to. */
  readonly rev: string
  readonly path: string
  /** The file's text, clipped to the configured ceiling. Empty when `missing`. */
  readonly text: string
  /** True when the body was clipped. */
  readonly truncated: boolean
  /** True when the content is binary. */
  readonly binary: boolean
  /** True when that revision has no such path — a legitimate answer, not a failure. */
  readonly missing: boolean
}

/** What a mutation produced. */
export interface GitMutationValue {
  /** True when git reported a change; false when the operation was a no-op. */
  readonly applied: boolean
  /** Human-readable detail, e.g. git's own summary line. */
  readonly detail?: string
  /**
   * The refreshed snapshot for the repository, so the client never has to
   * issue a second round trip after a mutation. Absent when the mutation
   * removed the repository (it cannot today, but the client must not assume).
   */
  readonly repository?: GitRepositorySnapshot
}

/** Request naming one Session. */
export interface GitSessionRequest {
  readonly sessionId: string
}

/** Request naming one Session and one repository. */
export interface GitRepoRequest {
  readonly sessionId: string
  /** Identity returned by {@link GitDiscoverValue}. Never a filesystem path. */
  readonly repoId: string
}

/** Request naming a set of paths inside one repository. */
export interface GitPathsRequest {
  readonly sessionId: string
  readonly repoId: string
  /** Repository-relative paths. Must be non-empty. */
  readonly paths: readonly string[]
}

/** Request for the diff route. */
export interface GitDiffRequest {
  readonly sessionId: string
  readonly repoId: string
  /** Repository-relative path to diff. */
  readonly path: string
  readonly area: GitChangeArea
}

/** Identity stored in a Git commit, not an account for remote authentication. */
export interface GitCommitIdentity {
  readonly name: string
  readonly email: string
}

export interface GitSavedIdentity extends GitCommitIdentity {
  readonly id: string
}

export const GIT_IDENTITY_LIMIT = 20
export const GIT_IDENTITY_NAME_LIMIT = 128
export const GIT_IDENTITY_EMAIL_LIMIT = 254

export interface GitIdentityLibrary {
  readonly profiles: readonly GitSavedIdentity[]
  readonly revision: string
  readonly canManage: boolean
}

export interface GitIdentityValue extends GitIdentityLibrary {
  /** Git's resolved author, or null when Git cannot report one in this directory. */
  readonly defaultIdentity: GitCommitIdentity | null
}

export interface GitIdentityDefaultValue {
  /** Both repository-local Git keys were saved; the effective author can still differ. */
  readonly identitySaved: boolean
  readonly defaultIdentity: GitCommitIdentity | null
}

export type GitIdentityEdit =
  | { readonly action: 'add'; readonly identity: GitCommitIdentity }
  | { readonly action: 'update'; readonly id: string; readonly identity: GitCommitIdentity }
  | { readonly action: 'delete'; readonly id: string }

export type GitIdentityRequest = { readonly sessionId: string } & (
  | { readonly action: 'read'; readonly repoId?: string }
  | (GitIdentityEdit & { readonly revision: string })
  | { readonly action: 'set-default'; readonly repoId: string; readonly identity: GitCommitIdentity }
)

export interface GitIdentitySelection {
  readonly identityId: string
  readonly libraryRevision: string
}

/** Request for the commit route. */
export interface GitCommitRequest {
  readonly sessionId: string
  readonly repoId: string
  /** Commit message; must be non-empty after trimming. */
  readonly message: string
  /** Explicit second-step confirmation to proceed past a pre-commit privacy warning. */
  readonly allowPrivacyBypass?: boolean
}

/** Separate route: an old Host cannot silently ignore the selection. */
export interface GitCommitWithIdentityRequest extends GitCommitRequest, GitIdentitySelection {}

/**
 * Largest request body the Host will read, in bytes.
 *
 * The largest request this plugin sends is a path list, so this is generous by
 * two orders of magnitude; it exists so a malformed client cannot make the Host
 * buffer unbounded input.
 */
export const GIT_SCM_MAX_REQUEST_BYTES = 1024 * 1024

/**
 * Largest diff body the Host returns, in bytes, before clipping.
 *
 * A diff is the one response that can be arbitrarily large. Past this ceiling
 * the Host returns the prefix with `truncated: true` rather than failing the
 * request, so the UI can still show something useful.
 */
export const GIT_SCM_MAX_DIFF_BYTES = 512 * 1024

/**
 * Bounded downward scan limits for repository discovery.
 *
 * A Session workspace can be a monorepo root, a directory of checkouts, or a
 * home directory. These bounds keep discovery a bounded amount of work; when
 * one is hit the result says so rather than silently returning a partial list.
 */
export const GIT_SCM_SCAN_LIMITS = {
  /** Maximum directory depth below the workspace root. */
  maxDepth: 4,
  /** Maximum directories visited in one discovery pass. */
  maxDirectories: 2000,
  /** Maximum repositories returned. */
  maxRepositories: 32,
} as const

/**
 * Directory names never descended into during discovery.
 *
 * VCS internals, dependency trees, and build output. This is a pruning
 * heuristic, not a correctness rule: a repository nested inside one of these is
 * not reported, which is the intended trade for a bounded scan.
 */
export const GIT_SCM_SKIPPED_DIRECTORIES: readonly string[] = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
]

// ── Stage 2: history, refs, and diagnostics ──────────────────────────────────

/**
 * How history is ordered.
 *
 * `topological` is what a graph needs: a commit always appears before any
 * commit that names it as a parent, so lanes can be drawn without a second
 * pass. `date` is what most people expect from a log.
 */
export type GitLogSort = 'date' | 'author' | 'message' | 'topological'

/** Ascending is oldest-first. */
export type GitSortDirection = 'asc' | 'desc'

/** A branch, a remote-tracking branch, or a tag, at one commit. */
export interface GitRef {
  /** Full name, e.g. `main`, `origin/main`, `v1.2.0`. */
  readonly name: string
  readonly kind: 'branch' | 'remote-branch' | 'tag'
  /** Commit this ref points at. */
  readonly hash: string
  /** True when this is the branch HEAD is on. */
  readonly isHead?: boolean
  /** Remote name for a `remote-branch`, e.g. `origin`. */
  readonly remote?: string
}

/** Sentinel `branch` filter value requesting only the current `HEAD` lineage (as opposed to `''` for all refs). */
export const GIT_LOG_HEAD_REF = 'HEAD'

/** One commit in the history, with the parent links a graph needs. */
export interface GitLogCommit {
  /** Full 40-char object id. */
  readonly hash: string
  /** Abbreviated id, for display. */
  readonly abbreviatedHash: string
  /**
   * Parent object ids, in git's order. Empty for a root commit; two or more
   * for a merge. This is the only field the graph topology is derived from.
   */
  readonly parents: readonly string[]
  readonly author: string
  readonly authorEmail: string
  /** Author date, epoch milliseconds. */
  readonly date: number
  /** Commit subject — the first line of the message. */
  readonly subject: string
  /** Git %b body, with paragraphs preserved. Absent only in older Host responses. */
  readonly body?: string
  /** Refs pointing at this commit, so the graph can label them. */
  readonly refs: readonly GitRef[]
  /** True when this commit is reachable from `HEAD` (false for unmerged commits on other branches). */
  readonly onCurrentBranch?: boolean
}

/** One configured remote. */
export interface GitRemoteInfo {
  readonly name: string
  readonly fetchUrl: string
  readonly pushUrl: string
}

/** Request for the history route. */
export interface GitLogRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * How many commits to return. The Host caps this at
   * {@link GIT_SCM_LOG_LIMITS.maxCount}; a larger ask is clamped, not refused.
   */
  readonly limit?: number
  /** How many matching commits to skip within the bounded history window. */
  readonly skip?: number
  readonly sort?: GitLogSort
  readonly direction?: GitSortDirection
  /** Case-insensitive substring matched against author, email, and subject. */
  readonly search?: string
  /** Restrict to one author (substring, case-insensitive). */
  readonly author?: string
  /**
   * Restrict to one branch or ref name. The Host validates this against the
   * refs it discovered, so a caller cannot smuggle a revision expression.
   */
  readonly branch?: string
}

/** What the history route returns. */
export interface GitLogValue {
  readonly commits: readonly GitLogCommit[]
  /** True when another page exists or older commits fall outside the window. */
  readonly truncated: boolean
  /** Next matching offset, or null at the end of the window. Omitted by older Hosts. */
  readonly nextSkip?: number | null
}

/** Request for the refs route. */
export interface GitRefsRequest {
  readonly sessionId: string
  readonly repoId: string
}

/** What the refs route returns: every branch, tag, and remote. */
export interface GitRefsValue {
  /** Local branches, current first. */
  readonly branches: readonly GitRef[]
  /** Remote-tracking branches. */
  readonly remoteBranches: readonly GitRef[]
  /** Tags. */
  readonly tags: readonly GitRef[]
  readonly remotes: readonly GitRemoteInfo[]
}

/** One recorded git invocation, for the output view. */
export interface GitOutputEntry {
  /** When the command started, epoch milliseconds. */
  readonly at: number
  /** Arguments after the executable, so the view shows the real command. */
  readonly args: readonly string[]
  /** Exit code, or null when the process died from a signal. */
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  /** True when the command ran past its deadline or was cancelled. */
  readonly timedOut: boolean
  /** Absolute repository root the command ran in, so a request can filter. */
  readonly cwd?: string
}

/** Request for the output route. */
export interface GitOutputRequest {
  readonly sessionId: string
  readonly repoId: string
}

/** What the output route returns. */
export interface GitOutputValue {
  /** Most recent first. Bounded by {@link GIT_SCM_OUTPUT_LIMITS}. */
  readonly entries: readonly GitOutputEntry[]
}

/**
 * Bounds for the browsing and diagnostics routes.
 *
 * A history read is the one operation that can legitimately return a very
 * large amount of data, so both the count and the body are capped; the result
 * says when a cap was hit.
 */
export const GIT_SCM_LOG_LIMITS = {
  /** Default commits returned when the caller asks for none. */
  defaultCount: 300,
  /** Hard ceiling on commits searched and paged per history query. */
  maxCount: 2000,
} as const

/**
 * The output view keeps a bounded ring of recent invocations.
 *
 * This is a diagnostic aid, not an audit log: it lives in the Host process, is
 * never persisted, and holds only the last few commands so a failure the user
 * just saw can be explained.
 */
export const GIT_SCM_OUTPUT_LIMITS = {
  /** Invocations retained. */
  entries: 50,
  /** Characters retained per stream, per entry. */
  streamChars: 4000,
} as const

// ── Stage 3: network sync, branch tree, stash, and clone ────────────────────

/**
 * Bounds for the network sync operations.
 *
 * A clone or fetch over a slow link can legitimately run far longer than a
 * local command, so the network deadline is an order of magnitude above the
 * local one; it is still finite, because a plugin that waits forever on a
 * stalled transport is worse than one that reports the stall.
 */
export const GIT_SCM_NETWORK_LIMITS = {
  /** Wall-clock ceiling for one fetch/pull/push/clone, in milliseconds. */
  deadlineMs: 180_000,
  /** Ceiling on returned command output, in bytes. */
  outputBytes: 20_000,
} as const

/** What one fetch, pull, push, or sync did. */
export interface GitSyncValue {
  /** True when the command ran and exited 0. */
  readonly applied: boolean
  /** The command's own first line of stderr/stdout, when it said anything. */
  readonly detail?: string
  /** The refreshed snapshot, so the change list updates without a second read. */
  readonly repository?: GitRepositorySnapshot
}

/** Request for the fetch route. */
export interface GitFetchRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * Which remote to fetch; empty or absent means all remotes, which is what
   * `git fetch` with no argument does.
   */
  readonly remote?: string
  /** True to prune remote-tracking branches the remote has deleted. */
  readonly prune?: boolean
}

/**
 * Request for the pull route.
 *
 * With no `remote`/`branch`, the pull follows the current branch's configured
 * upstream, which is what the toolbar's ordinary pull does. Naming both — the
 * recovery for an unborn repository, or any branch that tracks nothing — pulls
 * that explicit remote branch instead, so nothing has to be guessed.
 */
export interface GitPullRequest {
  readonly sessionId: string
  readonly repoId: string
  /** The remote to pull from; must be named together with {@link branch}. */
  readonly remote?: string
  /** The remote branch to merge into the current branch. */
  readonly branch?: string
  /** True to record the named branch as this branch's upstream (`--set-upstream`). */
  readonly setUpstream?: boolean
}

/** Request for the push route. */
export interface GitPushRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * The upstream to push to, as `remote` plus `branch`. Absent both means the
   * current branch's configured upstream; pushing a branch with no upstream is
   * refused with `no-upstream` rather than pushed to a guessed destination —
   * unless {@link setUpstream} asks for `-u`, which is exactly how that refusal
   * is resolved.
   */
  readonly remote?: string
  readonly branch?: string
  /** True to set the local branch's upstream (`-u` on push). */
  readonly setUpstream?: boolean
}

/** Request for the sync route (pull then push in one turn). */
export interface GitSyncRequest {
  readonly sessionId: string
  readonly repoId: string
}

/** One repository-level remote change. Null clears the separate push URL. */
export type GitRemoteConfigChange =
  | { readonly action: 'add' | 'set-fetch-url'; readonly url: string }
  | { readonly action: 'set-push-url'; readonly url: string | null }

/** Request for the remote-config route. Saving never contacts the remote. */
export type GitRemoteConfigRequest = GitRepoRequest & { readonly name: string } & GitRemoteConfigChange

/** Request for the checkout route. */
export interface GitCheckoutRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * The branch or ref to check out. The Host validates it against the refs
   * this repository actually has, so a caller cannot hand git a revision
   * expression or an option.
   */
  readonly branch: string
  /** True to create the branch at the current HEAD and switch to it (`-b`). */
  readonly create?: boolean
}

/** What a checkout produced. */
export interface GitCheckoutValue {
  readonly applied: boolean
  readonly detail?: string
  readonly repository?: GitRepositorySnapshot
  /** The branch HEAD now names, as git reported it. */
  readonly branch: string
}

/** Request for the branch-create route. */
export interface GitBranchCreateRequest {
  readonly sessionId: string
  readonly repoId: string
  /** The new branch's name. Validated against git's ref-name rules. */
  readonly name: string
  /**
   * The start point. Absent means HEAD. Like `branch` elsewhere, it is
   * validated against the repository's own refs before git sees it.
   */
  readonly start?: string
  /** True to switch to the branch after creating it. */
  readonly checkout?: boolean
}

/** Request for the branch-rename route. */
export interface GitBranchRenameRequest {
  readonly sessionId: string
  readonly repoId: string
  readonly from: string
  readonly to: string
}

/** Request for the branch-delete route. */
export interface GitBranchDeleteRequest {
  readonly sessionId: string
  readonly repoId: string
  /** The branch to delete. The current branch is refused. */
  readonly name: string
  /**
   * True to force-delete a branch whose commits are not merged (`-D`). The
   * client confirms before sending this; the Host does not second-guess it.
   */
  readonly force?: boolean
}

/** What one branch mutation produced. */
export interface GitBranchValue {
  readonly applied: boolean
  readonly detail?: string
  readonly repository?: GitRepositorySnapshot
  /** The repository's refs after the change, so the branch list updates. */
  readonly refs: GitRefsValue
}

/** Request for the stash route. */
export interface GitStashRequest {
  readonly sessionId: string
  readonly repoId: string
  /** Optional message for the stash entry. */
  readonly message?: string
  /** True to include untracked files (`-u`), which the client confirms. */
  readonly includeUntracked?: boolean
}

/** Request for the stash-pop route. */
export interface GitStashPopRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * The stash entry to pop, as the index git reports (`stash@{0}`). The Host
   * validates it against the stash list before running, and only ever passes
   * git a plain integer index — never the client's string.
   */
  readonly index?: number
}

/** What a stash mutation produced. */
export interface GitStashValue {
  readonly applied: boolean
  readonly detail?: string
  readonly repository?: GitRepositorySnapshot
}

/** One stash entry, as the stash view lists it. */
export interface GitStashEntry {
  /** The plain index into the stash list (`0` is the newest). */
  readonly index: number
  /** The message git recorded for the entry. */
  readonly message: string
  /** The abbreviated commit hash the stash sits on. */
  readonly hash: string
}

/** Request for the stash-list read. */
export interface GitStashListRequest {
  readonly sessionId: string
  readonly repoId: string
}

/** What the stash-list read returns. */
export interface GitStashListValue {
  readonly entries: readonly GitStashEntry[]
}

/** Request for the clone route. */
export interface GitCloneRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * The clone's target directory name, as a single path segment relative to
   * the Session workspace. The Host resolves and fences it; a client cannot
   * name an absolute path, a parent directory, or an existing directory.
   */
  readonly folder: string
  /** The URL to clone from. */
  readonly url: string
}

/** What the clone route returns. */
export interface GitCloneValue {
  /** True when git cloned and the new repository was discovered. */
  readonly applied: boolean
  /** The absolute path of the new repository's root. */
  readonly path: string
  /**
   * Every repository in the workspace after the clone, so the panel's
   * repository list gains the new entry without a second discovery pass.
   */
  readonly repositories: readonly GitRepositorySnapshot[]
  readonly scanTruncated: boolean
  readonly workspaceRoot: string
}

/** Request for the init route. Carries no repoId: there is no repository yet. */
export interface GitInitRequest {
  readonly sessionId: string
}

/** What the init route returns. */
export interface GitInitValue {
  /** True when git initialized the workspace and the new repository was discovered. */
  readonly applied: boolean
  /** Absolute path of the repository root that was initialized (the workspace root). */
  readonly path: string
  /**
   * Every repository in the workspace after the init, so the panel's repository
   * list gains the new entry without a second discovery pass.
   */
  readonly repositories: readonly GitRepositorySnapshot[]
  readonly scanTruncated: boolean
  readonly workspaceRoot: string
}

export interface GitInitWithIdentityRequest extends GitInitRequest {
  readonly identity: GitCommitIdentity
}

export interface GitInitWithIdentityValue extends GitInitValue {
  /** When false the repository still exists; retry only the identity write. */
  readonly identitySaved: boolean
}

// ── Stage 5: rollback ───────────────────────────────────────────────────────

/**
 * How far back `git reset` moves.
 *
 * `soft` moves HEAD only, `mixed` also resets the index (git's own default),
 * and `hard` also discards working-tree contents — the one mode whose losses
 * git cannot reverse, which is why the client confirms it separately.
 */
export type GitResetMode = 'soft' | 'mixed' | 'hard'

/** Request for the revert route. */
export interface GitRevertRequest {
  readonly sessionId: string
  readonly repoId: string
  /**
   * The commit to revert: a full or abbreviated object id, never a revision
   * expression. The Host resolves it against this repository's own objects and
   * passes git only the canonical hash that resolution produced.
   */
  readonly hash: string
}

/** Request for the reset route. */
export interface GitResetRequest {
  readonly sessionId: string
  readonly repoId: string
  /** The commit to move HEAD to, under the same rule as {@link GitRevertRequest}. */
  readonly hash: string
  /** How far back to move; `hard` also discards the working-tree contents. */
  readonly mode: GitResetMode
}

/** What a revert produced. */
export interface GitRevertValue {
  readonly applied: boolean
  readonly detail?: string
  /**
   * True when git applied the inverse change but could not finish the commit
   * because it conflicted: the working tree now carries conflict markers and
   * needs a human. The response is still a success — the revert happened — but
   * the panel must say the repository is conflicted rather than implying the
   * rollback simply completed.
   */
  readonly conflicted: boolean
  /** The refreshed snapshot, so the change list shows the new state at once. */
  readonly repository?: GitRepositorySnapshot
}

/** What a reset produced. */
export interface GitResetValue {
  readonly applied: boolean
  readonly detail?: string
  readonly repository?: GitRepositorySnapshot
}
