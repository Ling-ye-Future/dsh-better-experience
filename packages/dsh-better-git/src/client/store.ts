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

import { GIT_SCM_LOG_LIMITS, GIT_SCM_ROUTES, type GitBranchValue, type GitChangeEntry, type GitCheckoutValue, type GitCloneValue, type GitCommitIdentity, type GitCommitDiffValue, type GitCommitFileEntry, type GitCommitFilesValue, type GitDiscoverValue, type GitDiffValue, type GitIdentityDefaultValue, type GitIdentityEdit, type GitIdentityLibrary, type GitIdentitySelection, type GitIdentityValue, type GitInitValue, type GitInitWithIdentityValue, type GitSavedIdentity, type GitGenerateCommitMessageValue, type GitLogValue, type GitMutationValue, type GitOutputValue, type GitRefsValue, type GitRepositorySnapshot, type GitResetValue, type GitRevertValue, type GitStashListValue, type GitShowFileValue } from '../shared/index.js'
import { canStage, groupChanges, nextDiffNeighbor } from './changes.js'
import { GitScmClientError, describeError, isAbortError } from './errors.js'
import { createGeneration, createWriteGuard, type GitScmGeneration, type GitScmWriteGuard } from './generation.js'
import { appendPage, buildHistoryQuery, canLoadMore, sameFilters, type GitHistoryFilters } from './history.js'
import { callGitScm, defaultGitScmFetch, requestBody } from './http.js'
import { createIntervalStorage, createIntervalTimer, normalizeInterval, type GitScmIntervalTimer } from './interval.js'
import { asRemoteFace, createDebouncer, watchRepository } from './watch.js'
import { type GitScmDiffState, type GitScmViewId, type GitCommitFilesState, type GitShowFileState, showFileKey, type GitBrowseState, type GitIdentityLookup, type CommitIdentityChoice, type GitScmStoreState, type GitScmStoreOptions, type GitScmStore, type DiffSource } from './store-types.js'
export { type GitCommitGenerationState, type GitScmDiffState, type GitScmViewId, GIT_SCM_VIEW_ORDER, type GitBrowsePhase, type GitCommitFilesState, type GitShowFileState, showFileKey, type GitBrowseState, type GitRemoteOperation, type GitIdentityLookup, type GitScmStoreState, type GitScmStoreOptions, type GitScmStore } from './store-types.js'
import { groupKey, changeDirKey, replaceRepository, mergeDiscovery, emptyState, withKey, identityScopeKey, identityChoiceIsCurrent } from './store-state.js'
export { outputEntryKey, groupKey, changeDirKey, replaceRepository, mergeDiscovery, identityScopeKey, identityChoiceIsCurrent } from './store-state.js'
import { isRecord, isStashListValue, isLogValue, isRefsValue, isOutputValue, isCommitFilesValue, isShowFileValue, run, isCommitIdentity, isIdentityLibrary, isIdentityDefault, identityConflictError } from './store-requests.js'
import { createChangeActions, createRepositoryActions } from './store-mutations.js'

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
    dismissRepositoryError(repoId) {
      if (state.repositoryErrors[repoId] === undefined) return
      set({ repositoryErrors: withKey(state.repositoryErrors, repoId, undefined) })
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
    ...createChangeActions({
      get state() { return state },
      fetcher,
      sessionId,
      mutate,
      set,
      setError,
      loadIdentities,
      advanceDiffIfAffected,
    }),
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
    ...createRepositoryActions({
      get state() { return state },
      fetcher,
      sessionId,
      mutate,
      mutateRemote,
      loadRefs,
      discover,
      loadStash,
      setBrowse,
    }),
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
