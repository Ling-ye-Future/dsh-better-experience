/**
 * Panel state and the actions that mutate it.
 *
 * This module is the whole browser half's brain and imports no React and no DOM,
 * so the concurrency rules it implements are testable directly. A component
 * subscribes to it through `useSyncExternalStore`; nothing else writes to it.
 *
 * ## The rules that shape it
 *
 * **Session-scoped identity.** Every request carries the Session id the tab was
 * opened for and never a filesystem path. The Host resolves the working directory
 * itself, which is what keeps a buggy or compromised client from aiming the
 * plugin at an arbitrary directory.
 *
 * **Ordering.** Two independent guards (see `./generation.js`) decide whether a
 * response is still the newest information about what it describes. Discovery
 * claims the whole list key by key, so a discovery pass that started before a
 * mutation still refreshes the repositories the mutation did not touch without
 * reverting the one it did.
 *
 * **One mutation per repository.** A mutation is admitted only when that
 * repository has none in flight, which is what stops a double-clicked Commit from
 * producing two commits.
 *
 * **No optimistic edits.** Nothing is applied to the change list before the Host
 * confirms it. A failure leaves the last known snapshot exactly as it was and
 * reports itself alongside it.
 *
 * ## Why a mutation's response is applied instead of a refresh
 *
 * `GitMutationValue` carries the repository's refreshed snapshot, so issuing a
 * second request afterwards would double the round trips and open a window in
 * which another writer could interleave. The fallback refresh exists only for the
 * documented case where the snapshot is absent.
 * @module @local/dsh-git-scm/client/store
 */

import {
  GIT_SCM_LOG_LIMITS,
  GIT_SCM_ROUTES,
  type GitBranchValue,
  type GitChangeArea,
  type GitChangeEntry,
  type GitCheckoutValue,
  type GitCloneValue,
  type GitCommitIdentity,
  type GitCommitDiffValue,
  type GitCommitFileEntry,
  type GitCommitFilesValue,
  type GitDiscoverValue,
  type GitDiffValue,
  type GitIdentityDefaultValue,
  type GitIdentityEdit,
  type GitIdentityLibrary,
  type GitIdentitySelection,
  type GitIdentityValue,
  type GitInitValue,
  type GitInitWithIdentityValue,
  type GitSavedIdentity,
  type GitGenerateCommitMessageValue,
  type GitLogCommit,
  type GitLogValue,
  type GitMutationValue,
  type GitOutputEntry,
  type GitOutputValue,
  type GitRefsValue,
  type GitRemoteConfigChange,
  type GitRepositorySnapshot,
  type GitResetMode,
  type GitResetValue,
  type GitRevertValue,
  type GitStashEntry,
  type GitStashListValue,
  type GitShowFileValue,
} from '../shared/index.js'
import { canStage, groupChanges, nextDiffNeighbor, type GitChangeGroupId } from './changes.js'
import type { GitCommitFileListing } from './commit-files.js'
import { GitScmClientError, describeError, isAbortError, type GitScmErrorDisplay } from './errors.js'
import { createGeneration, createWriteGuard, type GitScmGeneration, type GitScmWriteGuard } from './generation.js'
import {
  GIT_HISTORY_DEFAULT_FILTERS,
  appendPage,
  buildHistoryQuery,
  canLoadMore,
  sameFilters,
  type GitHistoryFilters,
} from './history.js'
import { callGitScm, defaultGitScmFetch, requestBody, type GitScmFetch } from './http.js'
import {
  createIntervalStorage,
  createIntervalTimer,
  normalizeInterval,
  type GitScmIntervalStorage,
  type GitScmIntervalTimer,
} from './interval.js'
import { asRemoteFace, createDebouncer, watchRepository } from './watch.js'

/** Quiet period an event burst must reach before a live refresh runs. */
export const LIVE_REFRESH_DEBOUNCE_MS = 250

/**
 * The backoff schedule a dead watch is rebuilt on, per attempt.
 *
 * A platform stream generation that ends is terminal: `$stream` only reopens a
 * generation that failed with `RemoteStreamCarrierError`, which this client can
 * never construct (it needs `instanceof` against a DSH package, forbidden by
 * the hygiene tests), so a dead watch stays dead unless the store rebuilds it.
 * The first retry is near-immediate so a transient platform hiccup is invisible;
 * the schedule then backs off and gives up, so a permanently dead carrier
 * degrades to the panel's documented manual refresh instead of retrying forever.
 */
export const WATCH_REBUILD_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000]

/**
 * How many consecutive debouncer re-arms may follow an in-flight refresh.
 *
 * An in-flight refresh re-arms a trailing pass so a settled read still gets the
 * latest truth, but a browse read that never settles must not starve live
 * refresh forever: once the cap is reached the refresh runs anyway (and the
 * counter resets), so a stuck request degrades to the panel's documented
 * manual refresh rather than a permanent freeze.
 */
export const DEBOUNCE_REARM_CAP = 8

/** Maximum cached `showFiles` entries kept per store (LRU evicted). */
export const SHOW_FILES_MAX_ENTRIES = 16

/** Maximum combined character length across cached `showFiles` entries (~4 MiB). */
export const SHOW_FILES_MAX_BYTES = 4 * 1024 * 1024

/** Maximum cached commit file listings kept in `browse.commitFiles` (LRU evicted). */
export const COMMIT_FILES_MAX_ENTRIES = 64

export interface GitCommitGenerationState {
  readonly phase: 'loading' | 'confirm' | 'ready' | 'failed'
  readonly value?: GitGenerateCommitMessageValue
  readonly error?: GitScmClientError
  readonly expectedTitle?: string
  readonly expectedBody?: string
}

/** One file's diff, as the panel shows it. */
export interface GitScmDiffState {
  /** The repository the diff belongs to. */
  readonly repoId: string
  /** Repository-relative path being shown. */
  readonly path: string
  /**
   * Which side of the index was read; `null` for a commit diff, which has no
   * index side — it compares the commit against its first parent.
   */
  readonly area: GitChangeArea | null
  /** The commit a commit diff belongs to; `null` for a working-tree diff. */
  readonly commit: string | null
  /**
   * The changed-file list of {@link commit}, as it was when the diff was opened;
   * empty for a working-tree diff, which belongs to no commit.
   *
   * A snapshot rather than a live read of `browse.commitFiles[commit]`, because
   * `selectRepository` drops that cache — a commit hash only names a commit
   * inside the repository that produced it — while the diff panel deliberately
   * stays open across a repository switch. Reading the cache at render time would
   * therefore let the panel's file selector lose its options mid-use, under a
   * diff that is still on screen; holding the list here keeps the two in step.
   */
  readonly commitFiles: readonly GitCommitFileEntry[]
  /** `loading` until the route answers. */
  readonly phase: 'loading' | 'ready' | 'failed'
  /** The diff body, once it arrived. */
  readonly value: GitDiffValue | GitCommitDiffValue | null
  /** The failure, when the route refused. */
  readonly error: GitScmClientError | null
}

/**
 * Which body the panel is showing under its title bar.
 *
 * The panel keeps one tab kind and switches its own body rather than opening a
 * second tab: a history read and a refs read are details of the repository the
 * user is already looking at, and a second tab would lose the collapse state and
 * the commit drafts behind it.
 */
export type GitScmViewId = 'changes' | 'history' | 'refs' | 'output'

/** Display order of the top view switch's segments (`output` lives in the bottom dock). */
export const GIT_SCM_VIEW_ORDER: readonly GitScmViewId[] = ['changes', 'history', 'refs']

/** Load state shared by the three browse reads. */
export type GitBrowsePhase = 'idle' | 'loading' | 'ready' | 'failed'

/**
 * One commit's changed-file listing, as the history view shows it.
 *
 * Held per commit hash rather than for one selection: expanding a commit is a
 * disclosure the user opens and closes freely, and re-reading a commit's file
 * list every time it is reopened would be a round trip for a fact that cannot
 * have changed. A commit is immutable, so a cached listing never goes stale.
 */
export interface GitCommitFilesState {
  readonly phase: GitBrowsePhase
  readonly files: readonly GitCommitFileEntry[]
  readonly error: GitScmClientError | null
}

/**
 * One path's content at one revision, as the diff panel's gap reader shows it.
 *
 * Keyed by `(rev, path)` rather than by hash alone, because it is read to fill
 * the two sides of one gap: a gap needs the same stretch of lines from *both*
 * versions being compared, and those are two different keys.
 */
export interface GitShowFileState {
  readonly phase: GitBrowsePhase
  readonly value: GitShowFileValue | null
  readonly error: GitScmClientError | null
}

/**
 * The key one version of one path is stored under.
 *
 * NUL-separated for the same reason `groupKey` and `outputEntryKey` are: a path
 * cannot contain NUL, so no `rev` and `path` pair can be spelled two ways, and a
 * path that happens to contain the separator's printed form cannot collide with
 * a different pair. The revision is canonicalized to lower case first — a
 * full object id is case-insensitive hex, and `git show` accepts either
 * spelling — so an abbreviated id from one read and a full one from another land
 * on the same entry.
 * @param rev - the revision the content was read at.
 * @param path - repository-relative path.
 * @returns the map key.
 */
export function showFileKey(rev: string, path: string): string {
  return `${rev.toLowerCase()}\u0000${path}`
}

/**
 * One repository's browse state: its history, its refs, and the git output.
 *
 * Held per repository rather than globally, because each of the three reads is
 * scoped to a repository on the Host side and switching between two repositories
 * must not show one's history under the other's name.
 */
export interface GitBrowseState {
  /** Which body the panel is showing. */
  readonly view: GitScmViewId
  /** The repository the browse views are reading, or `null` before one is chosen. */
  readonly repoId: string | null
  /** The ordering and filters the history view is showing. */
  readonly filters: GitHistoryFilters
  readonly historyPhase: GitBrowsePhase
  /** Every commit page loaded so far, in query order. */
  readonly commits: readonly GitLogCommit[];
  /** True when more history exists in or beyond the current window. */
  readonly historyTruncated: boolean
  readonly historyNextSkip: number | null
  readonly historyError: GitScmClientError | null
  /** The commit whose detail is expanded, or `null`. */
  readonly selectedCommit: string | null
  /** Commits whose detail is expanded, by hash. */
  readonly expandedCommits: Readonly<Record<string, boolean>>
  /**
   * The changed-file listing of every commit whose files have been read, by hash.
   *
   * Absent means "never asked for". The map is the cache as well as the state:
   * an expanded commit reads its files once, and a collapse-then-expand cycle
   * finds them already here.
   */
  readonly commitFiles: Readonly<Record<string, GitCommitFilesState>>
  /**
   * Whether the changed files are drawn as a directory tree or as a flat list.
   *
   * Deliberately not persisted: it is a reading preference for the moment, not a
   * setting the user configured, and a stored value would outlive the tab it was
   * chosen in. A reload returns to the default.
   */
  readonly fileListing: GitCommitFileListing
  /**
   * Whether the changed-file section of an expanded commit is collapsed.
   *
   * One panel-level flag rather than one per commit: the section is a disclosure
   * over the same kind of content every time, so a reader who closed it closed it
   * for the whole list, and a per-commit flag would make the next commit disagree
   * with the last for no reason the user could see.
   */
  readonly filesCollapsed: boolean
  /**
   * The directory paths whose subtrees the user collapsed, in the tree listing.
   *
   * Keyed by full repository-relative path, so `src/client` in one commit is the
   * same entry as `src/client` in the next: a folder is a place in the repository,
   * not a row in one commit's list. Absent means expanded, exactly as
   * {@link GitBrowseState.collapsedRefGroups} and
   * {@link GitScmStoreState.collapsedRepositories} mean it, so the map only ever
   * carries collapsed paths.
   *
   * Deliberately *not* reset when the repository selection changes, unlike
   * {@link GitBrowseState.fileListing}. That is a consequence of the key being a
   * path rather than a row: the set describes how the user is reading a file tree,
   * and a folder they closed in one repository is one they will want closed in the
   * next. `fileListing` stays per-selection because it is a presentation choice
   * the panel re-establishes with the new listing; the two are deliberately
   * different, and this one keeps its state.
   */
  readonly collapsedCommitDirs: Readonly<Record<string, boolean>>
  readonly refsPhase: GitBrowsePhase
  readonly refs: GitRefsValue | null
  readonly refsError: GitScmClientError | null
  /** Ref groups the user collapsed. Absent means expanded. */
  readonly collapsedRefGroups: Readonly<Record<string, boolean>>
  readonly outputPhase: GitBrowsePhase
  readonly output: readonly GitOutputEntry[]
  readonly outputError: GitScmClientError | null
  /** The output entry whose streams are expanded, or `null`. */
  readonly openOutputEntry: string | null
  /** The repository's stash entries, when the stash list has been read. */
  readonly stashes: readonly GitStashEntry[]
  readonly stashPhase: GitBrowsePhase
  readonly stashError: GitScmClientError | null
  /**
   * Set after a revert that landed but left conflict markers behind, so the
   * history view can say the repository needs a human rather than reporting a
   * plain success.
   *
   * Deliberately not cleared by a mere history re-read: the flag is the only
   * thing that says the conflict came from a revert, and re-reading the log
   * neither resolves the conflict nor changes which repository it belongs to.
   * It is cleared when the repository selection changes, and by the next revert
   * — including a clean one, since only one of the two can be true per revert.
   */
  readonly revertConflict: boolean
  /** Whether the collapsible Git Output dock at the bottom of the sidebar is open. */
  readonly outputOpen?: boolean
}

export type GitRemoteOperation =
  | { readonly phase: 'running' }
  | { readonly phase: 'failed'; readonly error: GitScmClientError }

/** Everything the panel renders from. */
export type GitIdentityLookup =
  | { readonly phase: 'loading' | 'unsupported' }
  | { readonly phase: 'ready'; readonly defaultIdentity: GitCommitIdentity | null }
  | { readonly phase: 'failed'; readonly error: GitScmClientError }

/** Keep the originally displayed identity even if an edit removes it from the library. */
interface CommitIdentityChoice extends GitIdentitySelection, GitCommitIdentity {}

interface IdentityRecovery {
  readonly repoId: string
  readonly identity: GitCommitIdentity
}

