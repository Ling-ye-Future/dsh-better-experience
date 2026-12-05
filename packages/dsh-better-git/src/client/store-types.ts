import { type GitChangeArea, type GitCommitIdentity, type GitCommitDiffValue, type GitCommitFileEntry, type GitDiffValue, type GitIdentityEdit, type GitIdentityLibrary, type GitIdentitySelection, type GitGenerateCommitMessageValue, type GitLogCommit, type GitOutputEntry, type GitRefsValue, type GitRemoteConfigChange, type GitRepositorySnapshot, type GitResetMode, type GitStashEntry, type GitShowFileValue } from '../shared/index.js'
import { type GitChangeGroupId } from './changes.js'
import type { GitCommitFileListing } from './commit-files.js'
import { GitScmClientError, type GitScmErrorDisplay } from './errors.js'
import { type GitHistoryFilters } from './history.js'
import { type GitScmFetch } from './http.js'
import { type GitScmIntervalStorage } from './interval.js'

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
export interface CommitIdentityChoice extends GitIdentitySelection, GitCommitIdentity {}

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
   * @param options - optional commit confirmation flags.
   */
  commit(repoId: string, options?: { readonly allowPrivacyBypass?: boolean }): void
  /** Dismiss the active repository-scoped error banner or inline warning. */
  dismissRepositoryError(repoId: string): void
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
 * Which diff the panel was asked for.
 *
 * A discriminated union rather than three optional parameters: the two sources
 * carry different fields, and making "the working-tree side" and "the commit" both
 * optional would let a caller build a request that is neither — which the Host
 * would have to refuse for a reason the client already knew.
 */
export type DiffSource =
  | { readonly kind: 'area'; readonly repoId: string; readonly path: string; readonly area: GitChangeArea }
  | { readonly kind: 'commit'; readonly repoId: string; readonly path: string; readonly commit: string }
