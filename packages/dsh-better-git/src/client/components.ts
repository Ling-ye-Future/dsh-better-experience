/**
 * The panel's React components: title bar, repository change sections (list and
 * tree), compact commit box, full-loop diff panel, and root layout.
 *
 * Uses `createElement` only — no JSX and no external runtime dependencies beyond
 * `react`. All modal dialogs live in `./dialogs.js`.
 * @module @local/dsh-git-scm/client/components
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FunctionComponent, type ReactNode } from 'react'
import type { GitCommitFileEntry, GitRepositorySnapshot, GitResetMode } from '../shared/index.js'
import { HistoryView, OutputDock, OutputView, RefsView, ViewSwitch, type GitScmBrowseTranslate } from './browse.js'
import { areaDiffEntries, branchLabel, canDiscard, changeCount, discardablePaths } from './changes.js'
import { failedCount } from './diagnostics.js'
import { BranchFormDialog, CloneDialog, DeleteBranchDialog, DiscardDialog, ErrorNotice, InitIdentityDialog, NewBranchDialog, PullTargetDialog, RemoteConfigDialog, ResetDialog, RevertDialog, StashDialog, type GitScmDiscardRequest } from './dialogs.js'
import { GitScmErrorBoundary } from './error-boundary.js'
import { describeError } from './errors.js'
import { branchFilterNames, type GitRefGroupId } from './history.js'
import type { GitScmFetch } from './http.js'
import { IconBranch } from './icons.js'
import { GIT_SCM_VIEW_ORDER, type GitScmStore, type GitScmViewId } from './store.js'
import { dom, safeMemo, type GitScmTranslate, type GitScmUseTabInfo, useFallbackTabInfo, acquireSessionStore, useStoreSelector, shallowEqualRecord, ensureGitScmStyles, retainSessionStore, releaseSessionStore, renderIcon, emptyRecovery, h, SESSION_STORES } from './component-common.js'
import { MemoRepositorySection } from './component-changes.js'
import { TitleBar } from './component-title.js'
import { MemoDiffPanel } from './component-diff.js'
export { type GitScmTranslate, ensureGitScmStyles, type GitScmEmptyRecovery, emptyRecovery, type GitScmTabInfo, type GitScmUseTabInfo, IDLE_STORE_GRACE_MS, MAX_IDLE_SESSION_STORES, sessionChangeCount, acquireSessionStore, retainSessionStore, releaseSessionStore, getSessionStoreCount, resetSessionStores, useStoreSelector } from './component-common.js'
export { panelBusy, type RefreshIntervalFieldProps, RefreshIntervalField, TitleBar } from './component-title.js'
export { CommitIdentityControl, CommitBox } from './component-commit.js'
export { type DiffPanelProps, gapKey, computeInlineDiffs } from './component-diff-rows.js'
export { type CommitFileSelectState, type CommitFileSelectAction, type CommitFileSelectOutcome, closedCommitFileSelectState, commitFileSelectStep, type CommitFileSelectViewProps, commitFileSelectView, commitFileSelectFollow, commitFileSelectDispatch, type CommitFileSelectProps, CommitFileSelect } from './component-diff-select.js'
export { DiffPanel } from './component-diff.js'

export {
  DiscardDialog,
  InitIdentityDialog,
  PullTargetDialog,
  RemoteConfigDialog,
  type GitScmDiscardRequest,
}

interface MainPaneProps {
  readonly hidden: boolean
  readonly renderContent: () => readonly ReactNode[]
}

function MainPane(props: MainPaneProps): ReactNode {
  return dom('div', { className: 'git-scm-main', hidden: props.hidden }, ...props.renderContent())
}

const MemoMainPane = safeMemo(MainPane, (prev, next) => prev.hidden && next.hidden)

/** One pending Stage-3 / Stage-5 dialog. */
export type GitScmPendingAction =
  | { readonly kind: 'new-branch'; readonly repoId: string; readonly startOptions: readonly string[] }
  | { readonly kind: 'rename-branch'; readonly repoId: string; readonly from: string }
  | { readonly kind: 'delete-branch'; readonly repoId: string; readonly name: string }
  | { readonly kind: 'clone'; readonly repoId: string }
  | { readonly kind: 'remote-config'; readonly repoId: string; readonly sessionId: string; readonly name?: string }
  | { readonly kind: 'pull-target'; readonly repoId: string; readonly sessionId: string; readonly noUpstream: boolean }
  | { readonly kind: 'stash'; readonly repoId: string; readonly hasUntracked: boolean }
  | {
      readonly kind: 'revert'
      readonly repoId: string
      readonly hash: string
      readonly subject: string
      readonly merge: boolean
    }
  | {
      readonly kind: 'reset'
      readonly repoId: string
      readonly hash: string
      readonly subject: string
      readonly mode: GitResetMode
    }