export interface GitScmStoreState {
  /** The Session every request names. */
  readonly sessionId: string
  /** Whether a discovery pass is in flight. */
  readonly discovering: boolean
  /** Whether any discovery pass has been applied. */
  readonly loaded: boolean
  /** True while at least one platform workspace watch is active. */
  readonly live: boolean
  /** Repositories, in the order the Host returned them. */
  readonly repositories: readonly GitRepositorySnapshot[]
  /** Whether the Host's scan stopped at its own limits. */
  readonly scanTruncated: boolean
  /** The Session workspace directory the scan ran from, for display. */
  readonly workspaceRoot: string
  /** The failure that emptied the list, when there is one. */
  readonly error: GitScmClientError | null
  /** Repositories the user collapsed. Absent means expanded. */
  readonly collapsedRepositories: Readonly<Record<string, boolean>>
  /** Groups the user collapsed, keyed by {@link groupKey}. Absent means expanded. */
  readonly collapsedGroups: Readonly<Record<string, boolean>>
  /** Commit message drafts, per repository. Absent means empty. */
  readonly drafts: Readonly<Record<string, string>>
  readonly draftBodies: Readonly<Record<string, string>>
  readonly commitGenerations: Readonly<Record<string, GitCommitGenerationState>>
  readonly identityLibrary: GitIdentityLibrary | null
  /** Per-directory previews; the empty key means the uninitialized workspace. */
  readonly identityLookups: Readonly<Record<string, GitIdentityLookup>>
  readonly identityChoices: Readonly<Record<string, CommitIdentityChoice>>
  readonly identityRecovery: IdentityRecovery | null
  readonly savingIdentities: boolean
  /** Repositories with a mutation in flight. */
  readonly busy: Readonly<Record<string, boolean>>
  /** In-flight remote commands and their last failure, independently of background reads. */
  readonly remoteOperations: Readonly<Record<string, GitRemoteOperation>>
  /** Per-repository failure from a mutation or a fallback refresh. */
  readonly repositoryErrors: Readonly<Record<string, GitScmClientError>>
  /** The diff panel, when it is open. */
  readonly diff: GitScmDiffState | null
  /**
   * One path's content at one revision, by {@link showFileKey}.
   *
   * The diff panel's gap reader: an omitted stretch between two hunks is only
   * read when the user expands it, and the answer is cached here — a revision's
   * content cannot change, so a second read of the same key can only be a
   * duplicate request. Deliberately *not* cleared when the diff panel closes or
   * the selection moves: these are keyed by a revision that is immutable, so the
   * entries stay correct across both, and re-expanding a gap the user has already
   * opened once costs nothing.
   */
  readonly showFiles: Readonly<Record<string, GitShowFileState>>
  /** The browse views: history, refs, and diagnostics. */
  readonly browse: GitBrowseState
  /**
   * Whether an `init` is in flight.
   *
   * Separate from {@link GitScmStoreState.busy}, which is keyed per repository:
   * this action runs when there is no repository yet, so there is no key to
   * carry it, and the empty panel's single button is the thing that has to
   * disable itself.
   */
  readonly initializing: boolean
  /**
   * The timed-refresh interval in milliseconds, `0` when it is off.
   *
   * Read once from storage when the store is created, so the picker and the
   * timer cannot disagree about what is armed.
   */
  readonly refreshIntervalMs: number
  /** Presentation mode of the Changes view file groups (`'list'` or `'tree'`). */
  readonly changeListing?: GitCommitFileListing
  /** Collapsed directory keys in the Changes view tree mode, keyed by {@link changeDirKey}. */
  readonly collapsedChangeDirs?: Readonly<Record<string, boolean>>
  /** Whether soft word-wrapping is enabled in the Diff panel. */
  readonly diffWordWrap?: boolean
}

/** What a caller may inject, so tests can drive the store without a server. */
export interface GitScmStoreOptions {
  /** The Session to act in. Comes from the tab seat's `inject(sessionId)`. */
  readonly sessionId: string
  /** The HTTP carrier. Defaults to the platform `fetch`. */
  readonly fetcher?: GitScmFetch
  /** Aborts every request this store owns, e.g. the tab record's own signal. */
  readonly signal?: AbortSignal
  /**
   * The platform `remote` service, as an untyped value.
   *
   * When it carries the `workspaceFiles.changes` face, the store subscribes to
   * workspace changes and refreshes live; when it is absent or shaped
   * differently, the panel stays on manual refresh. Structural — never typed
   * against a platform package, matching this plugin's Host-side convention.
   */
  readonly remote?: unknown
  /**
   * Where the timed-refresh interval is remembered between mounts.
   *
   * Injected so tests need no browser storage; defaults to
   * {@link createIntervalStorage}, which degrades to memory when the platform
   * has none.
   */
  readonly intervalStorage?: GitScmIntervalStorage
  /** The clock the timed-refresh timer reads. Defaults to `Date.now`. */
  readonly now?: () => number
}

/** The store's public surface. */
export interface GitScmStore {
  /** The current state; a stable reference until something changes. */
  getSnapshot(): GitScmStoreState
  /**
   * Subscribe to state changes.
   * @param listener - called after every applied change.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void
  /** Run the first discovery pass. A no-op after the first call. */
  start(): void
  /** Run a discovery pass, replacing the list. */
  refresh(): void
  /**
   * Initialize a Git repository in the Session workspace.
   *
   * The empty panel's one action. A no-op when a repository is already known —
   * the button only exists on the empty panel, but a second click must not race
   * the first — and when a pass is already in flight.
   *
   * A refusal (`git-scm/init-refused`, the workspace already belongs to a
   * repository) is published through {@link GitScmStoreState.error} like any
   * other failure, and clears `initializing` so the button comes back.
   */
  initRepository(identity?: GitCommitIdentity): void
  loadIdentities(repoId?: string, replace?: boolean): void
  selectIdentity(repoId: string, selection: GitIdentitySelection | null): void
  editIdentityLibrary(edit: GitIdentityEdit, revision: string, repoId: string): Promise<boolean>
  setDefaultIdentity(repoId: string, identity: GitCommitIdentity): void
  retryDefaultIdentity(repoId: string): void
  /**
   * @param repoId - the repository.
   * @returns whether its section is expanded.
   */
  isRepositoryExpanded(repoId: string): boolean
  /**
   * @param repoId - the repository.
   * @param group - the group.
   * @returns whether the group is expanded.
   */
  isGroupExpanded(repoId: string, group: GitChangeGroupId): boolean
  /**
   * @param repoId - the repository.
   * @returns its commit message draft, empty when it has none.
   */
  draftOf(repoId: string): string
  bodyOf(repoId: string): string
  setBody(repoId: string, body: string): void
  generateCommitMessage(repoId: string, language: 'zh' | 'en'): void
  cancelCommitGeneration(repoId: string): void
  acceptCommitGeneration(repoId: string): void
  /**
   * @param repoId - the repository.
   * @returns whether a mutation is in flight for it.
   */
  isBusy(repoId: string): boolean
  /**
   * @param repoId - the repository.
   * @returns its last failure, or `null`.
   */
  errorOf(repoId: string): GitScmClientError | null
  /**
   * The localized headline and diagnostic for a repository's failure.
   * @param repoId - the repository.
   * @returns the display, or `null` when it has no failure.
   */
  errorDisplayOf(repoId: string): GitScmErrorDisplay | null
  /**
   * Collapse or expand one repository.
   * @param repoId - the repository.
   */
  toggleRepository(repoId: string): void
  /**
   * Collapse or expand one group.
   * @param repoId - the repository.
   * @param group - the group.
   */
  toggleGroup(repoId: string, group: GitChangeGroupId): void
  /** Choose flat list or directory tree for the Changes view. */
  setChangeListing(listing: GitCommitFileListing): void
  /** Collapse or expand one directory inside a Changes view group tree. */
  toggleChangeDir(repoId: string, group: GitChangeGroupId, dirPath: string): void
  /** Toggle soft word-wrapping in the Diff panel. */
  toggleDiffWordWrap(): void
  /**
   * Collapse or expand every repository and group at once.
   * @param expanded - the state to set.
   */
  setAllExpanded(expanded: boolean): void
  /**
   * Replace one repository's commit message draft.
   * @param repoId - the repository.
   * @param message - the new text; empty clears the draft.
   */
  setDraft(repoId: string, message: string): void
  /**
   * Stage the given paths.
   * @param repoId - the repository.
   * @param paths - repository-relative paths; a no-op when empty.
   */
  stage(repoId: string, paths: readonly string[]): void
  /**
   * Unstage the given paths.
   * @param repoId - the repository.
   * @param paths - repository-relative paths; a no-op when empty.
   */
  unstage(repoId: string, paths: readonly string[]): void
  /**
   * Discard working-tree edits to the given tracked paths.
   *
   * Callers must confirm first: discarded edits are not recoverable from git.
   * @param repoId - the repository.
   * @param paths - repository-relative paths; a no-op when empty.
   */
  discard(repoId: string, paths: readonly string[]): void
  /**
   * Commit the staged index using the repository's draft.
   *
   * A whitespace-only draft is refused locally with the same code the Host would
   * answer, because a round trip to learn that is a worse experience. The draft is
   * cleared only when the commit succeeds.
   * @param repoId - the repository.
   */
  commit(repoId: string): void
  /**
   * Stage all worktree and untracked changes in the repository and commit them
   * in one serialized turn.
   * @param repoId - the repository.
   */
  stageAllAndCommit(repoId: string): void
  /**
   * Open the diff panel on one path, replacing whatever it showed.
   * @param repoId - the repository.
   * @param path - repository-relative path.
   * @param area - which side of the index to read.
   */
  openDiff(repoId: string, path: string, area: GitChangeArea): void
  /**
   * Open the diff panel on one path as of one commit.
   *
   * The commit variant of {@link GitScmStore.openDiff}, and the same panel: both
   * share one ordering guard and one controller, so opening this cancels a
   * working-tree diff in flight and a late response from either cannot replace
   * the other's selection.
   * @param repoId - the repository.
   * @param commit - the commit to read the path in.
   * @param path - repository-relative path the commit touched.
   */
  openCommitDiff(repoId: string, commit: string, path: string): void
  /** Close the diff panel and cancel any read in flight. */
  closeDiff(): void
  /**
   * Read one path's content at one revision, for the diff panel's gap reader.
   *
   * Single-flight *and* cached, keyed by {@link showFileKey}: a revision's
   * content is immutable, so a second read of the same key can only be a
   * duplicate request, and `loading` already counts as satisfied. `failed`
   * deliberately does not — the renderer draws an inert failure chip, so there is
   * no path that would ask again, which is the conservative reading the panel's
   * gap states are built on.
   *
   * Registered in the store's own read set, so unmounting cancels it and returns
   * the entry to `idle` for the next mount to re-issue.
   * @param repoId - the repository.
   * @param rev - the revision to read at, as the diff named it.
   * @param path - repository-relative path.
   */
  showFile(repoId: string, rev: string, path: string): void
  /**
   * Switch the panel's body, starting the reads that view needs.
   *
   * Switching is what issues the read, not mounting: the panel is mounted once
   * per Session, so a read tied to a mount would never re-run when the user comes
   * back to a view whose first read failed.
   * @param view - the view to show.
   */
  setView(view: GitScmViewId): void
  /**
   * Point the browse views at one repository, cancelling the reads that were in
   * flight for the previous one.
   * @param repoId - the repository, or `null` to clear the selection.
   */
  selectRepository(repoId: string | null): void
  /**
   * Replace the history filters and re-read the first page.
   *
   * A filter set that would produce the same request as the one already showing
   * is a no-op, so a keystroke that only changed surrounding whitespace does not
   * cancel a read in flight.
   * @param patch - the fields to change.
   */
  setFilters(patch: Partial<GitHistoryFilters>): void
  /**
   * Read the next page of history.
   *
   * Refused while a history read is in flight, and refused once the pages reach
   * the contract's ceiling on one read.
   */
  loadMoreCommits(): void
  /**
   * Expand or collapse one commit's detail.
   * @param hash - the commit.
   */
  toggleCommit(hash: string): void
  /**
   * Choose how one commit's changed files are presented.
   *
   * One setting for the whole panel rather than per commit: it is how the reader
   * likes to read a file list, and it would be noise for two expanded commits to
   * disagree about it.
   * @param listing - the presentation to use.
   */
  setFileListing(listing: GitCommitFileListing): void
  /**
   * Collapse or expand the changed-file section of every expanded commit.
   *
   * Pure UI state: nothing about the commit, the repository, or the listing
   * changes, so this publishes a new snapshot and issues no request. A listing
   * already read stays in {@link GitBrowseState.commitFiles} either way.
   */
  toggleCommitFiles(): void
  /**
   * Collapse or expand one directory of the tree listing.
   *
   * Keyed by full path, so the state is shared across commits and repositories —
   * see {@link GitBrowseState.collapsedCommitDirs} for why that is the intent
   * rather than an oversight. Like {@link GitScmStore.toggleRefGroup} it writes
   * the key when collapsing and *deletes* it when expanding, so the map only ever
   * holds collapsed paths.
   * @param path - the directory's repository-relative path.
   */
  toggleCommitDir(path: string): void
  /**
   * Re-read one commit's changed files after a failure.
   *
   * The retry the failure notice offers. It drops the failed entry first and then
   * reads, which is what makes it work even when the hash already carries an
   * answer — {@link GitScmStore.toggleCommit} reads a commit whose listing is
   * missing, `idle`, or `failed`, but it can only be reached through an expansion,
   * and a retry must not depend on the expansion state the user happens to be in.
   * @param hash - the commit whose listing failed.
   */
  retryCommitFiles(hash: string): void
  /**
   * Collapse or expand one ref group.
   * @param group - the group.
   */
  toggleRefGroup(group: string): void
  /**
   * Expand or collapse one recorded invocation's output.
   * @param key - the entry's identity, from `outputEntryKey`.
   */
  toggleOutputEntry(key: string): void
  /** Re-read the recorded git invocations. */
  refreshOutput(): void
  /** Toggle the collapsible Git Output dock at the bottom of the sidebar. */
  toggleOutputDrawer(): void
  /** Explicitly open or close the collapsible Git Output dock. */
  setOutputDrawerOpen(open: boolean): void
  // ── Stage 3: network sync, branch tree, stash, and clone ─────────────────
  /**
   * Fetch from one remote, or all of them.
   * @param repoId - the repository.
   * @param remote - the remote name, or `undefined` for all remotes.
   * @param prune - true to prune deleted remote-tracking branches.
   */
  fetch(repoId: string, remote?: string, prune?: boolean): void
  /**
   * Pull the current branch's upstream with a fast-forward-only merge.
   * @param repoId - the repository.
   * @param options - an explicit remote branch, for a branch that tracks nothing.
   */
  pull(repoId: string, options?: { remote?: string; branch?: string; setUpstream?: boolean }): void
  /**
   * Push the current branch (or a named one) to its upstream.
   * @param repoId - the repository.
   * @param options - the remote, branch, and whether to set the upstream.
   */
  push(repoId: string, options?: { remote?: string; branch?: string; setUpstream?: boolean }): void
  /**
   * Pull then push in one turn.
   * @param repoId - the repository.
   */
  sync(repoId: string): void
  /** Save one remote setting and reload refs only for the selected repository. */
  remoteConfig(
    repoId: string,
    name: string,
    change: GitRemoteConfigChange,
    onSaved: () => void,
    onFailed: (error: GitScmClientError) => void,
  ): void
  /**
   * Check out a branch, optionally creating it first.
   * @param repoId - the repository.
   * @param branch - the branch to check out.
   * @param create - true to create it at HEAD and switch to it.
   */
  checkout(repoId: string, branch: string, create?: boolean): void
  /**
   * Create a branch.
   * @param repoId - the repository.
   * @param name - the new branch's name.
   * @param options - the start point, and whether to switch to it.
   */
  branchCreate(repoId: string, name: string, options?: { start?: string; checkout?: boolean }): void
  /**
   * Rename a branch.
   * @param repoId - the repository.
   * @param from - the branch's current name.
   * @param to - its new name.
   */
  branchRename(repoId: string, from: string, to: string): void
  /**
   * Delete a branch. Callers must confirm first; the current branch is refused
   * by the Host.
   * @param repoId - the repository.
   * @param name - the branch to delete.
   * @param force - true to delete even when its commits are not merged.
   */
  branchDelete(repoId: string, name: string, force?: boolean): void
  /**
   * Stash the working tree and index.
   * @param repoId - the repository.
   * @param options - an optional message, and whether to include untracked files.
   */
  stash(repoId: string, options?: { message?: string; includeUntracked?: boolean }): void
  /**
   * Pop one stash entry back onto the working tree.
   * @param repoId - the repository.
   * @param index - the entry's plain index, as the stash list reported it.
   */
  stashPop(repoId: string, index?: number): void
  /**
   * Clone a repository into a new folder in the Session workspace.
   * @param folder - the target folder name, a single path segment.
   * @param url - the remote URL.
   */
  clone(folder: string, url: string): void
  /** Re-read the stash list for the selected repository. */
  refreshStash(): void
  // ── Stage 5: rollback ────────────────────────────────────────────────────
  /**
   * Revert one commit by appending its inverse.
   *
   * A revert that conflicts still succeeds: git leaves conflict markers in the
   * working tree and the panel says so. Nothing is aborted on the Host side.
   * @param repoId - the repository.
   * @param hash - the commit, as the history read reported it.
   */
  revert(repoId: string, hash: string): void
  /**
   * Move the current branch back to one commit.
   *
   * Only ever issued for a commit the Host confirms is reachable from the
   * current branch; the Host refuses otherwise. `hard` discards working-tree
   * contents and must be confirmed by the caller first.
   * @param repoId - the repository.
   * @param hash - the commit to move to.
   * @param mode - how far back to move.
   */
  reset(repoId: string, hash: string, mode: GitResetMode): void
  /**
   * Re-read whichever browse view is on screen.
   *
   * Distinct from {@link GitScmStore.refresh}, which re-runs repository
   * discovery: this is the history or refs view's own refresh, and it exists so
   * the title bar's refresh button has something honest to do while a browse view
   * is showing.
   */
  refreshBrowse(): void
  /**
   * Choose the timed-refresh interval, and arm or disarm the timer.
   *
   * The choice is remembered through the injected storage, so a reload
   * continues it. `0` turns auto refresh off without forgetting the picker's
   * other options.
   * @param ms - the interval in milliseconds; anything unrecognized is off.
   */
  setRefreshInterval(ms: number): void
  /**
   * Report whether the panel's page is visible.
   *
   * A hidden page must not keep issuing reads — the panel is not on screen, and
   * a background tab refreshing itself is exactly the battery and log noise the
   * picker exists to bound. The pause remembers how long the page was away, so
   * returning to a tab that was hidden past its interval refreshes at once
   * rather than waiting a further interval for stale content.
   * @param visible - whether the page is showing.
   */
  setPageVisible(visible: boolean): void
  /**
   * Re-read one browse view after a mount cancelled it.
   *
   * Unmounting aborts the reads in flight and returns them to `idle`; without
   * this the view would show "loading" forever after the user switched tabs and
   * came back, because nothing would issue the read again.
   */
  resumeBrowse(): void
  /**
   * Whether the live workspace watch is active.
   *
   * True only when the platform `remote` face was usable and at least one
   * repository watch started; the panel shows a quiet "live" indicator from
   * this and otherwise stays silent (manual refresh always works).
   */
  isLive(): boolean
  /**
   * Cancel every request in flight without discarding state.
   *
   * This is what unmounting the panel does: nothing is displaying the results any
   * more, but the drafts and collapse state belong to the tab record, which has
   * not ended.
   */
  abort(): void
  /** Cancel every request, release the tab signal listener, and drop listeners. */
  dispose(): void
}

/**
 * Identity of one recorded invocation.
 *
 * A command's start time plus its arguments: two invocations of the same command
 * can and do start in the same millisecond — `status` is run repeatedly per
 * request — so the timestamp alone would collide and make two rows share a React
 * key.
 * @param entry - the recorded invocation.
 * @returns a key unique within one repository's output list.
 */
export function outputEntryKey(entry: GitOutputEntry): string {
  // Length-prefixed: `['a','b']` and `['a\u0000b']` would otherwise join to the
  // same byte sequence, and two invocations of one argv in the same millisecond
  // would already collide on the timestamp alone.
  return `${String(entry.at)}\u0000${entry.args.map((arg) => `${arg.length}:${arg}`).join('\u0000')}`
}

/**
 * The key one group's collapse state is stored under.
 * @param repoId - the repository.
 * @param group - the group.
 * @returns the map key.
 */
export function groupKey(repoId: string, group: GitChangeGroupId): string {
  return `${repoId}\u0000${group}`
}

/**
 * The key one directory's collapse state inside a change group is stored under.
 * @param repoId - the repository.
 * @param group - the change group.
 * @param dirPath - repository-relative directory path without trailing slash.
 * @returns the map key.
 */
export function changeDirKey(repoId: string, group: GitChangeGroupId, dirPath: string): string {
  return `${repoId}\u0000${group}\u0000${dirPath}`
}

/**
 * Replace one repository in a list, keeping its position.
 *
 * A snapshot whose repository is not in the list is appended rather than dropped:
 * the Host cannot currently produce that, but silently losing a repository the
 * user can see would be worse than showing it at the end.
 * @param repositories - the current list.
 * @param snapshot - the replacement.
 * @returns the new list.
 */
export function replaceRepository(
  repositories: readonly GitRepositorySnapshot[],
  snapshot: GitRepositorySnapshot,
): readonly GitRepositorySnapshot[] {
  const index = repositories.findIndex((row) => row.repoId === snapshot.repoId)
  if (index < 0) return [...repositories, snapshot]
  const next = repositories.slice()
  next[index] = snapshot
  return next
}

/**
 * Merge a discovery result into the current list.
 *
 * Membership comes from the discovery result — it is authoritative about what
 * exists, so a repository absent from it is dropped. A snapshot the ordering guard
 * did not accept stays as the list already had it, and a repository the list has
 * never seen is taken from the result because there is nothing to protect.
 * @param current - the current list.
 * @param value - the discovery result.
 * @param accepted - the repoIds this discovery result may write.
 * @returns the merged list.
 */
export function mergeDiscovery(
  current: readonly GitRepositorySnapshot[],
  value: GitDiscoverValue,
  accepted: readonly string[],
): readonly GitRepositorySnapshot[] {
  const allowed = new Set(accepted)
  const byId = new Map<string, GitRepositorySnapshot>()
  for (const row of current) byId.set(row.repoId, row)
  const next: GitRepositorySnapshot[] = []
  for (const row of value.repositories) {
    const existing = byId.get(row.repoId)
    next.push(allowed.has(row.repoId) || existing === undefined ? row : existing)
  }
  return next
}

/** An empty browse state for one Session. */
function emptyBrowse(): GitBrowseState {
  return {
    view: 'changes',
    repoId: null,
    filters: GIT_HISTORY_DEFAULT_FILTERS,
    historyPhase: 'idle',
    commits: [],
    historyTruncated: false,
    historyNextSkip: null,
    historyError: null,
    selectedCommit: null,
    expandedCommits: {},
    commitFiles: {},
    fileListing: 'tree',
    filesCollapsed: false,
    collapsedCommitDirs: {},
    refsPhase: 'idle',
    refs: null,
    refsError: null,
    collapsedRefGroups: {},
    outputPhase: 'idle',
    output: [],
    outputError: null,
    openOutputEntry: null,
    stashes: [],
    stashPhase: 'idle',
    stashError: null,
    revertConflict: false,
  }
}

/**
 * An empty state for one Session.
 * @param sessionId - the Session every request names.
 * @param refreshIntervalMs - the interval restored from storage.
 * @returns the state.
 */
function emptyState(sessionId: string, refreshIntervalMs: number): GitScmStoreState {
  return {
    sessionId,
    discovering: false,
    loaded: false,
    live: false,
    repositories: [],
    scanTruncated: false,
    workspaceRoot: '',
    error: null,
    collapsedRepositories: {},
    collapsedGroups: {},
    drafts: {},
    draftBodies: {},
    commitGenerations: {},
    identityLibrary: null,
    identityLookups: {},
    identityChoices: {},
    identityRecovery: null,
    savingIdentities: false,
    busy: {},
    remoteOperations: {},
    repositoryErrors: {},
    diff: null,
    showFiles: {},
    browse: emptyBrowse(),
    initializing: false,
    refreshIntervalMs,
    changeListing: 'list',
    collapsedChangeDirs: {},
    diffWordWrap: false,
  }
}

/**
 * Which diff the panel was asked for.
 *
 * A discriminated union rather than three optional parameters: the two sources
 * carry different fields, and making "the working-tree side" and "the commit" both
 * optional would let a caller build a request that is neither — which the Host
 * would have to refuse for a reason the client already knew.
 */
type DiffSource =
  | { readonly kind: 'area'; readonly repoId: string; readonly path: string; readonly area: GitChangeArea }
  | { readonly kind: 'commit'; readonly repoId: string; readonly path: string; readonly commit: string }

/**
 * Replace one key of a `Record` without mutating it.
 * @param record - the current record.
 * @param key - the key to write.
 * @param value - the value, or `undefined` to remove the key.
 * @returns the new record.
 */