export interface GitScmPanelProps {
  readonly sessionId: string
  readonly t: GitScmTranslate
  readonly useTabInfo?: GitScmUseTabInfo
  readonly fetcher?: GitScmFetch
  readonly remote?: unknown
}

const GitScmPanelBody: FunctionComponent<GitScmPanelProps> = (props) => {
  const useTabInfo = props.useTabInfo ?? useFallbackTabInfo
  const tabInfo = useTabInfo()
  const signal = tabInfo.tab.signal
  const store = useMemo(
    () => acquireSessionStore(props.sessionId, props.fetcher, signal, props.remote),
    [props.sessionId, props.fetcher, signal, props.remote],
  )
  const state = useStoreSelector(
    store,
    (s) => ({
      loaded: s.loaded,
      discovering: s.discovering,
      live: s.live,
      workspaceRoot: s.workspaceRoot,
      repositories: s.repositories,
      scanTruncated: s.scanTruncated,
      error: s.error,
      browse: s.browse,
      diff: s.diff,
      showFiles: s.showFiles,
      diffWordWrap: s.diffWordWrap,
      busy: s.busy,
      repositoryErrors: s.repositoryErrors,
      remoteOperations: s.remoteOperations,
      initializing: s.initializing,
      refreshIntervalMs: s.refreshIntervalMs,
    }),
    shallowEqualRecord,
  )

  useEffect(() => {
    ensureGitScmStyles()
  }, [])

  const [discard, setDiscard] = useState<GitScmDiscardRequest | null>(null)
  const [initTarget, setInitTarget] = useState<{ store: GitScmStore; root: string } | null>(null)
  const initMatches =
    initTarget?.store === store &&
    initTarget.root === state.workspaceRoot &&
    state.repositories.length === 0
  useEffect(() => {
    if (initTarget !== null && !initMatches) setInitTarget(null)
  }, [initMatches, initTarget])
  const t = props.t

  useEffect(() => {
    retainSessionStore(props.sessionId, store)
    store.start()
    store.resumeBrowse()
    return () => {
      store.abort()
      releaseSessionStore(props.sessionId, store)
    }
  }, [props.sessionId, store])

  useEffect(() => {
    const doc = typeof document === 'undefined' ? undefined : document
    if (doc === undefined) return
    const onVisibility = (): void => store.setPageVisible(doc.hidden !== true)
    doc.addEventListener('visibilitychange', onVisibility)
    store.setPageVisible(doc.hidden !== true)
    return () => doc.removeEventListener('visibilitychange', onVisibility)
  }, [store])

  const onCancelDiscard = useCallback(() => {
    setDiscard(null)
  }, [])

  const onConfirmDiscard = useCallback(() => {
    setDiscard((pending) => {
      if (pending !== null) store.discard(pending.repoId, pending.paths)
      return null
    })
  }, [store])

  const onRequestDiscard = useCallback((repoId: string, paths: readonly string[]) => {
    setDiscard({ repoId, paths })
  }, [])

  const browse = state.browse
  const selected = useMemo(
    () => state.repositories.find((row) => row.repoId === browse.repoId) ?? null,
    [state.repositories, browse.repoId],
  )

  const [pending, setPending] = useState<GitScmPendingAction | null>(null)
  const closePending = useCallback(() => setPending(null), [])
  const remotePending = pending?.kind === 'remote-config' ? pending : null
  const pullPending = pending?.kind === 'pull-target' ? pending : null
  const dialogMatches = (held: { readonly repoId: string; readonly sessionId: string } | null): boolean =>
    held !== null && held.repoId === selected?.repoId && held.sessionId === props.sessionId && browse.view === 'refs'
  const remoteTargetMatches = dialogMatches(remotePending)
  const pullTargetMatches = dialogMatches(pullPending)

  useEffect(() => {
    if (remotePending !== null && !remoteTargetMatches) {
      setPending((current) => (current === remotePending ? null : current))
    }
  }, [remotePending, remoteTargetMatches])
  useEffect(() => {
    if (pullPending !== null && !pullTargetMatches) {
      setPending((current) => (current === pullPending ? null : current))
    }
  }, [pullPending, pullTargetMatches])

  const selectedRepoIdRef = useRef<string | null>(null)
  selectedRepoIdRef.current = selected === null ? null : selected.repoId
  const repoIdOf = useCallback((): string | null => selectedRepoIdRef.current, [])
  const branchOptions = useMemo(() => branchFilterNames(browse.refs), [browse.refs])

  const onHistorySort = useCallback((sort: Parameters<GitScmStore['setFilters']>[0]['sort']) => {
    if (sort !== undefined) store.setFilters({ sort })
  }, [store])
  const onHistoryDirection = useCallback((direction: Parameters<GitScmStore['setFilters']>[0]['direction']) => {
    if (direction !== undefined) store.setFilters({ direction })
  }, [store])
  const onHistorySearch = useCallback((search: string) => {
    store.setFilters({ search })
  }, [store])
  const onHistoryAuthor = useCallback((author: string) => {
    store.setFilters({ author })
  }, [store])
  const onHistoryBranch = useCallback((branch: string) => {
    store.setFilters({ branch })
  }, [store])
  const onHistoryClearFilters = useCallback(() => {
    store.setFilters({ search: '', author: '', branch: '' })
  }, [store])
  const onHistoryToggleCommit = useCallback((hash: string) => {
    store.toggleCommit(hash)
  }, [store])
  const onHistoryLoadMore = useCallback(() => {
    store.loadMoreCommits()
  }, [store])
  const onHistoryRetry = useCallback(() => {
    store.refreshBrowse()
  }, [store])
  const onHistoryFileListing = useCallback((listing: Parameters<GitScmStore['setFileListing']>[0]) => {
    store.setFileListing(listing)
  }, [store])
  const onHistoryToggleFiles = useCallback(() => {
    store.toggleCommitFiles()
  }, [store])
  const onHistoryToggleCommitDir = useCallback((path: string) => {
    store.toggleCommitDir(path)
  }, [store])
  const onHistoryRetryFiles = useCallback((hash: string) => {
    store.retryCommitFiles(hash)
  }, [store])
  const onHistoryRevert = useCallback((commit: { readonly hash: string; readonly subject: string; readonly parents: readonly string[] }) => {
    const repoId = selectedRepoIdRef.current
    if (repoId === null) return
    setPending({
      kind: 'revert',
      repoId,
      hash: commit.hash,
      subject: commit.subject,
      merge: commit.parents.length > 1,
    })
  }, [])
  const onHistoryReset = useCallback((commit: { readonly hash: string; readonly subject: string }) => {
    const repoId = selectedRepoIdRef.current
    if (repoId === null) return
    setPending({
      kind: 'reset',
      repoId,
      hash: commit.hash,
      subject: commit.subject,
      mode: 'mixed',
    })
  }, [])
  const onHistoryOpenCommitFile = useCallback((commit: { readonly hash: string }, entry: { readonly path: string }) => {
    const repoId = selectedRepoIdRef.current
    if (repoId === null) return
    store.openCommitDiff(repoId, commit.hash, entry.path)
  }, [store])

  const onConfirmRevert = useCallback(() => {
    setPending((held) => {
      if (held !== null && held.kind === 'revert') store.revert(held.repoId, held.hash)
      return null
    })
  }, [store])

  const onConfirmReset = useCallback(
    (mode: GitResetMode) => {
      setPending((held) => {
        if (held !== null && held.kind === 'reset') store.reset(held.repoId, held.hash, mode)
        return null
      })
    },
    [store],
  )

  const views = useMemo(() => availableViewsFor(selected), [selected])

  // Actionable counts only: pending local changes on `changes`, and failed
  // command count on `output` (0 is hidden). `history` and `refs` omit raw page sizes.
  const countOf = useCallback(
    (view: GitScmViewId): number | null => {
      if (view === 'changes') return selected === null ? null : changeCount(selected.changes)
      if (view === 'output') {
        const failures = failedCount(browse.output)
        return failures > 0 ? failures : null
      }
      return null
    },
    [browse.output, selected],
  )

  const repositoryPicker = (): ReactNode => {
    if (state.repositories.length <= 1) return null
    const branch = selected === null ? null : branchLabel(selected)
    return dom(
      'div',
      {
        className: 'git-scm-filters',
        title: state.workspaceRoot === '' ? undefined : t('state.workspace', { path: state.workspaceRoot }),
      },
      dom(
        'select',
        {
          className: 'git-scm-select git-scm-repo-picker-select',
          value: browse.repoId ?? '',
          'aria-label': t('panel.heading'),
          onChange: (event: { target: { value: string } }) => {
            const value = event.target.value
            store.selectRepository(value === '' ? null : value)
          },
        },
        state.repositories.map((row) =>
          dom('option', { key: row.repoId, value: row.repoId, title: row.repoId }, row.name),
        ),
      ),
      branch === null
        ? null
        : dom(
            'span',
            { className: 'git-scm-repo-branch', title: t(branch.key, branch.params) },
            renderIcon(IconBranch, 11),
            t(branch.key, branch.params),
          ),
    )
  }

  const emptyWorkspaceNotice = (): ReactNode =>
    dom(
      'div',
      { className: 'git-scm-notice' },
      dom('span', { className: 'git-scm-notice-title' }, t('state.empty')),
      dom('span', { className: 'git-scm-notice-hint' }, t('state.emptyHint')),
      dom(
        'div',
        { className: 'git-scm-notice-actions' },
        dom(
          'button',
          {
            type: 'button',
            className: 'git-scm-button git-scm-button--primary',
            disabled: state.initializing,
            onClick: () => {
              setInitTarget({ store, root: state.workspaceRoot })
            },
          },
          state.initializing ? t('state.initializing') : t('action.initRepository'),
        ),
      ),
    )

  const emptyWorkspace = (): ReactNode => {
    const recovery = emptyRecovery(state.error)
    if (recovery.kind === 'init') return emptyWorkspaceNotice()
    return h(ErrorNotice, {
      display: describeError(recovery.error),
      t,
      onRetry: () => {
        store.refresh()
      },
    })
  }

  const changes = (): ReactNode => {
    if (!state.loaded && state.error !== null) {
      return h(ErrorNotice, {
        display: describeError(state.error),
        t,
        onRetry: () => {
          store.refresh()
        },
      })
    }
    if (!state.loaded) return dom('div', { className: 'git-scm-notice' }, t('state.loading'))
    if (state.repositories.length === 0) return emptyWorkspace()
    return dom(
      'div',
      {},
      state.scanTruncated ? dom('div', { className: 'git-scm-notice' }, t('state.scanTruncated')) : null,
      state.repositories.map((snapshot) =>
        h(MemoRepositorySection, {
          key: snapshot.repoId,
          t,
          snapshot,
          store,
          onRequestDiscard,
        }),
      ),
    )
  }

  const browseBody = (): ReactNode => {
    if (!state.loaded) {
      return state.error === null
        ? dom('div', { className: 'git-scm-notice' }, t('state.loading'))
        : h(ErrorNotice, {
            display: describeError(state.error),
            t,
            onRetry: () => {
              store.refresh()
            },
          })
    }
    if (browse.repoId === null) return emptyWorkspace()
    const translate: GitScmBrowseTranslate = t
    if (browse.view === 'history') {
      return h(HistoryView, {
        t: translate,
        browse,
        branchOptions,
        onSort: onHistorySort,
        onDirection: onHistoryDirection,
        onSearch: onHistorySearch,
        onAuthor: onHistoryAuthor,
        onBranch: onHistoryBranch,
        onClearFilters: onHistoryClearFilters,
        onToggleCommit: onHistoryToggleCommit,
        onLoadMore: onHistoryLoadMore,
        onRevert: onHistoryRevert,
        onReset: onHistoryReset,
        onRetry: onHistoryRetry,
        onOpenCommitFile: onHistoryOpenCommitFile,
        onFileListing: onHistoryFileListing,
        onToggleFiles: onHistoryToggleFiles,
        onToggleCommitDir: onHistoryToggleCommitDir,
        onRetryFiles: onHistoryRetryFiles,
      })
    }
    if (browse.view === 'refs') {
      const busy = selected !== null && state.busy[selected.repoId] === true
      return h(RefsView, {
        t: translate,
        browse,
        busy,
        remoteOperation: selected === null ? undefined : state.remoteOperations[selected.repoId],
        onToggleGroup: (group: GitRefGroupId) => {
          store.toggleRefGroup(group)
        },
        onRetry: () => {
          store.refreshBrowse()
        },
        onFetch: () => {
          const repoId = repoIdOf()
          if (repoId !== null) store.fetch(repoId)
        },
        onPull: () => {
          const repoId = repoIdOf()
          if (repoId === null) return
          if (selected?.unborn === true) {
            setPending({ kind: 'pull-target', sessionId: props.sessionId, repoId, noUpstream: true })
            return
          }
          store.pull(repoId)
        },
        onPullFrom: () => {
          const repoId = repoIdOf()
          if (repoId !== null) {
            setPending({ kind: 'pull-target', sessionId: props.sessionId, repoId, noUpstream: selected?.unborn === true })
          }
        },
        onPush: () => {
          const repoId = repoIdOf()
          if (repoId !== null) store.push(repoId)
        },
        onPushSetUpstream: () => {
          const repoId = repoIdOf()
          if (repoId !== null) store.push(repoId, { setUpstream: true })
        },
        onSync: () => {
          const repoId = repoIdOf()
          if (repoId !== null) store.sync(repoId)
        },
        ...(selected === null
          ? {}
          : {
              onAddRemote: () => setPending({ kind: 'remote-config', sessionId: props.sessionId, repoId: selected.repoId }),
              onEditRemote: (name: string) => setPending({ kind: 'remote-config', sessionId: props.sessionId, repoId: selected.repoId, name }),
            }),
        onNewBranch: () => {
          const repoId = repoIdOf()
          if (repoId === null) return
          setPending({
            kind: 'new-branch',
            repoId,
            startOptions: browse.refs === null ? [] : branchFilterNames(browse.refs),
          })
        },
        onClone: () => {
          const repoId = repoIdOf()
          if (repoId !== null) setPending({ kind: 'clone', repoId })
        },
        onStash: () => {
          const repoId = repoIdOf()
          if (repoId === null) return
          setPending({ kind: 'stash', repoId, hasUntracked: (selected?.counts.untracked ?? 0) > 0 })
        },
        onCheckout: (branch: string) => {
          const repoId = repoIdOf()
          if (repoId !== null) store.checkout(repoId, branch)
        },
        onRenameBranch: (branch: string) => {
          const repoId = repoIdOf()
          if (repoId !== null) setPending({ kind: 'rename-branch', repoId, from: branch })
        },
        onDeleteBranch: (branch: string, force: boolean) => {
          if (force) return
          const repoId = repoIdOf()
          if (repoId !== null) setPending({ kind: 'delete-branch', repoId, name: branch })
        },
        onStashPop: (index: number) => {
          const repoId = repoIdOf()
          if (repoId !== null) store.stashPop(repoId, index)
        },
        onRefreshStash: () => {
          store.refreshStash()
        },
      })
    }
    return h(OutputView, {
      t: translate,
      browse,
      onRefresh: () => {
        store.refreshOutput()
      },
      onToggle: (key) => {
        store.toggleOutputEntry(key)
      },
    })
  }

  const diff = state.diff
  const diffRepo = useMemo(
    () => (diff === null ? null : state.repositories.find((row) => row.repoId === diff.repoId) ?? null),
    [diff, state.repositories],
  )
  const diffAreaEntries = useMemo(
    () =>
      diff !== null && diff.commit === null && diff.area !== null && diffRepo !== null
        ? areaDiffEntries(diffRepo.changes, diff.area)
        : [],
    [diff, diffRepo],
  )
  const diffSiblingFiles = useMemo<readonly GitCommitFileEntry[]>(
    () =>
      diffAreaEntries.map((entry) => ({
        path: entry.path,
        status: entry.status,
        ...(entry.from === undefined ? {} : { from: entry.from }),
      })),
    [diffAreaEntries],
  )
  const currentDiffEntry = useMemo(
    () => (diff === null ? undefined : diffAreaEntries.find((entry) => entry.path === diff.path)),
    [diff, diffAreaEntries],
  )

  const switchRow =
    state.repositories.length === 0
      ? null
      : h(ViewSwitch, {
          t,
          active: browse.view,
          views,
          onSelect: (view) => {
            store.setView(view)
          },
          countOf,
        })

  const onToggleDiffWordWrap = useCallback(() => {
    store.toggleDiffWordWrap()
  }, [store])

  const onCloseDiff = useCallback(() => {
    store.closeDiff()
  }, [store])

  const onExpandDiffGap = useCallback(
    (rev: string, parent: string | null, path: string) => {
      const repoId = store.getSnapshot().browse.repoId
      if (repoId !== null) {
        store.showFile(repoId, rev, path)
        if (parent !== null && parent !== rev) store.showFile(repoId, parent, path)
      }
    },
    [store],
  )

  const onSelectDiffFile = useCallback(
    (path: string) => {
      const current = store.getSnapshot().diff
      if (current === null) return
      if (current.commit !== null) {
        const repoId = store.getSnapshot().browse.repoId ?? current.repoId
        store.openCommitDiff(repoId, current.commit, path)
        return
      }
      if (current.area !== null) {
        store.openDiff(current.repoId, path, current.area)
      }
    },
    [store],
  )

  const onDiffStage = useMemo(
    () =>
      diff !== null && diff.commit === null && diff.area === 'worktree'
        ? () => store.stage(diff.repoId, [diff.path])
        : undefined,
    [diff, store],
  )

  const onDiffUnstage = useMemo(
    () =>
      diff !== null && diff.commit === null && diff.area === 'staged'
        ? () => store.unstage(diff.repoId, [diff.path])
        : undefined,
    [diff, store],
  )

  const onDiffDiscard = useMemo(
    () =>
      diff !== null &&
      diff.commit === null &&
      currentDiffEntry !== undefined &&
      canDiscard(currentDiffEntry) &&
      diffRepo !== null
        ? () => {
            const allowed = discardablePaths(diffRepo.changes, [diff.path])
            if (allowed.length > 0) onRequestDiscard(diff.repoId, allowed)
          }
        : undefined,
    [diff, currentDiffEntry, diffRepo, onRequestDiscard],
  )

  const isPanelBusy =
    state.discovering ||
    browse.historyPhase === 'loading' ||
    browse.refsPhase === 'loading' ||
    browse.outputPhase === 'loading' ||
    browse.stashPhase === 'loading'

  const renderMainContent = (): readonly ReactNode[] => [
    h(TitleBar, {
      t,
      busy: isPanelBusy,
      live: state.live,
      workspaceRoot: state.workspaceRoot,
      onRefresh: () => {
        if (browse.view === 'changes') store.refresh()
        else store.refreshBrowse()
      },
      onExpandAll: () => {
        store.setAllExpanded(true)
      },
      onCollapseAll: () => {
        store.setAllExpanded(false)
      },
      treeActionsApply: browse.view === 'changes',
      refreshIntervalMs: state.refreshIntervalMs,
      onRefreshInterval: (ms) => {
        store.setRefreshInterval(ms)
      },
    }),
    switchRow,
    browse.view === 'changes' ? null : repositoryPicker(),
    dom('div', { className: 'git-scm-scroll' }, browse.view === 'changes' ? changes() : browseBody()),
  ]

  return dom(
    'div',
    { className: 'git-scm-root' },
    diff !== null
      ? h(MemoDiffPanel, {
          t,
          diff,
          showFiles: state.showFiles,
          siblingFiles: diff.commit === null ? diffSiblingFiles : undefined,
          wordWrap: state.diffWordWrap === true,
          onToggleWordWrap: onToggleDiffWordWrap,
          busy: state.busy[diff.repoId] === true,
          onStage: onDiffStage,
          onUnstage: onDiffUnstage,
          onDiscard: onDiffDiscard,
          onBack: onCloseDiff,
          onExpandGap: onExpandDiffGap,
          onSelectFile: onSelectDiffFile,
        })
      : null,
    h(MemoMainPane, {
      hidden: diff !== null,
      renderContent: renderMainContent,
    }),
    state.repositories.length === 0
      ? null
      : h(OutputDock, {
          t,
          browse,
          open: browse.outputOpen === true,
          hasRecentFailure:
            selected !== null &&
            (state.repositoryErrors[selected.repoId] !== undefined ||
              state.remoteOperations[selected.repoId]?.phase === 'failed'),
          repositories: state.repositories,
          onSelectRepository: (repoId) => {
            store.selectRepository(repoId)
          },
          onToggleOpen: () => {
            store.toggleOutputDrawer()
          },
          onRefresh: () => {
            store.refreshOutput()
          },
          onToggleEntry: (key) => {
            store.toggleOutputEntry(key)
          },
        }),
    initMatches ? h(InitIdentityDialog, { t, store, onCancel: () => setInitTarget(null) }) : null,
    discard === null
      ? null
      : h(DiscardDialog, { t, request: discard, onCancel: onCancelDiscard, onConfirm: onConfirmDiscard }),
    remotePending === null || !remoteTargetMatches
      ? null
      : h(RemoteConfigDialog, {
          t,
          name: remotePending.name,
          busy: state.busy[remotePending.repoId] === true,
          onCancel: closePending,
          onSave: (name, change, onFailed) =>
            store.remoteConfig(
              remotePending.repoId,
              name,
              change,
              () => setPending((current) => (current === remotePending ? null : current)),
              onFailed,
            ),
        }),
    pullPending === null || !pullTargetMatches
      ? null
      : h(PullTargetDialog, {
          t,
          remotes: browse.refs === null ? [] : browse.refs.remotes,
          initialBranch: selected?.branch ?? '',
          noUpstream: pullPending.noUpstream,
          busy: state.busy[pullPending.repoId] === true,
          onCancel: closePending,
          onConfirm: (remote, branch, setUpstream) => {
            store.pull(pullPending.repoId, { remote, branch, ...(setUpstream ? { setUpstream: true } : {}) })
            setPending(null)
          },
        }),
    pending === null || pending.kind === 'remote-config' || pending.kind === 'pull-target'
      ? null
      : pending.kind === 'new-branch'
        ? h(NewBranchDialog, {
            t,
            startOptions: pending.startOptions,
            onCancel: closePending,
            onConfirm: (name: string, start: string | undefined, checkout: boolean) => {
              store.branchCreate(pending.repoId, name, {
                ...(start === undefined ? {} : { start }),
                ...(checkout ? { checkout: true } : {}),
              })
              setPending(null)
            },
          })
        : pending.kind === 'rename-branch'
          ? h(BranchFormDialog, {
              t,
              title: t('dialog.rename.title', { name: pending.from }),
              nameField: t('dialog.branchName'),
              initialName: pending.from,
              confirmLabel: t('dialog.confirm'),
              onCancel: closePending,
              onConfirm: (name: string) => {
                store.branchRename(pending.repoId, pending.from, name)
                setPending(null)
              },
            })
          : pending.kind === 'delete-branch'
            ? h(DeleteBranchDialog, {
                t,
                name: pending.name,
                onCancel: closePending,
                onConfirm: (force: boolean) => {
                  store.branchDelete(pending.repoId, pending.name, force)
                  setPending(null)
                },
              })
            : pending.kind === 'clone'
              ? h(CloneDialog, {
                  t,
                  onCancel: closePending,
                  onConfirm: (url: string, folder: string) => {
                    store.clone(folder, url)
                    setPending(null)
                  },
                })
              : pending.kind === 'stash'
                ? h(StashDialog, {
                    t,
                    hasUntracked: pending.hasUntracked,
                    onCancel: closePending,
                    onConfirm: (options: { message?: string; includeUntracked?: boolean }) => {
                      store.stash(pending.repoId, options)
                      setPending(null)
                    },
                  })
                : pending.kind === 'revert'
                  ? h(RevertDialog, {
                      t,
                      hash: pending.hash,
                      subject: pending.subject,
                      merge: pending.merge,
                      onCancel: closePending,
                      onConfirm: onConfirmRevert,
                    })
                  : h(ResetDialog, {
                      t,
                      hash: pending.hash,
                      subject: pending.subject,
                      initialMode: pending.mode,
                      onCancel: closePending,
                      onConfirm: onConfirmReset,
                    }),
  )
}

export const GitScmPanel: FunctionComponent<GitScmPanelProps> = (props) => {
  const [generation, setGeneration] = useState(0)
  const reset = (): void => {
    const held = SESSION_STORES.get(props.sessionId)
    if (held !== undefined) held.store.setView('changes')
    setGeneration((value) => value + 1)
  }
  return h(
    GitScmErrorBoundary,
    { key: generation, onReturnToChanges: reset },
    h(GitScmPanelBody, { key: generation, ...props }),
  )
}

function availableViewsFor(selected: GitRepositorySnapshot | null): readonly GitScmViewId[] {
  return selected === null ? ['changes'] : GIT_SCM_VIEW_ORDER
}

export const GitScmTitle: FunctionComponent<{ readonly t: GitScmTranslate }> = (props) =>
  dom('span', {}, props.t('title'))