function withKey<Value>(
  record: Readonly<Record<string, Value>>,
  key: string,
  value: Value | undefined,
): Readonly<Record<string, Value>> {
  const next: Record<string, Value> = { ...record }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

/** Keep repository IDs (including names like "constructor") out of object prototypes. */
export const identityScopeKey = (repoId?: string): string => repoId === undefined ? '' : 'repo:' + repoId

/** An absent choice intentionally means Git's default; a stale one never does. */
export function identityChoiceIsCurrent(state: GitScmStoreState, repoId: string): boolean {
  const key = identityScopeKey(repoId)
  const choice = state.identityChoices[key]
  return choice === undefined || (state.identityLookups[key]?.phase === 'ready' &&
    state.identityLibrary?.revision === choice.libraryRevision && state.identityLibrary.profiles.some((profile) => profile.id === choice.identityId))
}

/**
 * Create the panel's store.
 * @param options - the Session, and optionally the carrier and lifetime signal.
 * @returns the store.
 */
export function createGitScmStore(options: GitScmStoreOptions): GitScmStore {
  const fetcher = options.fetcher ?? defaultGitScmFetch
  const sessionId = options.sessionId
  const listGuard: GitScmWriteGuard = createWriteGuard()
  const diffGeneration: GitScmGeneration = createGeneration()
  // One guard per browse read. They are independent because each answers a
  // different question about the same repository, and a slow refs read must not
  // refuse a fast history read that started after it.
  const historyGeneration: GitScmGeneration = createGeneration()
  const refsGeneration: GitScmGeneration = createGeneration()
  const outputGeneration: GitScmGeneration = createGeneration()

  // The interval is read exactly once, here: it is what the state publishes, the
  // picker displays, and the timer arms with, and three reads of a store that can
  // be written by another tab would let those three disagree.
  const intervalStorage = options.intervalStorage ?? createIntervalStorage()
  let state = emptyState(sessionId, intervalStorage.read())
  const listeners = new Set<() => void>()
  /** Reads in flight, so `abort` can cancel them on unmount. */
  const reads = new Set<AbortController>()
  /** Mutations in flight, cancelled only by `dispose`. */
  const mutations = new Set<AbortController>()
  const commitControllers = new Map<string, AbortController>()
  const identityControllers = new Map<string, AbortController>()
  let identityReadSerial = 0
  let identityLibrarySerial = 0
  /** The diff read alone, so opening another file cancels only that one. */
  let diffController: AbortController | null = null
  /**
   * One controller per in-flight commit-files read, by commit hash.
   *
   * Keyed rather than a single slot because two commits can be open at once and
   * neither read supersedes the other. Every controller is also registered in
   * {@link reads}, so an unmount aborts them all; this map exists so `abort` can
   * name which hashes it must return to `idle`.
   */
  const commitFileControllers = new Map<string, AbortController>()
  /**
   * One controller per in-flight show-file read, by {@link showFileKey}.
   *
   * Keyed for the same reason the commit-file reads are: a diff gap needs the
   * same stretch from both revisions, so two reads are genuinely independent and
   * neither supersedes the other. Every controller is also registered in
   * {@link reads}, so an unmount aborts them all; this map is what `abort` reads
   * to name which keys it must return to `idle`.
   */
  const showFileControllers = new Map<string, AbortController>()
  /** Insertion-ordered LRU keys for `state.showFiles` and `state.browse.commitFiles`. */
  const showFileOrder = new Set<string>()
  const commitFileOrder = new Set<string>()
  /** The discovery read, so a second pass replaces the first instead of stacking. */
  let discoverController: AbortController | null = null
  /** One controller per browse read, so each cancels only its own predecessor. */
  const historyController: { current: AbortController | null } = { current: null }
  const refsController: { current: AbortController | null } = { current: null }
  const outputController: { current: AbortController | null } = { current: null }
  const stashController: { current: AbortController | null } = { current: null }
  const stashGeneration: GitScmGeneration = createGeneration()
  let disposed = false

  // ── Live refresh: platform workspace watches ──────────────────────────────
  // The watch's lifetime is the panel's own mount: the panel aborts on unmount
  // and rebuilds on remount, exactly like the reads. The face is narrowed once,
  // here, and not in `apply()`: `remote.workspaceFiles` is mounted by another
  // client plugin, and a Cordis service *throws* for a member it does not hold
  // yet, so probing during activation could fail the plugin instead of
  // degrading. When the face is unusable the whole block stays inert and the
  // panel is manual.
  const remoteFace = asRemoteFace(options.remote)
  /** One subscription per watched repository root. */
  const watchControllers = new Map<string, AbortController>()
  /**
   * Watch rebuild state per repository: how many dead-watch rebuild attempts
   * have run and the pending attempt's timer, when one is scheduled.
   */
  const watchRebuilds = new Map<
    string,
    { readonly attempts: number; readonly timer: ReturnType<typeof setTimeout> | null }
  >()
  /** Collapses an event burst into one refresh. */
  const debouncer = createDebouncer(LIVE_REFRESH_DEBOUNCE_MS)
  /** Consecutive trailing re-arms while a refresh was in flight. */
  let rearmCount = 0

  debouncer.onFire(() => {
    if (disposed) return
    const browse = state.browse
    const inFlight =
      state.discovering ||
      browse.historyPhase === 'loading' ||
      browse.refsPhase === 'loading' ||
      browse.outputPhase === 'loading' ||
      browse.stashPhase === 'loading'
    if (inFlight) {
      // Do not cancel a refresh already answering an earlier burst. Rearm one
      // trailing pass; once every read settles this callback runs the latest
      // truth. Repeated events only reset this one timer.
      // A read that never settles must not starve live refresh forever: after
      // `DEBOUNCE_REARM_CAP` consecutive re-arms the refresh runs anyway and
      // the counter resets.
      rearmCount += 1
      if (rearmCount >= DEBOUNCE_REARM_CAP) {
        rearmCount = 0
        discover()
        refreshLoadedBrowseData()
      } else {
        debouncer.notify()
      }
      return
    }
    rearmCount = 0

    // The user chose "all views": discovery refreshes the change list, while
    // every browse view already on screen is refreshed now so switching views
    // is immediate.
    discover()
    refreshLoadedBrowseData()
  })

  /** Re-read the browse views the user has actually opened. */
  function refreshLoadedBrowseData(): void {
    const repoId = state.browse.repoId
    if (repoId === null) return
    const browse = state.browse
    // `idle` means "never opened / never requested"; a view the user has never
    // looked at is not re-read on a live event.
    if (browse.historyPhase !== 'idle') loadHistory(repoId, browse.filters, false)
    if (browse.refsPhase !== 'idle') loadRefs(repoId)
    if (browse.outputPhase !== 'idle') loadOutput(repoId)
    if (browse.stashPhase !== 'idle') loadStash(repoId)
  }

  // ── Timed refresh ─────────────────────────────────────────────────────────
  /**
   * Re-read whatever the panel is currently showing, for the timer and for a
   * resume.
   *
   * Deliberately *not* {@link GitScmStore.refresh}: that method's contract is
   * repository discovery alone — the title bar's refresh button and the
   * repository list both depend on it — so widening it would change what an
   * existing caller does. The change list is refreshed only when it is the view
   * on screen; the browse views the user has opened follow, exactly as they do
   * for a live event.
   */
  function refreshCurrentView(): void {
    if (state.browse.view === 'changes') discover()
    refreshLoadedBrowseData()
  }

  /**
   * Whether a pass is already answering the same question.
   *
   * The same predicate the live-refresh debouncer uses, plus `initializing`:
   * a tick that lands on a read already in flight would either cancel it (for
   * discovery, which replaces its predecessor) or be dropped (for the browse
   * views), so it is skipped rather than stacked.
   * @returns whether a read is in flight.
   */
  function refreshInFlight(): boolean {
    const browse = state.browse
    return (
      state.discovering ||
      state.initializing ||
      browse.historyPhase === 'loading' ||
      browse.refsPhase === 'loading' ||
      browse.outputPhase === 'loading' ||
      browse.stashPhase === 'loading'
    )
  }

  /**
   * The timed-refresh timer.
   *
   * Armed at creation with the interval read from storage, so a reload
   * continues the user's choice. The timer owns no state of its own beyond the
   * schedule; what a tick *means* is decided here.
   */
  const refreshTimer: GitScmIntervalTimer = createIntervalTimer({
    intervalMs: state.refreshIntervalMs,
    ...(options.now === undefined ? {} : { now: options.now }),
    onTick: () => {
      if (disposed) return
      // A skipped tick is not rescheduled by hand: the timer's chain continues
      // either way, so a slow read costs one interval rather than a burst.
      if (refreshInFlight()) return
      refreshCurrentView()
    },
  })

  /**
   * Sync the watch set with the repository list.
   *
   * Called after every discovery application: new roots start watching, roots
   * that disappeared stop. The subscriptions abort through their own
   * controllers, which also close the platform streams.
   *
   * The per-repo task rebuilds a watch whose generator ended *without* its
   * controller being aborted. Such an end is a real death, not an unmount:
   * `watchRepository` now returns as soon as any one stream ends, so a dead
   * `.git` stream tears down the whole pair rather than lying that live
   * refresh still covers the repository. The rebuild schedule backs off and
   * gives up after `WATCH_REBUILD_DELAYS_MS.length` attempts, at which point
   * the repository's `live` claim is honestly dropped — the module's documented
   * "degrade to manual refresh" philosophy.
   * @param repoIds - the workspace-relative repository identities just discovered.
   */
  function syncWatches(repoIds: ReadonlySet<string>): void {
    if (disposed || remoteFace === undefined) return
    // Stop watches for repositories that are gone.
    for (const [repoId, controller] of watchControllers) {
      if (repoIds.has(repoId)) continue
      controller.abort()
      watchControllers.delete(repoId)
      clearWatchRebuild(repoId)
    }
    for (const repoId of repoIds) startWatch(repoId)
    const live = watchControllers.size > 0
    if (state.live !== live) set({ live })
  }

  /**
   * Open one repository's watch pair, unless it is already watching.
   *
   * The per-repo task rebuilds a watch whose generator ended without an abort:
   * a dead stream is terminal (the platform never reopens it, and this client
   * cannot construct the one error class that would make it), so the death is
   * surfaced to {@link scheduleWatchRebuild} instead of being masked by a
   * surviving sibling stream.
   * @param repoId - the repository to watch.
   */
  function startWatch(repoId: string): void {
    if (disposed || remoteFace === undefined) return
    if (watchControllers.has(repoId)) return
    const controller = new AbortController()
    watchControllers.set(repoId, controller)
    void (async () => {
      try {
        for await (const _event of watchRepository(remoteFace, sessionId, repoId, controller.signal)) {
          void _event
          // A delivered change is evidence the pair is healthy, so any rebuild
          // debt is forgiven and the retry count restarts.
          const held = watchRebuilds.get(repoId)
          if (held !== undefined && held.attempts > 0) {
            if (held.timer !== null) clearTimeout(held.timer)
            watchRebuilds.set(repoId, { attempts: 0, timer: null })
          }
          debouncer.notify()
        }
      } catch {
        // A failed watch degrades to manual refresh, silently.
      } finally {
        if (watchControllers.get(repoId) === controller) watchControllers.delete(repoId)
        if (watchControllers.size === 0 && state.live) set({ live: false })
        // An end without an abort is a real death, not an unmount or a
        // `stopWatches`: rebuild the pair unless the store is gone.
        if (!disposed && !controller.signal.aborted) scheduleWatchRebuild(repoId)
      }
    })()
  }

  /**
   * Schedule the next rebuild attempt for one repository's watch pair.
   *
   * The attempt count lives per repository and persists across rebuilds, so a
   * repository whose watch keeps dying gets the full backoff schedule once and
   * then is left unwatched — `live` no longer counts it, which is the honest
   * state — instead of retrying forever. A delivered change resets the count
   * (evidence of health), which is why a one-off platform hiccup never spends
   * the budget.
   * @param repoId - the repository to rebuild.
   */
  function scheduleWatchRebuild(repoId: string): void {
    if (disposed || remoteFace === undefined) return
    const held = watchRebuilds.get(repoId)
    if (held?.timer !== undefined && held.timer !== null) clearTimeout(held.timer)
    const attempts = held?.attempts ?? 0
    if (attempts >= WATCH_REBUILD_DELAYS_MS.length) {
      watchRebuilds.delete(repoId)
      return
    }
    const delay = WATCH_REBUILD_DELAYS_MS[attempts] ?? WATCH_REBUILD_DELAYS_MS[WATCH_REBUILD_DELAYS_MS.length - 1]!
    const timer = setTimeout(() => {
      if (disposed) return
      const current = watchRebuilds.get(repoId)
      if (current === undefined || current.timer !== timer) return
      // The attempt count survives the timer so the next death continues the
      // same budget rather than starting a fresh one.
      watchRebuilds.set(repoId, { attempts: current.attempts, timer: null })
      rebuildWatch(repoId)
    }, delay)
    // The timer keeps no handle alive beyond the store: `dispose` clears it,
    // and the unref allows the process to exit when it is the only thing left.
    timer.unref?.()
    watchRebuilds.set(repoId, { attempts: attempts + 1, timer })
  }

  /** Clear a repository's pending rebuild attempt and debt, if any. */
  function clearWatchRebuild(repoId: string): void {
    const held = watchRebuilds.get(repoId)
    if (held === undefined) return
    if (held.timer !== null) clearTimeout(held.timer)
    watchRebuilds.delete(repoId)
  }

  /** Clear every pending rebuild attempt. */
  function clearAllWatchRebuilds(): void {
    for (const held of watchRebuilds.values()) {
      if (held.timer !== null) clearTimeout(held.timer)
    }
    watchRebuilds.clear()
  }

  /**
   * Re-open one repository's watch pair after a dead-watch backoff.
   *
   * The repository may no longer be in the discovered set — a discovery pass
   * since the death may have dropped it — so the rebuild registers a new
   * controller only when the pair is not already watching, and it never touches
   * any other repository's watch.
   * @param repoId - the repository to watch again.
   */
  function rebuildWatch(repoId: string): void {
    if (disposed || remoteFace === undefined) return
    if (watchControllers.has(repoId)) return
    startWatch(repoId)
    const live = watchControllers.size > 0
    if (state.live !== live) set({ live })
  }

  /** Stop every watch. Runs on panel unmount and on dispose. */
  function stopWatches(): void {
    clearAllWatchRebuilds()
    for (const controller of watchControllers.values()) controller.abort()
    watchControllers.clear()
    if (state.live) set({ live: false })
    debouncer.cancel()
  }

  /**
   * Publish a new state object and notify subscribers.
   * @param patch - the fields to replace.
   */
  function set(patch: Partial<GitScmStoreState>): void {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  /**
   * Publish a new browse state, leaving the rest of the panel untouched.
   * @param patch - the browse fields to replace.
   */
  function setBrowse(patch: Partial<GitBrowseState>): void {
    set({ browse: { ...state.browse, ...patch } })
  }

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
  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
  }

  function isStashListValue(value: unknown): value is GitStashListValue {
    return isRecord(value) && Array.isArray(value['entries'])
  }

  function isLogValue(value: unknown): value is GitLogValue {
    if (!isRecord(value) || !Array.isArray(value['commits']) || typeof value['truncated'] !== 'boolean') return false
    const next = value['nextSkip']
    return next === undefined || next === null || (typeof next === 'number' && Number.isSafeInteger(next) && next > 0)
  }

  function isRefsValue(value: unknown): value is GitRefsValue {
    return (
      isRecord(value) &&
      Array.isArray(value['branches']) &&
      Array.isArray(value['remoteBranches']) &&
      Array.isArray(value['tags']) &&
      Array.isArray(value['remotes'])
    )
  }

  function isOutputValue(value: unknown): value is GitOutputValue {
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
  function isCommitFilesValue(value: unknown): value is GitCommitFilesValue {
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
  function isShowFileValue(value: unknown): value is GitShowFileValue {
    return (
      isRecord(value) &&
      typeof value['text'] === 'string' &&
      typeof value['missing'] === 'boolean' &&
      typeof value['binary'] === 'boolean'
    )
  }

  async function run<Value>(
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

  function isCommitIdentity(value: unknown): value is GitCommitIdentity {
    return isRecord(value) && typeof value['name'] === 'string' && typeof value['email'] === 'string'
  }

  function isIdentityLibrary(value: unknown): value is GitIdentityLibrary {
    return isRecord(value) && typeof value['revision'] === 'string' && typeof value['canManage'] === 'boolean' &&
      Array.isArray(value['profiles']) && value['profiles'].every((entry: unknown) =>
        isRecord(entry) && typeof entry['id'] === 'string' && isCommitIdentity(entry))
  }

  function isIdentityDefault(value: unknown): value is GitIdentityDefaultValue {
    return isRecord(value) && typeof value['identitySaved'] === 'boolean' &&
      (value['defaultIdentity'] === null || isCommitIdentity(value['defaultIdentity']))
  }

  function identityConflictError(): GitScmClientError {
    return new GitScmClientError({ kind: 'failure', code: 'git-scm/identity-conflict', message: '' })
  }

  function loadIdentities(repoId?: string, replace = false): void {
    const key = identityScopeKey(repoId)
    if (disposed || (!replace && identityControllers.has(key))) return
    if (repoId !== undefined && !state.repositories.some((repo) => repo.repoId === repoId)) return
    identityControllers.get(key)?.abort()
    const ctrl = new AbortController()
    const serial = ++identityReadSerial
    identityControllers.set(key, ctrl)
    set({ identityLookups: withKey(state.identityLookups, key, { phase: 'loading' }) })
    const current = () => !disposed && !ctrl.signal.aborted && identityControllers.get(key) === ctrl
    void (async () => {
      try {
        const value = await run(ctrl, (signal) => callGitScm<GitIdentityValue>(fetcher, GIT_SCM_ROUTES.identity,
          { sessionId, action: 'read', ...(repoId === undefined ? {} : { repoId }) }, signal,
          (candidate): candidate is GitIdentityValue => isRecord(candidate) && isIdentityLibrary(candidate) &&
            (candidate['defaultIdentity'] === null || isCommitIdentity(candidate['defaultIdentity'])),
        ), reads)
        if (!current() || value === null) return
        const acceptLibrary = !state.savingIdentities && serial > identityLibrarySerial
        if (acceptLibrary) identityLibrarySerial = serial
        set({
          ...(acceptLibrary ? { identityLibrary: value } : {}),
          identityLookups: withKey(state.identityLookups, key, { phase: 'ready', defaultIdentity: value.defaultIdentity }),
        })
      } catch (error) {
        if (!current() || !(error instanceof GitScmClientError)) return
        const lookup: GitIdentityLookup = error.kind === 'transport' && error.status === 404
          ? { phase: 'unsupported' }
          : { phase: 'failed', error }
        set({ identityLookups: withKey(state.identityLookups, key, lookup) })
      } finally {
        if (identityControllers.get(key) === ctrl) identityControllers.delete(key)
      }
    })()
  }

  async function editIdentityLibrary(edit: GitIdentityEdit, revision: string, repoId: string): Promise<boolean> {
    if (disposed || state.savingIdentities || state.identityLibrary?.canManage !== true) return false
    if (state.identityLibrary.revision !== revision) throw identityConflictError()
    const ctrl = new AbortController()
    set({ savingIdentities: true })
    try {
      const value = await run(ctrl, (signal) => callGitScm<GitIdentityLibrary>(fetcher, GIT_SCM_ROUTES.identity,
        { ...edit, revision, sessionId }, signal, isIdentityLibrary), mutations)
      if (disposed || value === null) return false
      // A read issued before this edit settled must not restore the old library.
      identityLibrarySerial = identityReadSerial
      set({ identityLibrary: value })
      return true
    } catch (error) {
      if (error instanceof GitScmClientError && error.code === 'git-scm/identity-conflict') {
        loadIdentities(repoId, true)
      }
      throw error
    } finally {
      if (!disposed) set({ savingIdentities: false })
    }
  }

  function selectIdentity(repoId: string, selection: GitIdentitySelection | null): void {
    if (disposed || state.busy[repoId] === true) return
    let choice: CommitIdentityChoice | undefined
    if (selection !== null) {
      const library = state.identityLibrary
      const saved = library?.profiles.find((profile: GitSavedIdentity) => profile.id === selection.identityId)
      if (library?.revision !== selection.libraryRevision || saved === undefined || state.identityLookups[identityScopeKey(repoId)]?.phase !== 'ready') {
        setError(repoId, identityConflictError())
        return
      }
      choice = { ...selection, name: saved.name, email: saved.email }
    }
    set({
      identityChoices: withKey(state.identityChoices, identityScopeKey(repoId), choice),
      ...(state.repositoryErrors[repoId]?.code === 'git-scm/identity-conflict'
        ? { repositoryErrors: withKey(state.repositoryErrors, repoId, undefined) } : {}),
    })
  }

  function setDefaultIdentity(repoId: string, identity: GitCommitIdentity): void {
    let value: GitIdentityDefaultValue | undefined
    mutate(
      repoId,
      async (signal) => {
        value = await callGitScm<GitIdentityDefaultValue>(
          fetcher,
          GIT_SCM_ROUTES.identity,
          { sessionId, action: 'set-default', repoId, identity },
          signal,
          isIdentityDefault,
        )
        return { applied: value.identitySaved }
      },
      () => {
        if (value === undefined) return
        const scopeKey = identityScopeKey(repoId)
        if (!value.identitySaved) {
          set({ identityRecovery: { repoId, identity } })
          return
        }
        const currentChoice = state.identityChoices[scopeKey]
        const clearRedundantChoice =
          currentChoice !== undefined &&
          value.defaultIdentity !== null &&
          currentChoice.name === value.defaultIdentity.name &&
          currentChoice.email === value.defaultIdentity.email
        set({
          ...(state.identityRecovery?.repoId === repoId ? { identityRecovery: null } : {}),
          identityLookups: withKey(state.identityLookups, scopeKey, {
            phase: 'ready',
            defaultIdentity: value.defaultIdentity,
          }),
          ...(clearRedundantChoice
            ? { identityChoices: withKey(state.identityChoices, scopeKey, undefined) }
            : {}),
        })
      },
    )
  }

  function retryDefaultIdentity(repoId: string): void {
    const recovery = state.identityRecovery
    if (recovery?.repoId !== repoId) return
    let value: GitIdentityDefaultValue | undefined
    mutate(repoId, async (signal) => {
      value = await callGitScm<GitIdentityDefaultValue>(fetcher, GIT_SCM_ROUTES.identity,
        { sessionId, action: 'set-default', repoId, identity: recovery.identity }, signal, isIdentityDefault)
      return { applied: value.identitySaved }
    }, () => {
      if (value === undefined || state.identityRecovery !== recovery) return
      if (value.identitySaved) set({ identityRecovery: null })
      if (state.identityLookups[identityScopeKey(repoId)] !== undefined) loadIdentities(repoId, true)
    })
  }

  /** Record a repository's failure. */
  function setError(repoId: string, error: unknown): void {
    if (error instanceof GitScmClientError) {
      set({ repositoryErrors: withKey(state.repositoryErrors, repoId, error) })
    }
  }

  /**
   * Apply one discovery-shaped value: a `discover` result or an `init` result.
   *
   * Both routes answer with the same snapshot — `init` adds the path it created,
   * which nothing here reads — so the whole application step is shared rather
   * than duplicated: a second copy would be a second place for the selection
   * rule, the guard claim, and the watch sync to drift apart.
   * @param value - the discovery snapshot.
   * @param token - the list write's token, already claimed.
   */
  function applyDiscovery(value: GitDiscoverValue, token: number): void {
    const accepted = listGuard.claimList(
      token,
      value.repositories.map((row) => row.repoId),
    )
    // The scan's own metadata is not per-repository: the truncation flag and
    // the workspace root are the same answer whichever pass reported them, so
    // they are applied even when the guard refused every snapshot.
    const changedWorkspace = state.workspaceRoot !== '' && value.workspaceRoot !== state.workspaceRoot
    if (changedWorkspace) {
      for (const ctrl of identityControllers.values()) ctrl.abort()
      identityControllers.clear()
    }
    set({
      ...(changedWorkspace ? { identityLookups: {}, identityChoices: {}, identityRecovery: null } : {}),
      loaded: true,
      error: null,
      repositories: mergeDiscovery(state.repositories, value, accepted),
      scanTruncated: value.scanTruncated,
      workspaceRoot: value.workspaceRoot,
    })
    // The browse views read one repository. The selection follows the list
    // rather than being chosen separately: when the repository it pointed at
    // is gone, the first one takes its place, and a browse view that is
    // actually on screen is re-read for the new selection.
    const selected = state.browse.repoId
    const stillThere =
      selected !== null && state.repositories.some((row) => row.repoId === selected)
    if (!stillThere) {
      const first = state.repositories[0]
      store.selectRepository(first === undefined ? null : first.repoId)
    }
    // The watch set follows the discovered repository identities. `repoId`
    // is already workspace-relative, so no absolute path is exposed to the
    // browser or echoed over the watch carrier.
    syncWatches(new Set(state.repositories.map((row) => row.repoId)))
  }

  /**
   * Initialize a Git repository in the Session workspace.
   *
   * Refused up front when a repository is already known: the Host refuses that
   * case too, and a request whose answer is already in hand is a round trip and
   * an error banner for nothing. The Host resolves the workspace from the Session;
   * the optional confirmed identity adds a name and email, never a client path.
   *
   * The pass takes the list guard's next token, so an `init` racing a discovery
   * cannot leave the panel showing the list that lost.
   */
  function initRepository(identity?: GitCommitIdentity): void {
    if (disposed) return
    if (state.initializing) return
    if (state.repositories.length > 0) return
    // An `init` answers with the whole list, so a discovery already in flight is
    // superseded by it; letting both land would be two writers for one list.
    discoverController?.abort()
    discoverController = null
    const token = listGuard.begin()
    const ctrl = new AbortController()
    set({ initializing: true, error: null })
    void (async () => {
      try {
        const value = await run<GitInitValue | GitInitWithIdentityValue>(ctrl, (signal) => identity === undefined
          ? callGitScm<GitInitValue>(fetcher, GIT_SCM_ROUTES.init, requestBody(sessionId), signal)
          : callGitScm<GitInitWithIdentityValue>(fetcher, GIT_SCM_ROUTES.initWithIdentity, { sessionId, identity }, signal),
        mutations)
        if (value === null || disposed || ctrl.signal.aborted) return
        applyDiscovery(value, token)
        const needsRetry = identity !== undefined && (!('identitySaved' in value) || value.identitySaved !== true) &&
          value.repositories.some((row) => row.repoId === '.')
        set({ initializing: false, identityRecovery: needsRetry ? { repoId: '.', identity } : null })
      } catch (error) {
        if (disposed) return
        set({
          initializing: false,
          error: error instanceof GitScmClientError ? error : null,
        })
      } finally {
        // The flag is cleared on every path, including the abort path that
        // returns before either `set` above: a panel that unmounted mid-init and
        // remounted must not come back showing a button that can never be
        // pressed again.
        if (!disposed && state.initializing) set({ initializing: false })
      }
    })()
  }

  /** Load the repository list. */
  function discover(): void {
    if (disposed) return
    // A second pass replaces the first rather than stacking: the older one's
    // result is superseded by definition, so there is nothing to learn from it.
    discoverController?.abort()
    const token = listGuard.begin()
    const ctrl = new AbortController()
    discoverController = ctrl
    set({ discovering: true, error: null })
    void (async () => {
      try {
        let value: GitDiscoverValue
        try {
          const result = await run(
            ctrl,
            (signal) =>
              callGitScm<GitDiscoverValue>(fetcher, GIT_SCM_ROUTES.discover, requestBody(sessionId), signal),
            reads,
          )
          if (result === null || disposed) return
          value = result
        } catch (error) {
          if (disposed) return
          set({
            discovering: false,
            error: error instanceof GitScmClientError ? error : null,
          })
          return
        }
        if (disposed) return
        set({ discovering: false })
        applyDiscovery(value, token)
      } finally {
        // Only the newest pass owns the flag: an older pass finishing later must
        // not clear a newer pass's spinner.
        if (discoverController === ctrl) {
          discoverController = null
          if (!disposed && state.discovering) set({ discovering: false })
        }
      }
    })()
  }

  /** Re-read one repository, for the fallback after a mutation with no snapshot. */
  function refreshRepository(repoId: string): void {
    if (disposed) return
    const token = listGuard.begin()
    const ctrl = new AbortController()
    void (async () => {
      try {
        const value = await run(
          ctrl,
          (signal) =>
            callGitScm<GitRepositorySnapshot>(
              fetcher,
              GIT_SCM_ROUTES.refresh,
              requestBody(sessionId, { repoId }),
              signal,
            ),
          reads,
        )
        if (value === null || disposed) return
        if (!listGuard.claimRepo(token, value.repoId)) return
        set({
          repositories: replaceRepository(state.repositories, value),
          repositoryErrors: withKey(state.repositoryErrors, repoId, undefined),
        })
      } catch (error) {
        if (disposed) return
        setError(repoId, error)
      }
    })()
  }

  /**
   * Apply one mutation's result to its repository.
   * @param repoId - the repository the mutation named.
   * @param token - the mutation's ordering token.
   * @param value - what the Host produced.
   */
  function applyMutation(repoId: string, token: number, value: GitMutationValue): void {
    const snapshot = value.repository
    if (snapshot === undefined) {
      // The contract allows a mutation to carry no snapshot. Re-read rather than
      // guess; the barrier the mutation just raised means the re-read wins over
      // any read that started before it.
      listGuard.claimMutation(token, repoId)
      refreshRepository(repoId)
      return
    }
    if (!listGuard.claimMutation(token, snapshot.repoId)) return
    set({
      repositories: replaceRepository(state.repositories, snapshot),
      repositoryErrors: withKey(state.repositoryErrors, repoId, undefined),
      // The revert-conflict flag describes the repository being browsed, so it
      // is cleared only when the mutation's own refreshed snapshot is the
      // browsed one and shows no conflicts left — the one signal that a human
      // actually resolved the conflict (committed the resolution or reset it
      // away). A mere history re-read deliberately does not clear it, and a
      // mutation in another repository must not either. This runs before
      // `onSuccess` inside `mutate`, so a clean revert clears here and the
      // success handler re-clears it, while a conflicting revert still shows
      // conflicts here and the success handler sets the flag true.
      ...(snapshot.repoId === state.browse.repoId && snapshot.counts.conflicted === 0
        ? { browse: { ...state.browse, revertConflict: false } }
        : {}),
    })
  }

  /**
   * Run one mutation, admitted only when the repository has none in flight.
   * @param repoId - the repository.
   * @param send - the request, given its signal.
   * @param onSuccess - extra work after the snapshot is applied. It receives the
   * route's own value, because a route's value can carry fields beyond
   * {@link GitMutationValue} that only the snapshot merge cannot express — a
   * revert's conflict flag, for instance. Existing callers that want nothing
   * from it simply take no parameter.
   */
  function cancelCommitGeneration(repoId: string): void {
    commitControllers.get(repoId)?.abort()
    commitControllers.delete(repoId)
    if (state.commitGenerations[repoId]) set({ commitGenerations: withKey(state.commitGenerations, repoId, undefined) })
  }

  function loadCommitGeneration(repoId: string, language: 'zh' | 'en'): void {
    if (disposed || state.busy[repoId] || commitControllers.has(repoId)) return
    const snapshot = state.repositories.find((row) => row.repoId === repoId)
    if (!snapshot?.changes.length) return
    cancelCommitGeneration(repoId)
    const ctrl = new AbortController()
    commitControllers.set(repoId, ctrl)
    reads.add(ctrl)
    set({ commitGenerations: withKey(state.commitGenerations, repoId, { phase: 'loading' }) })
    void (async () => {
      try {
        const value = await callGitScm<GitGenerateCommitMessageValue>(fetcher, GIT_SCM_ROUTES.generateCommitMessage,
          requestBody(sessionId, { repoId, language }), ctrl.signal, (candidate): candidate is GitGenerateCommitMessageValue => {
            if (!isRecord(candidate)) return false
            return typeof candidate['title'] === 'string' && candidate['title'].trim() !== '' &&
              !/[\r\n\u0000-\u001f\u007f\u2028\u2029]/.test(candidate['title']) &&
              typeof candidate['body'] === 'string' && !candidate['body'].includes('\0') && typeof candidate['truncated'] === 'boolean'
          })
        if (disposed || ctrl.signal.aborted || commitControllers.get(repoId) !== ctrl) return
        const title = state.drafts[repoId] ?? ''
        const body = state.draftBodies[repoId] ?? ''
        if (title.trim() || body.trim()) {
          set({ commitGenerations: withKey(state.commitGenerations, repoId, { phase: 'confirm', value, expectedTitle: title, expectedBody: body }) })
        } else {
          set({ drafts: withKey(state.drafts, repoId, value.title), draftBodies: withKey(state.draftBodies, repoId, value.body),
            commitGenerations: withKey(state.commitGenerations, repoId, { phase: 'ready', value }) })
        }
      } catch (error) {
        if (disposed || ctrl.signal.aborted || commitControllers.get(repoId) !== ctrl || isAbortError(error)) return
        const failure = error instanceof GitScmClientError ? error : new GitScmClientError({ kind: 'failure', code: 'git-scm/ai-failed', message: '' })
        set({ commitGenerations: withKey(state.commitGenerations, repoId, { phase: 'failed', error: failure }) })
      } finally {
        reads.delete(ctrl)
        if (commitControllers.get(repoId) === ctrl) commitControllers.delete(repoId)
      }
    })()
  }

  function mutate(
    repoId: string,
    send: (signal: AbortSignal) => Promise<GitMutationValue>,
    onSuccess?: (value: GitMutationValue) => void,
    onFailure?: (error: GitScmClientError) => void,
    remote = false,
  ): void {
    if (disposed || state.busy[repoId] === true) return
    cancelCommitGeneration(repoId)
    const token = listGuard.begin()
    const ctrl = new AbortController()
    // The stale failure is cleared here, after admission, rather than by each
    // caller: a mutation that is refused for being a duplicate must not wipe the
    // error the user is still reading.
    set({
      busy: withKey(state.busy, repoId, true),
      repositoryErrors: withKey(state.repositoryErrors, repoId, undefined),
      remoteOperations: withKey(state.remoteOperations, repoId, remote ? { phase: 'running' } : undefined),
    })
    void (async () => {
      let failure: GitScmClientError | undefined
      try {
        const value = await run(ctrl, send, mutations)
        if (value === null || disposed) return
        applyMutation(repoId, token, value)
        onSuccess?.(value)
      } catch (error) {
        if (disposed) return
        setError(repoId, error)
        if (error instanceof GitScmClientError) onFailure?.(error)
        if (remote) failure = error instanceof GitScmClientError
          ? error
          : new GitScmClientError({ kind: 'unrecognized', message: 'The remote operation failed.' })
      } finally {
        if (!disposed) {
          set({
            busy: withKey(state.busy, repoId, undefined),
            ...(remote
              ? {
                  remoteOperations: withKey(
                    state.remoteOperations,
                    repoId,
                    failure === undefined ? undefined : { phase: 'failed', error: failure },
                  ),
                }
              : {}),
          })
          if (state.browse.outputOpen === true && state.browse.repoId === repoId) {
            loadOutput(repoId)
          }
        }
      }
    })()
  }

  function mutateRemote(repoId: string, send: (signal: AbortSignal) => Promise<GitMutationValue>): void {
    mutate(repoId, send, undefined, undefined, true)
  }

  /**
   * Read one path's diff into the panel, from either source.
   *
   * The two sources are the working tree (`area`) and one commit. They share the
   * panel, the generation token, and the controller on purpose: only one diff is
   * ever on screen, so opening a commit diff must cancel a working-tree read the
   * same way opening a second file does — and the generation is what makes a late
   * response from either source refuse itself instead of replacing the newer
   * selection.
   *
   * The working-tree body is unchanged, field for field: it is what the Host's
   * `diff` route takes, and the two request shapes are deliberately not merged
   * into one because the commit route has no `area` and would refuse the field.
   * @param source - which read this is, and the fields it needs.
   */
  function loadDiff(source: DiffSource): void {
    if (disposed) return
    diffController?.abort()
    const token = diffGeneration.begin()
    const ctrl = new AbortController()
    diffController = ctrl
    const { repoId, path } = source
    const area = source.kind === 'area' ? source.area : null
    const commit = source.kind === 'commit' ? source.commit : null
    // The commit's file list is copied out of the browse cache *now*, while the
    // selection still names the repository that produced it. See
    // {@link GitScmDiffState.commitFiles} for why the snapshot rather than a
    // render-time read: the cache is dropped on a repository switch and this
    // panel is not.
    const commitFiles: readonly GitCommitFileEntry[] =
      source.kind === 'commit' ? (state.browse.commitFiles[source.commit]?.files ?? []) : []
    // The two request bodies are built from the narrowed source rather than from
    // the nullable locals, so the working-tree body keeps exactly the three fields
    // the `diff` route has always taken and the commit body carries no `area`.
    const send =
      source.kind === 'area'
        ? (signal: AbortSignal): Promise<GitDiffValue | GitCommitDiffValue> =>
            callGitScm<GitDiffValue>(
              fetcher,
              GIT_SCM_ROUTES.diff,
              requestBody(sessionId, { repoId, path, area: source.area }),
              signal,
            )
        : (signal: AbortSignal): Promise<GitDiffValue | GitCommitDiffValue> =>
            callGitScm<GitCommitDiffValue>(
              fetcher,
              GIT_SCM_ROUTES.commitDiff,
              requestBody(sessionId, { repoId, commit: source.commit, path }),
              signal,
            )
    set({ diff: { repoId, path, area, commit, commitFiles, phase: 'loading', value: null, error: null } })
    void (async () => {
      try {
        const value = await run(ctrl, send, reads)
        if (value === null || disposed || !diffGeneration.isCurrent(token)) return
        set({ diff: { repoId, path, area, commit, commitFiles, phase: 'ready', value, error: null } })
      } catch (error) {
        if (disposed || !diffGeneration.isCurrent(token)) return
        set({
          diff: {
            repoId,
            path,
            area,
            commit,
            commitFiles,
            phase: 'failed',
            value: null,
            error: error instanceof GitScmClientError ? error : null,
          },
        })
      } finally {
        if (diffController === ctrl) diffController = null
      }
    })()
  }

  /**
   * Step the open working-tree/staged diff panel to the next changed file (or
   * close it back to the change list) when a mutation acts on the open path.
   */
  function advanceDiffIfAffected(
    repoId: string,
    paths: readonly string[],
    previousChanges: readonly GitChangeEntry[],
    activeDiff: GitScmDiffState | null,
  ): void {
    if (
      activeDiff === null ||
      state.diff !== activeDiff ||
      activeDiff.commit !== null ||
      activeDiff.repoId !== repoId ||
      activeDiff.area === null ||
      !paths.includes(activeDiff.path)
    ) {
      return
    }
    const updated = state.repositories.find((row) => row.repoId === repoId)
    if (updated === undefined) {
      store.closeDiff()
      return
    }
    const next = nextDiffNeighbor(
      previousChanges,
      updated.changes,
      activeDiff.path,
      activeDiff.area,
    )
    if (next === null) {
      store.closeDiff()
      return
    }
    store.openDiff(repoId, next.path, next.area)
  }

  /**
   * Read one commit's changed files, once per hash.
   *
   * Single-flight *and* cached, keyed by commit hash: a commit's file list cannot
   * change, so a second read of the same hash can only be a duplicate request.
   * `loading` counts as satisfied for the same reason — the answer is already on
   * its way — while `failed` deliberately does not, because that is what lets
   * {@link retryCommitFiles} re-issue it.
   *
   * A read is registered in {@link reads} like every other, so unmounting aborts
   * it; the hash's own entry in {@link commitFileControllers} is what `abort`
   * reads to return that hash to `idle` rather than leaving it spinning.
   *
   * There is deliberately no generation guard here, unlike the history, refs, and
   * output reads. Those three answer for *one* view, so a newer read always
   * supersedes an older one; these are keyed by hash, so two open commits are two
   * independent answers and a shared token would let the second expand silently
   * discard the first. What can still invalidate a read is the selection moving to
   * another repository, and that is checked against `browse.repoId` directly —
   * which is also what `selectRepository` uses to retire these reads.
   * @param repoId - the repository the commit is in.
   * @param hash - the commit to describe.
   */
  function loadCommitFiles(repoId: string, hash: string): void {
    if (disposed) return
    const held = state.browse.commitFiles[hash]
    if (held !== undefined && (held.phase === 'loading' || held.phase === 'ready')) {
      commitFileOrder.delete(hash)
      commitFileOrder.add(hash)
      return
    }
    const ctrl = new AbortController()
    commitFileControllers.set(hash, ctrl)
    setCommitFiles(hash, { phase: 'loading', files: held?.files ?? [], error: null })
    void (async () => {
      try {
        const value = await run(
          ctrl,
          (signal) =>
            callGitScm<GitCommitFilesValue>(
              fetcher,
              GIT_SCM_ROUTES.commitFiles,
              requestBody(sessionId, { repoId, commit: hash }),
              signal,
              isCommitFilesValue,
            ),
          reads,
        )
        // An abort returns `null`: the panel is going away or the entry was
        // dropped, so the state is left exactly as the caller set it.
        if (value === null || disposed) return
        // The selection may have moved to another repository while this was in
        // flight, and a file list is scoped to one repository's history.
        if (state.browse.repoId !== repoId) return
        setCommitFiles(hash, { phase: 'ready', files: value.files, error: null })
      } catch (error) {
        if (disposed) return
        if (state.browse.repoId !== repoId) return
        setCommitFiles(hash, {
          phase: 'failed',
          files: [],
          error: error instanceof GitScmClientError ? error : null,
        })
      } finally {
        if (commitFileControllers.get(hash) === ctrl) commitFileControllers.delete(hash)
      }
    })()
  }

  /**
   * Replace one commit's file listing with LRU eviction above {@link COMMIT_FILES_MAX_ENTRIES}.
   * @param hash - the commit.
   * @param next - the listing to publish.
   */
  function setCommitFiles(hash: string, next: GitCommitFilesState): void {
    commitFileOrder.delete(hash)
    commitFileOrder.add(hash)
    const updated: Record<string, GitCommitFilesState> = { ...state.browse.commitFiles, [hash]: next }
    if (commitFileOrder.size > COMMIT_FILES_MAX_ENTRIES) {
      for (const candidate of commitFileOrder) {
        if (commitFileOrder.size <= COMMIT_FILES_MAX_ENTRIES) break
        if (candidate === hash || commitFileControllers.has(candidate)) continue
        delete updated[candidate]
        commitFileOrder.delete(candidate)
      }
    }
    setBrowse({ commitFiles: updated })
  }

  /**
   * Read one path's content at one revision, once per key.
   *
   * Single-flight and cached for the same reason {@link loadCommitFiles} is: a
   * revision's content is a pure function of `(rev, path)` and cannot change, so
   * `loading` and `ready` both count as satisfied. Unlike a commit's file list
   * there is no generation guard and no selection check to make — the key names
   * both the revision and the path, so a read can only describe itself, and a
   * response that lands after the panel moved to another gap is still the correct
   * answer for the key it was stored under.
   *
   * The failure path is recorded rather than retried, and the entry is left that
   * way on purpose: the renderer draws a disabled failure chip for it, so nothing
   * would ever ask again. This is the documented "self-contained, fail visibly"
   * behaviour of the gap feature, not an oversight.
   * @param repoId - the repository.
   * @param rev - the revision to read at.
   * @param path - repository-relative path.
   */
  function loadShowFile(repoId: string, rev: string, path: string): void {
    if (disposed) return
    const key = showFileKey(rev, path)
    const held = state.showFiles[key]
    if (held !== undefined && (held.phase === 'loading' || held.phase === 'ready')) {
      showFileOrder.delete(key)
      showFileOrder.add(key)
      return
    }
    const ctrl = new AbortController()
    showFileControllers.set(key, ctrl)
    setShowFile(key, { phase: 'loading', value: null, error: null })
    void (async () => {
      try {
        const value = await run(
          ctrl,
          (signal) =>
            callGitScm<GitShowFileValue>(
              fetcher,
              GIT_SCM_ROUTES.showFile,
              requestBody(sessionId, { repoId, rev, path }),
              signal,
              isShowFileValue,
            ),
          reads,
        )
        // An abort returns `null`: the panel is going away, so the state is left
        // exactly as the caller set it for `abort` to reset.
        if (value === null || disposed) return
        setShowFile(key, { phase: 'ready', value, error: null })
      } catch (error) {
        if (disposed) return
        setShowFile(key, {
          phase: 'failed',
          value: null,
          error: error instanceof GitScmClientError ? error : null,
        })
      } finally {
        if (showFileControllers.get(key) === ctrl) showFileControllers.delete(key)
      }
    })()
  }

  /**
   * Replace one key of the show-file cache with LRU eviction bounded by
   * {@link SHOW_FILES_MAX_ENTRIES} and {@link SHOW_FILES_MAX_BYTES}.
   * @param key - the {@link showFileKey} to write.
   * @param next - the entry to publish.
   */
  function setShowFile(key: string, next: GitShowFileState): void {
    showFileOrder.delete(key)
    showFileOrder.add(key)
    const updated: Record<string, GitShowFileState> = { ...state.showFiles, [key]: next }
    let totalBytes = 0
    for (const entry of Object.values(updated)) {
      totalBytes += entry.value?.text.length ?? 0
    }
    if (showFileOrder.size > SHOW_FILES_MAX_ENTRIES || totalBytes > SHOW_FILES_MAX_BYTES) {
      for (const candidate of showFileOrder) {
        if (showFileOrder.size <= SHOW_FILES_MAX_ENTRIES && totalBytes <= SHOW_FILES_MAX_BYTES) break
        if (candidate === key || showFileControllers.has(candidate)) continue
        const evicted = updated[candidate]
        if (evicted !== undefined) {
          totalBytes -= evicted.value?.text.length ?? 0
          delete updated[candidate]
        }
        showFileOrder.delete(candidate)
      }
    }
    set({ showFiles: updated })
  }

  /**
   * Read the history, replacing whatever the view holds.
   *
   * The page's `skip` is the count of commits the view already holds, so the same
   * function serves the first read and a "load more" — and the view is what
   * decides which of the two it is asking for.
   * @param repoId - the repository.
   * @param filters - the ordering and filters to read with.
   * @param append - whether the page extends the current list instead of replacing it.
   */
  function loadHistory(repoId: string, filters: GitHistoryFilters, append: boolean): void {
    if (disposed) return
    const previous = state.browse
    const skip = append ? previous.historyNextSkip : 0
    if (skip === null || (append && previous.historyPhase === 'loading')) return
    const query = buildHistoryQuery(filters, skip)
    historyController.current?.abort()
    const token = historyGeneration.begin()
    const ctrl = new AbortController()
    historyController.current = ctrl
    setBrowse({ historyPhase: 'loading', historyError: null, ...(append ? {} : { historyNextSkip: null, historyTruncated: false }) })
    void (async () => {
      try {
        const value = await run(
          ctrl,
          (signal) =>
            callGitScm<GitLogValue>(
              fetcher,
              GIT_SCM_ROUTES.log,
              requestBody(sessionId, {
                repoId,
                limit: query.limit,
                skip: query.skip,
                sort: query.sort,
                direction: query.direction,
                search: query.search,
                author: query.author,
                branch: query.branch,
              }),
              signal,
              isLogValue,
            ),
          reads,
        )
        if (value === null || disposed || !historyGeneration.isCurrent(token)) return
        const held = state.browse
        if (held.repoId !== repoId) return
        // Older Hosts filter after paging; a truncated filtered page consumed a full batch.
        const legacyEnd = skip + (query.search || query.author || value.commits.length === 0 ? query.limit : value.commits.length)
        const next = value.nextSkip === undefined
          ? (canLoadMore(value.truncated, legacyEnd, GIT_SCM_LOG_LIMITS.maxCount) ? legacyEnd : null)
          : value.nextSkip
        setBrowse({
          historyPhase: 'ready',
          historyError: null,
          // A page is merged into whatever is held rather than replacing it, so a
          // commit created between two reads — which shifts the Host's position
          // based `skip` — cannot produce two rows under one key.
          commits: append ? appendPage(held.commits, value) : value.commits,
          historyTruncated: value.truncated,
          historyNextSkip: next !== null && next > skip && next < GIT_SCM_LOG_LIMITS.maxCount ? next : null,
        })
      } catch (error) {
        if (disposed || !historyGeneration.isCurrent(token)) return
        setBrowse({
          historyPhase: 'failed',
          historyError: error instanceof GitScmClientError ? error : null,
        })
      } finally {
        if (historyController.current === ctrl) historyController.current = null
      }
    })()
  }

  /** Read the refs: branches, remote-tracking branches, tags, and remotes. */
  function loadRefs(repoId: string): void {
    if (disposed) return
    refsController.current?.abort()
    const token = refsGeneration.begin()
    const ctrl = new AbortController()
    refsController.current = ctrl
    setBrowse({ refsPhase: 'loading', refsError: null })
    void (async () => {
      try {
        const value = await run(
          ctrl,
          (signal) =>
            callGitScm<GitRefsValue>(
              fetcher,
              GIT_SCM_ROUTES.refs,
              requestBody(sessionId, { repoId }),
              signal,
              isRefsValue,
            ),
          reads,
        )
        if (value === null || disposed || !refsGeneration.isCurrent(token)) return
        if (state.browse.repoId !== repoId) return
        setBrowse({ refsPhase: 'ready', refs: value, refsError: null })
      } catch (error) {
        if (disposed || !refsGeneration.isCurrent(token)) return
        setBrowse({
          refsPhase: 'failed',
          refsError: error instanceof GitScmClientError ? error : null,
        })
      } finally {
        if (refsController.current === ctrl) refsController.current = null
      }
    })()
  }

  /** Read the Host's ring of recent git invocations. */
  function loadOutput(repoId: string): void {
    if (disposed) return
    outputController.current?.abort()
    const token = outputGeneration.begin()
    const ctrl = new AbortController()
    outputController.current = ctrl
    setBrowse({
      outputPhase: 'loading',
      outputError: null,
      // Cleared when the read *starts*, not when it resolves: the ring the key
      // names is rewritten by every git command, so once a fresh read is in
      // flight the old key no longer names anything the user expanded.
      openOutputEntry: null,
    })
    void (async () => {
      try {
        const value = await run(
          ctrl,
          (signal) =>
            callGitScm<GitOutputValue>(
              fetcher,
              GIT_SCM_ROUTES.output,
              requestBody(sessionId, { repoId }),
              signal,
              isOutputValue,
            ),
          reads,
        )
        if (value === null || disposed || !outputGeneration.isCurrent(token)) return
        if (state.browse.repoId !== repoId) return
        setBrowse({
          outputPhase: 'ready',
          output: value.entries,
          outputError: null,
        })
      } catch (error) {
        if (disposed || !outputGeneration.isCurrent(token)) return
        setBrowse({
          outputPhase: 'failed',
          outputError: error instanceof GitScmClientError ? error : null,
        })
      } finally {
        if (outputController.current === ctrl) outputController.current = null
      }
    })()
  }

  /**
   * Start the read a view needs, unless it is already loaded or in flight.
   * @param view - the view being shown.
   * @param repoId - the repository it reads.
   */
  function ensureLoaded(view: GitScmViewId, repoId: string | null): void {
    if (repoId === null) return
    const browse = state.browse
    if (view === 'history' && (browse.historyPhase === 'idle' || browse.historyPhase === 'failed')) {
      loadHistory(repoId, browse.filters, false)
    }
    // The refs view also feeds the history view's branch filter, so it is read
    // the first time either view is opened. Not an `else`: the history view needs
    // both, and the two reads are independent.
    if (
      (view === 'refs' || view === 'history') &&
      (browse.refsPhase === 'idle' || browse.refsPhase === 'failed')
    ) {
      loadRefs(repoId)
    }
    if (
      (view === 'output' || browse.outputOpen === true) &&
      (browse.outputPhase === 'idle' || browse.outputPhase === 'failed')
    ) {
      loadOutput(repoId)
    }
    // The stash list feeds the refs view's stash disclosure, so it is read the
    // first time the refs view is opened. Cheap when the repository has none.
    if (view === 'refs' && (browse.stashPhase === 'idle' || browse.stashPhase === 'failed')) {
      loadStash(repoId)
    }
  }

  /**
   * Read the selected repository's stash list.
   * @param repoId - the repository.
   */
  function loadStash(repoId: string): void {
    if (disposed) return
    stashController.current?.abort()
    const token = stashGeneration.begin()
    const ctrl = new AbortController()
    stashController.current = ctrl
    setBrowse({ stashPhase: 'loading', stashError: null })
    void (async () => {
      try {
        const value = await run(
          ctrl,
          (signal) =>
            callGitScm<GitStashListValue>(
              fetcher,
              GIT_SCM_ROUTES.stashList,
              requestBody(sessionId, { repoId }),
              signal,
              isStashListValue,
            ),
          reads,
        )
        if (value === null || disposed || !stashGeneration.isCurrent(token)) return
        if (state.browse.repoId !== repoId) return
        setBrowse({ stashPhase: 'ready', stashes: value.entries, stashError: null })
      } catch (error) {
        if (disposed || !stashGeneration.isCurrent(token)) return
        setBrowse({
          stashPhase: 'failed',
          stashError: error instanceof GitScmClientError ? error : null,
        })
      } finally {
        if (stashController.current === ctrl) stashController.current = null
      }
    })()
  }

  /**
   * Cancel every read in flight without discarding state, and without touching a
   * mutation.
   *
   * This is what unmounting the panel does. A read's result has nowhere to go —
   * nothing is displaying it — so cancelling it is free. A mutation is different:
   * the Host may already have staged or committed, and abandoning the request
   * would leave the user with no way to learn what happened. Mutations therefore
   * run to completion, and the store keeps their result for the next mount. The
   * drafts and collapse state also survive, because they belong to the tab record,
   * which has not ended.
   */
  function abort(): void {
    for (const repoId of Object.keys(state.commitGenerations)) cancelCommitGeneration(repoId)
    // The timer is *paused*, not stopped: an unmounted panel must not wake up to
    // issue a read, but the interval the user chose has to outlive the unmount,
    // because the store does — `acquireStore` hands the same one back to the
    // next mount. A terminal stop here would leave the panel permanently
    // un-refreshed, and re-picking the interval in the menu could not revive it
    // either, since `arm` refuses a stopped timer. Only {@link dispose} ends it.
    refreshTimer.pause()
    diffGeneration.invalidate()
    historyGeneration.invalidate()
    refsGeneration.invalidate()
    outputGeneration.invalidate()
    // The stash read is a browse read like the other three, so it is retired
    // here too. Leaving it out left `stashPhase` on `loading` forever after an
    // unmount, and `ensureLoaded` only re-reads a phase that is `idle` or
    // `failed` — so the refs view's stash section would spin for good.
    stashGeneration.invalidate()
    for (const ctrl of reads) ctrl.abort()
    reads.clear()
    if (identityControllers.size > 0) {
      identityControllers.clear()
      set({ identityLookups: Object.fromEntries(Object.entries(state.identityLookups).filter(([, lookup]) => lookup.phase !== 'loading')) })
    }
    diffController = null
    discoverController = null
    historyController.current = null
    refsController.current = null
    outputController.current = null
    stashController.current = null
    // Every commit-files read was in `reads` and has just been aborted, so the
    // map holds only dead controllers. Clearing it is what lets the next mount
    // issue those reads again.
    commitFileControllers.clear()
    // The show-file reads are reset the same way and for the same reason, per
    // key: an entry left on `loading` would never be re-read, because the gap
    // chip only asks for a key that is absent or `idle`. A `ready` answer is kept
    // — a revision's content cannot change — so expanding the gap again after a
    // remount serves it without a round trip.
    const showFiles: Record<string, GitShowFileState> = { ...state.showFiles }
    let showFilesChanged = false
    for (const [key, entry] of Object.entries(state.showFiles)) {
      if (entry.phase !== 'loading') continue
      showFiles[key] = { phase: 'idle', value: null, error: null }
      showFilesChanged = true
    }
    if (showFilesChanged) set({ showFiles })
    if (state.discovering) set({ discovering: false })
    const browse = state.browse
    // A read that was cancelled is neither in flight nor finished, so it is
    // returned to `idle`: that is what makes `start` on the next mount issue it
    // again instead of leaving the view stuck on a spinner that will never clear.
    // Mutable on purpose: `Partial<GitBrowseState>` would inherit the state's
    // own `readonly` on every field, and a patch is built by assignment.
    const patch: {
      historyPhase?: GitBrowseState['historyPhase']
      refsPhase?: GitBrowseState['refsPhase']
      outputPhase?: GitBrowseState['outputPhase']
      stashPhase?: GitBrowseState['stashPhase']
      commitFiles?: GitBrowseState['commitFiles']
    } = {}
    if (browse.historyPhase === 'loading') patch.historyPhase = 'idle'
    if (browse.refsPhase === 'loading') patch.refsPhase = 'idle'
    if (browse.outputPhase === 'loading') patch.outputPhase = 'idle'
    if (browse.stashPhase === 'loading') patch.stashPhase = 'idle'
    // The commit-files reads are reset the same way and for the same reason, but
    // per hash rather than as one phase: a listing left on `loading` would never
    // be re-read, because expanding a commit only reads a hash that is missing or
    // `idle`/`failed`. A `ready` listing is kept — the commit is immutable, so the
    // next mount can show it without a round trip.
    const commitFiles: Record<string, GitCommitFilesState> = { ...browse.commitFiles }
    let commitFilesChanged = false
    for (const [hash, entry] of Object.entries(browse.commitFiles)) {
      if (entry.phase !== 'loading') continue
      commitFiles[hash] = { phase: 'idle', files: entry.files, error: null }
      commitFilesChanged = true
    }
    if (commitFilesChanged) patch.commitFiles = commitFiles
    if (
      patch.historyPhase !== undefined ||
      patch.refsPhase !== undefined ||
      patch.outputPhase !== undefined ||
      patch.stashPhase !== undefined ||
      patch.commitFiles !== undefined
    ) {
      setBrowse(patch)
    }
    // The panel is not displaying results, so the live watches have no value
    // while it is away; the remount's `start` re-discovers, which re-syncs them.
    stopWatches()
  }

  /** Release everything, once. */
  function dispose(): void {
    if (disposed) return
    disposed = true
    options.signal?.removeEventListener('abort', dispose)
    // Listeners are dropped before anything is aborted, so a cancellation cannot
    // notify a component that is already going away.
    listeners.clear()
    abort()
    for (const ctrl of mutations) ctrl.abort()
    mutations.clear()
    showFileOrder.clear()
    commitFileOrder.clear()
    set({ remoteOperations: {} })
    stopWatches()
    debouncer.dispose()
    // `stopWatches` already cleared the rebuild timers; this is the belt that
    // guarantees nothing scheduled keeps the process alive after the store is
    // gone, even if a timer was armed outside a watch task.
    clearAllWatchRebuilds()
    // `abort` only paused the refresh timer; this is the one place it is ended
    // for good, and the belt for a path that reaches `dispose` without `abort`.
    refreshTimer.stop()
  }

  const store: GitScmStore = {
    getSnapshot() {
      return state
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start() {
      // Resumed ahead of the guards below, because this is the mount entry point
      // and the one place a remount is certain to pass through. Harmless on a
      // first mount: an armed timer with a fire already pending is left alone,
      // and one that was never paused has no deadline to catch up on. A pause
      // that outlasted the interval does fire a tick from inside `resume`; that
      // tick sets `discovering`, so the guard below declines to discover a
      // second time rather than racing it.
      refreshTimer.resume()
      // Idempotent for the mounted lifetime but not for the store's: a mount
      // after an unmount that cancelled the first pass must retry, or the panel
      // would sit on "loading" forever.
      if (disposed || state.loaded || state.discovering) return
      discover()
    },
    refresh() {
      discover()
    },
    initRepository,
    loadIdentities,
    selectIdentity,
    editIdentityLibrary,
    setDefaultIdentity,
    retryDefaultIdentity,
    refreshBrowse() {
      // A refresh is the user asking for the truth again, so every browse view
      // already on screen is re-read rather than only the one being displayed:
      // the history's branch filter offers the refs, and a stale ref list would
      // offer a branch that no longer exists.
      const repoId = state.browse.repoId
      if (repoId === null) return
      const browse = state.browse
      if (browse.view === 'history') loadHistory(repoId, browse.filters, false)
      if (browse.view === 'refs') {
        loadRefs(repoId)
        // The refs view also shows the stash, and `loadRefs` does not read it: an
        // explicit refresh must not leave the stash disclosure showing entries
        // the user has since popped elsewhere.
        loadStash(repoId)
      }
      if (browse.view === 'output' || browse.outputOpen === true) loadOutput(repoId)
    },
    isRepositoryExpanded(repoId) {
      return state.collapsedRepositories[repoId] !== true
    },
    isGroupExpanded(repoId, group) {
      return state.collapsedGroups[groupKey(repoId, group)] !== true
    },
    draftOf(repoId) {
      return state.drafts[repoId] ?? ''
    },
    bodyOf(repoId) {
      return state.draftBodies[repoId] ?? ''
    },
    setBody(repoId, body) {
      if (state.commitGenerations[repoId]?.phase === 'confirm') cancelCommitGeneration(repoId)
      set({ draftBodies: withKey(state.draftBodies, repoId, body === '' ? undefined : body) })
    },
    generateCommitMessage(repoId, language) {
      loadCommitGeneration(repoId, language)
    },
    cancelCommitGeneration,
    acceptCommitGeneration(repoId) {
      const pending = state.commitGenerations[repoId]
      if (pending?.phase !== 'confirm' || !pending.value) return
      if (pending.expectedTitle !== (state.drafts[repoId] ?? '') || pending.expectedBody !== (state.draftBodies[repoId] ?? '')) {
        cancelCommitGeneration(repoId)
        return
      }
      const value = pending.value
      set({ drafts: withKey(state.drafts, repoId, value.title), draftBodies: withKey(state.draftBodies, repoId, value.body),
        commitGenerations: withKey(state.commitGenerations, repoId, { phase: 'ready', value }) })
    },
    isBusy(repoId) {
      return state.busy[repoId] === true
    },
    errorOf(repoId) {
      return state.repositoryErrors[repoId] ?? null
    },
    errorDisplayOf(repoId) {
      const error = state.repositoryErrors[repoId]
      return error === undefined ? null : describeError(error)
    },
    toggleRepository(repoId) {
      const collapsed = state.collapsedRepositories[repoId] === true
      set({ collapsedRepositories: withKey(state.collapsedRepositories, repoId, collapsed ? undefined : true) })
    },
    toggleGroup(repoId, group) {
      const key = groupKey(repoId, group)
      const collapsed = state.collapsedGroups[key] === true
      set({ collapsedGroups: withKey(state.collapsedGroups, key, collapsed ? undefined : true) })
    },
    setChangeListing(listing) {
      if ((state.changeListing ?? 'list') === listing) return
      set({ changeListing: listing })
    },
    toggleChangeDir(repoId, group, dirPath) {
      const key = changeDirKey(repoId, group, dirPath)
      const current = state.collapsedChangeDirs ?? {}
      const collapsed = current[key] === true
      set({ collapsedChangeDirs: withKey(current, key, collapsed ? undefined : true) })
    },
    toggleDiffWordWrap() {
      set({ diffWordWrap: !(state.diffWordWrap === true) })
    },
    setAllExpanded(expanded) {
      if (expanded) {
        set({ collapsedRepositories: {}, collapsedGroups: {}, collapsedChangeDirs: {} })
        return
      }
      const repositories: Record<string, boolean> = {}
      const groups: Record<string, boolean> = {}
      for (const row of state.repositories) {
        repositories[row.repoId] = true
        for (const group of groupChanges(row.changes)) groups[groupKey(row.repoId, group.id)] = true
      }
      set({ collapsedRepositories: repositories, collapsedGroups: groups })
    },
    setDraft(repoId, message) {
      if (state.commitGenerations[repoId]?.phase === 'confirm') cancelCommitGeneration(repoId)
      set({ drafts: withKey(state.drafts, repoId, message === '' ? undefined : message) })
    },
    stage(repoId, paths) {
      if (paths.length === 0) return
      const previous = state.repositories.find((row) => row.repoId === repoId)?.changes ?? []
      const activeDiff = state.diff
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.stage,
            requestBody(sessionId, { repoId, paths }),
            signal,
          ),
        () => {
          advanceDiffIfAffected(repoId, paths, previous, activeDiff)
        },
      )
    },
    unstage(repoId, paths) {
      if (paths.length === 0) return
      const previous = state.repositories.find((row) => row.repoId === repoId)?.changes ?? []
      const activeDiff = state.diff
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.unstage,
            requestBody(sessionId, { repoId, paths }),
            signal,
          ),
        () => {
          advanceDiffIfAffected(repoId, paths, previous, activeDiff)
        },
      )
    },
    discard(repoId, paths) {
      if (paths.length === 0) return
      const previous = state.repositories.find((row) => row.repoId === repoId)?.changes ?? []
      const activeDiff = state.diff
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.discard,
            requestBody(sessionId, { repoId, paths }),
            signal,
          ),
        () => {
          advanceDiffIfAffected(repoId, paths, previous, activeDiff)
        },
      )
    },
    commit(repoId) {
      const title = (state.drafts[repoId] ?? '').trim()
      const body = (state.draftBodies[repoId] ?? '').trim()
      const message = body ? title + '\n\n' + body : (state.drafts[repoId] ?? '')
      if (title === '' || /[\r\n\u2028\u2029]/.test(title)) {
        // Refused locally with the code the Host would answer, so the panel shows
        // the identical localized copy either way.
        setError(repoId, new GitScmClientError({ kind: 'failure', code: 'git-scm/empty-message', message: '' }))
        return
      }
      const choice = state.identityChoices[identityScopeKey(repoId)]
      if (choice !== undefined && !identityChoiceIsCurrent(state, repoId)) {
        setError(repoId, identityConflictError())
        return
      }
      mutate(
        repoId,
        (signal) => choice === undefined
          ? callGitScm<GitMutationValue>(fetcher, GIT_SCM_ROUTES.commit, requestBody(sessionId, { repoId, message }), signal)
          : callGitScm<GitMutationValue>(fetcher, GIT_SCM_ROUTES.commitWithIdentity,
            { sessionId, repoId, message, identityId: choice.identityId, libraryRevision: choice.libraryRevision }, signal),
        // Preserve message and identity choice on any failure. Never retry with default identity.
        (value) => {
          if (!value.applied) return
          set({ drafts: withKey(state.drafts, repoId, undefined), draftBodies: withKey(state.draftBodies, repoId, undefined),
            identityChoices: withKey(state.identityChoices, identityScopeKey(repoId), undefined) })
        },
        (error) => {
          if (error.code !== 'git-scm/identity-conflict') return
          loadIdentities(repoId, true)
        },
      )
    },
    stageAllAndCommit(repoId) {
      const title = (state.drafts[repoId] ?? '').trim()
      const body = (state.draftBodies[repoId] ?? '').trim()
      const message = body ? title + '\n\n' + body : (state.drafts[repoId] ?? '')
      if (title === '' || /[\r\n\u2028\u2029]/.test(title)) {
        setError(repoId, new GitScmClientError({ kind: 'failure', code: 'git-scm/empty-message', message: '' }))
        return
      }
      const choice = state.identityChoices[identityScopeKey(repoId)]
      if (choice !== undefined && !identityChoiceIsCurrent(state, repoId)) {
        setError(repoId, identityConflictError())
        return
      }
      const snapshot = state.repositories.find((row) => row.repoId === repoId)
      const paths = snapshot === undefined
        ? []
        : Array.from(
            new Set(
              snapshot.changes
                .filter((entry) => entry.status !== 'conflicted' && canStage(entry))
                .map((entry) => entry.path),
            ),
          )
      if (paths.length === 0) return
      mutate(
        repoId,
        async (signal) => {
          await callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.stage,
            requestBody(sessionId, { repoId, paths }),
            signal,
          )
          return choice === undefined
            ? callGitScm<GitMutationValue>(
                fetcher,
                GIT_SCM_ROUTES.commit,
                requestBody(sessionId, { repoId, message }),
                signal,
              )
            : callGitScm<GitMutationValue>(
                fetcher,
                GIT_SCM_ROUTES.commitWithIdentity,
                {
                  sessionId,
                  repoId,
                  message,
                  identityId: choice.identityId,
                  libraryRevision: choice.libraryRevision,
                },
                signal,
              )
        },
        (value) => {
          if (!value.applied) return
          set({
            drafts: withKey(state.drafts, repoId, undefined),
            draftBodies: withKey(state.draftBodies, repoId, undefined),
            identityChoices: withKey(state.identityChoices, identityScopeKey(repoId), undefined),
          })
        },
        (error) => {
          if (error.code !== 'git-scm/identity-conflict') return
          loadIdentities(repoId, true)
        },
      )
    },
    openDiff(repoId, path, area) {
      loadDiff({ kind: 'area', repoId, path, area })
    },
    openCommitDiff(repoId, commit, path) {
      loadDiff({ kind: 'commit', repoId, path, commit })
    },
    closeDiff() {
      diffGeneration.invalidate()
      diffController?.abort()
      diffController = null
      if (state.diff !== null) set({ diff: null })
    },
    showFile(repoId, rev, path) {
      loadShowFile(repoId, rev, path)
    },
    setView(view) {
      if (state.browse.view === view) return
      setBrowse({ view })
      ensureLoaded(view, state.browse.repoId)
    },
    selectRepository(repoId) {
      if (state.browse.repoId === repoId) return
      for (const key of Object.keys(state.commitGenerations)) cancelCommitGeneration(key)
      // Every read is scoped to a repository on the Host side, so a result that
      // arrives after the selection moved describes the wrong one. The token is
      // retired before the new selection is published, which is what makes the
      // in-flight response refuse itself when it lands.
      historyGeneration.invalidate()
      refsGeneration.invalidate()
      outputGeneration.invalidate()
      historyController.current?.abort()
      refsController.current?.abort()
      outputController.current?.abort()
      stashController.current?.abort()
      historyController.current = null
      refsController.current = null
      outputController.current = null
      stashController.current = null
      // The commit-files reads are scoped to a repository too, so they are
      // retired with the other browse reads. There is no generation to invalidate
      // — they are keyed by hash — so the abort is the whole mechanism, and the
      // listing map is dropped below: a hash names a commit in *one* repository's
      // history, and keeping another repository's listing under it would show the
      // wrong files.
      for (const ctrl of commitFileControllers.values()) ctrl.abort()
      commitFileControllers.clear()
      commitFileOrder.clear()
      // The show-file cache is scoped to a repository as well, and it is *dropped*
      // rather than merely retired: a revision is canonical inside one
      // repository's object database, and two repositories can legitimately hold
      // different objects under the same id. Serving one's content for the
      // other's gap would be a silent lie about the file on screen.
      for (const ctrl of showFileControllers.values()) ctrl.abort()
      showFileControllers.clear()
      showFileOrder.clear()
      set({ showFiles: {} })
      setBrowse({
        repoId,
        commits: [],
        historyTruncated: false,
        historyNextSkip: null,
        historyPhase: 'idle',
        historyError: null,
        selectedCommit: null,
        expandedCommits: {},
        // A commit hash is only meaningful inside the repository that produced
        // it, and the presentation is a per-tab reading preference that a
        // repository switch resets along with everything else scoped to it.
        commitFiles: {},
        fileListing: 'tree',
        refs: null,
        refsPhase: 'idle',
        refsError: null,
        collapsedRefGroups: {},
        output: [],
        outputPhase: 'idle',
        outputError: null,
        openOutputEntry: null,
        stashes: [],
        stashPhase: 'idle',
        stashError: null,
        // The flag describes one repository's working tree, so it goes with the
        // selection: a revert conflict in one repository says nothing about the
        // next one's.
        revertConflict: false,
      })
      ensureLoaded(state.browse.view, repoId)
    },
    setFilters(patch) {
      const current = state.browse.filters
      const filters: GitHistoryFilters = {
        sort: patch.sort ?? current.sort,
        direction: patch.direction ?? current.direction,
        search: patch.search ?? current.search,
        author: patch.author ?? current.author,
        branch: patch.branch ?? current.branch,
      }
      if (sameFilters(filters, current)) return
      setBrowse({ filters, historyNextSkip: null })
      if (state.browse.repoId === null) return
      // A changed filter set is a different question, so the page is read again
      // from the top and *replaces* the list when it lands. Until then the rows
      // already held stay on screen — the view narrows them locally with
      // `filterCommits` — so the list does not blank out between two keystrokes.
      loadHistory(state.browse.repoId, filters, false)
    },
    loadMoreCommits() {
      const repoId = state.browse.repoId
      if (repoId === null) return
      loadHistory(repoId, state.browse.filters, true)
    },
    toggleCommit(hash) {
      // The newest click is the selection; the expansions are a separate map so
      // that opening a second commit does not close the first. Collapsing drops
      // the key rather than storing `false`, so the map only ever holds rows
      // that are actually open.
      const expanded = state.browse.expandedCommits[hash] === true
      const next = { ...state.browse.expandedCommits }
      if (expanded) delete next[hash]
      else next[hash] = true
      setBrowse({
        selectedCommit: hash,
        expandedCommits: next,
      })
      // Expanding is what asks for the files, and only expanding: collapsing a
      // commit is not a reason to issue a request for it. The read is skipped when
      // the listing is already here or on its way, so reopening a commit the user
      // just closed costs nothing. A `failed` listing *is* re-read, because there
      // is nothing to serve and the user reopening the commit is asking again.
      if (expanded) return
      const repoId = state.browse.repoId
      if (repoId === null) return
      const held = state.browse.commitFiles[hash]
      if (held !== undefined && held.phase !== 'idle' && held.phase !== 'failed') {
        commitFileOrder.delete(hash)
        commitFileOrder.add(hash)
        return
      }
      loadCommitFiles(repoId, hash)
    },
    setFileListing(listing) {
      if (state.browse.fileListing === listing) return
      setBrowse({ fileListing: listing })
    },
    toggleCommitFiles() {
      // Pure UI state, so there is nothing to read and nothing to invalidate: the
      // cached listings stay exactly where they are and reopening the section
      // serves them without a request.
      setBrowse({ filesCollapsed: !state.browse.filesCollapsed })
    },
    toggleCommitDir(path) {
      // Same shape as `toggleRefGroup`: a collapsed directory is *present* and an
      // expanded one is *absent*, so `withKey`'s delete is what expanding does —
      // writing `false` would leave a key that means the same thing while making
      // the map grow with every folder the user ever touched.
      const collapsed = state.browse.collapsedCommitDirs[path] === true
      setBrowse({
        collapsedCommitDirs: withKey(state.browse.collapsedCommitDirs, path, collapsed ? undefined : true),
      })
    },
    retryCommitFiles(hash) {
      const repoId = state.browse.repoId
      if (repoId === null) return
      // The failed entry is dropped before the read, because `loadCommitFiles`
      // declines a hash it already holds a `ready` or `loading` answer for and a
      // `failed` entry is still an entry. Dropping it also publishes the absence
      // first, so the view leaves its error notice for the spinner in one step.
      commitFileOrder.delete(hash)
      setBrowse({ commitFiles: withKey(state.browse.commitFiles, hash, undefined) })
      loadCommitFiles(repoId, hash)
    },
    toggleRefGroup(group) {
      // Same shape as `toggleCommit`: a collapsed group is *present*, and an
      // expanded one is *absent*, so the map only ever carries collapsed ones.
      const collapsed = state.browse.collapsedRefGroups[group] === true
      const next = { ...state.browse.collapsedRefGroups }
      if (collapsed) delete next[group]
      else next[group] = true
      setBrowse({ collapsedRefGroups: next })
    },
    toggleOutputEntry(key) {
      const open = state.browse.openOutputEntry === key ? null : key
      setBrowse({ openOutputEntry: open })
    },
    refreshOutput() {
      const repoId = state.browse.repoId
      if (repoId === null) return
      loadOutput(repoId)
    },
    setOutputDrawerOpen(open) {
      const current = state.browse.outputOpen === true
      if (current === open) return
      setBrowse({ outputOpen: open })
      if (open && state.browse.repoId !== null) {
        if (state.browse.outputPhase === 'idle' || state.browse.outputPhase === 'failed') {
          loadOutput(state.browse.repoId)
        }
      }
    },
    toggleOutputDrawer() {
      store.setOutputDrawerOpen(!(state.browse.outputOpen === true))
    },
    // ── Stage 3: network sync, branch tree, stash, and clone ────────────────
    fetch(repoId, remote, prune) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.fetch,
          requestBody(sessionId, {
            repoId,
            ...(remote === undefined ? {} : { remote }),
            ...(prune === undefined ? {} : { prune }),
          }),
          signal,
        ),
      )
    },
    pull(repoId, options) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.pull,
          requestBody(sessionId, {
            repoId,
            ...(options?.remote === undefined ? {} : { remote: options.remote }),
            ...(options?.branch === undefined ? {} : { branch: options.branch }),
            ...(options?.setUpstream === undefined ? {} : { setUpstream: options.setUpstream }),
          }),
          signal,
        ),
      )
    },
    push(repoId, options) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.push,
          requestBody(sessionId, {
            repoId,
            ...(options?.remote === undefined ? {} : { remote: options.remote }),
            ...(options?.branch === undefined ? {} : { branch: options.branch }),
            ...(options?.setUpstream === undefined ? {} : { setUpstream: options.setUpstream }),
          }),
          signal,
        ),
      )
    },
    sync(repoId) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.sync,
          requestBody(sessionId, { repoId }),
          signal,
        ),
      )
    },
    remoteConfig(repoId, name, change, onSaved, onFailed) {
      if (state.browse.repoId !== repoId) return
      mutate(
        repoId,
        (signal) => callGitScm<GitMutationValue>(
          fetcher, GIT_SCM_ROUTES.remoteConfig, requestBody(sessionId, { repoId, name, ...change }), signal,
        ),
        () => {
          if (state.browse.repoId === repoId) loadRefs(repoId)
          onSaved()
        },
        onFailed,
      )
    },
    checkout(repoId, branch, create) {
      mutate(repoId, (signal) =>
        callGitScm<GitCheckoutValue>(
          fetcher,
          GIT_SCM_ROUTES.checkout,
          requestBody(sessionId, { repoId, branch, ...(create === undefined ? {} : { create }) }),
          signal,
        ),
      )
    },
    branchCreate(repoId, name, options) {
      mutate(repoId, (signal) =>
        callGitScm<GitBranchValue>(
          fetcher,
          GIT_SCM_ROUTES.branchCreate,
          requestBody(sessionId, {
            repoId,
            name,
            ...(options?.start === undefined ? {} : { start: options.start }),
            ...(options?.checkout === undefined ? {} : { checkout: options.checkout }),
          }),
          signal,
        ),
      )
    },
    branchRename(repoId, from, to) {
      mutate(repoId, (signal) =>
        callGitScm<GitBranchValue>(
          fetcher,
          GIT_SCM_ROUTES.branchRename,
          requestBody(sessionId, { repoId, from, to }),
          signal,
        ),
      )
    },
    branchDelete(repoId, name, force) {
      mutate(repoId, (signal) =>
        callGitScm<GitBranchValue>(
          fetcher,
          GIT_SCM_ROUTES.branchDelete,
          requestBody(sessionId, { repoId, name, ...(force === undefined ? {} : { force }) }),
          signal,
        ),
      )
    },
    stash(repoId, options) {
      mutate(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.stash,
          requestBody(sessionId, {
            repoId,
            ...(options?.message === undefined ? {} : { message: options.message }),
            ...(options?.includeUntracked === undefined ? {} : { includeUntracked: options.includeUntracked }),
          }),
          signal,
        ),
      )
    },
    stashPop(repoId, index) {
      mutate(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.stashPop,
          requestBody(sessionId, { repoId, ...(index === undefined ? {} : { index }) }),
          signal,
        ),
      )
    },
    clone(folder, url) {
      const repoId = state.browse.repoId
      // The clone route returns the whole post-clone repository list and no
      // single `repository`, so the `GitMutationValue` path would see no snapshot,
      // fall back to re-reading the repository that was selected *before* the
      // clone, and leave the new repository invisible until a manual refresh. A
      // discovery pass is what makes the new one appear.
      //
      // `repoId` is present because the route's request names one: it is the
      // identity the Host resolves the Session workspace from, and the clone is
      // only ever offered from a repository's own menu, so there is always one
      // selected by the time this runs. With none selected there is no
      // well-formed body to send, so nothing is issued.
      if (repoId === null) return
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitCloneValue>(
            fetcher,
            GIT_SCM_ROUTES.clone,
            requestBody(sessionId, { repoId, folder, url }),
            signal,
          ),
        () => {
          discover()
        },
      )
    },
    refreshStash() {
      const repoId = state.browse.repoId
      if (repoId === null) return
      loadStash(repoId)
    },
    // ── Stage 5: rollback ────────────────────────────────────────────────────
    revert(repoId, hash) {
      // A stale flag from a previous revert must not sit on screen while this one
      // is in flight: it describes a working tree this request is about to change.
      setBrowse({ revertConflict: false })
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitRevertValue>(
            fetcher,
            GIT_SCM_ROUTES.revert,
            requestBody(sessionId, { repoId, hash }),
            signal,
          ),
        // A conflicting revert is a *success* on the wire — git applied the
        // inverse and left the repository for a human — so `applyMutation` treats
        // it like any other mutation and says nothing. The flag is what the
        // history view reads to say so, and it is cleared in the clean case too
        // because only one of the two can be true per revert.
        //
        // The parameter takes `mutate`'s own generic type rather than the
        // route's: `strictFunctionTypes` checks callback parameters
        // contravariantly, so a `(value: GitRevertValue) => void` here would
        // require every `GitMutationValue` to be a `GitRevertValue`, which it
        // is not — `conflicted` is this route's alone. The read is a cast at
        // the one place that knows which route ran.
        (value: GitMutationValue) => {
          setBrowse({ revertConflict: (value as GitRevertValue).conflicted === true })
        },
      )
    },
    reset(repoId, hash, mode) {
      mutate(repoId, (signal) =>
        callGitScm<GitResetValue>(
          fetcher,
          GIT_SCM_ROUTES.reset,
          requestBody(sessionId, { repoId, hash, mode }),
          signal,
        ),
      )
    },
    setRefreshInterval(ms) {
      const interval = normalizeInterval(ms)
      intervalStorage.write(interval)
      // Published before the timer is armed, so a tick that fires synchronously
      // (an interval already elapsed) reads the interval it belongs to.
      set({ refreshIntervalMs: interval })
      refreshTimer.arm(interval)
    },
    setPageVisible(visible) {
      if (visible) {
        // Only the timer decides whether a return is owed a refresh: a pause
        // that outlasted the interval makes `resume` fire a tick at once, and
        // the tick runs {@link refreshCurrentView} like any other. Refreshing
        // here as well would issue two reads for every return to the tab, and
        // would do it even when the page was only away for a moment.
        refreshTimer.resume()
      } else {
        refreshTimer.pause()
      }
    },
    resumeBrowse() {
      ensureLoaded(state.browse.view, state.browse.repoId)
    },
    isLive() {
      return state.live
    },
    abort,
    dispose,
  }

  // The tab's own signal is the outer lifetime: when the record disappears or the
  // plugin unloads, everything this store owns goes with it.
  const tabSignal = options.signal
  if (tabSignal !== undefined) {
    if (tabSignal.aborted) dispose()
    else tabSignal.addEventListener('abort', dispose, { once: true })
  }

  return store
}
