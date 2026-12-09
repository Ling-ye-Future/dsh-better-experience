import { useCallback, useMemo, type ReactNode } from 'react'
import type { GitChangeEntry, GitRepositorySnapshot } from '../shared/index.js'
import { branchLabel, canDiscard, canStage, canUnstage, changeCount, changeIdentity, discardablePaths, groupChanges, groupLabelKey, groupPaths, splitPath, statusLabelKey, statusLetter, type GitChangeGroup, type GitChangeGroupId } from './changes.js'
import { buildPathTree, visiblePathTreeRows, type GitCommitFileListing } from './commit-files.js'
import { ErrorNotice } from './dialogs.js'
import { describeError } from './errors.js'
import { IconBranch, IconChevron, IconDiscard, IconFolder, IconFolderOpen, IconList, IconMinus, IconPlus, IconTree } from './icons.js'
import { groupKey, type GitScmStore } from './store.js'
import { type GitScmTranslate, h, dom, safeMemo, renderIcon, useStoreSelector, shallowEqualRecord } from './component-common.js'
import { IconButton } from './component-controls.js'
import { CommitBox } from './component-commit.js'

/** Props of one change row. */
interface ChangeRowProps {
  readonly t: GitScmTranslate
  readonly entry: GitChangeEntry
  readonly busy: boolean
  readonly depth?: number
  readonly showFullPath?: boolean
  readonly onOpen: (entry: GitChangeEntry) => void
  readonly onStage: (entry: GitChangeEntry) => void
  readonly onUnstage: (entry: GitChangeEntry) => void
  readonly onDiscard: (entry: GitChangeEntry) => void
}

/**
 * One changed path row, rendered filename-first in list mode and basename-only
 * under indented folders in tree mode.
 */
function ChangeRow(props: ChangeRowProps): ReactNode {
  const { t, entry, busy } = props
  const showFullPath = props.showFullPath !== false
  const depth = props.depth ?? 0
  const parts = splitPath(entry.path)
  const buttons: ReactNode[] = []
  if (canStage(entry)) {
    buttons.push(
      h(IconButton, {
        key: 'stage',
        label: `${t('action.stage')}: ${entry.path}`,
        glyph: IconPlus,
        disabled: busy,
        onClick: () => props.onStage(entry),
      }),
    )
  }
  if (canUnstage(entry)) {
    buttons.push(
      h(IconButton, {
        key: 'unstage',
        label: `${t('action.unstage')}: ${entry.path}`,
        glyph: IconMinus,
        disabled: busy,
        onClick: () => props.onUnstage(entry),
      }),
    )
  }
  if (canDiscard(entry)) {
    buttons.push(
      h(IconButton, {
        key: 'discard',
        label: `${t('action.discard')}: ${entry.path}`,
        glyph: IconDiscard,
        danger: true,
        disabled: busy,
        onClick: () => props.onDiscard(entry),
      }),
    )
  }
  const renameNote = entry.from === undefined ? undefined : t('status.renamedFrom', { path: entry.from })
  return dom(
    'div',
    {
      className: 'git-scm-row',
      ...(depth > 0 ? { style: { '--git-scm-depth': String(depth) } } : {}),
    },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-row-open',
        'aria-label': `${t('diff.heading')}: ${entry.path}`,
        title: renameNote ?? entry.path,
        onClick: () => props.onOpen(entry),
      },
      dom(
        'span',
        {
          className: `git-scm-badge git-scm-badge--${entry.status}`,
          'aria-hidden': 'true',
          title: t(statusLabelKey(entry.status)),
        },
        statusLetter(entry.status),
      ),
      showFullPath
        ? dom(
            'span',
            { className: 'git-scm-path' },
            dom('span', { className: 'git-scm-path-base' }, parts.base),
            parts.dir === '' ? null : dom('span', { className: 'git-scm-path-dir' }, parts.dir),
          )
        : dom('span', { className: 'git-scm-path-base', style: { flex: 1 } }, parts.base),
    ),
    dom('span', { className: 'git-scm-row-actions' }, buttons),
  )
}

const MemoChangeRow = safeMemo(ChangeRow)

function ChangeDirRow(props: {
  readonly t: GitScmTranslate
  readonly groupId: GitChangeGroupId
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly collapsed: boolean
  readonly onToggleDir: (groupId: GitChangeGroupId, dirPath: string) => void
}): ReactNode {
  const label = props.t('changes.dir', { path: props.path })
  return dom(
    'div',
    {
      className: 'git-scm-row git-scm-file-dir',
      style: { '--git-scm-depth': String(props.depth) },
    },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-dir-open',
        'aria-expanded': !props.collapsed,
        'aria-label': label,
        title: label,
        onClick: () => props.onToggleDir(props.groupId, props.path),
      },
      dom(
        'span',
        {
          className: props.collapsed ? 'git-scm-chevron' : 'git-scm-chevron git-scm-chevron--expanded',
          'aria-hidden': 'true',
        },
        renderIcon(IconChevron, 10),
      ),
      renderIcon(props.collapsed ? IconFolder : IconFolderOpen, 12),
      dom('span', { className: 'git-scm-dir-name' }, props.name),
    ),
  )
}

const MemoChangeDirRow = safeMemo(ChangeDirRow)

/** Props of one change group. */
interface ChangeGroupProps {
  readonly t: GitScmTranslate
  readonly group: GitChangeGroup
  readonly expanded: boolean
  readonly busy: boolean
  readonly listing: GitCommitFileListing
  readonly collapsedDirs: ReadonlySet<string>
  readonly hasDiscardable: boolean
  readonly onToggle: (groupId: GitChangeGroupId) => void
  readonly onToggleDir: (groupId: GitChangeGroupId, dirPath: string) => void
  readonly onStageAll: (group: GitChangeGroup) => void
  readonly onUnstageAll: (group: GitChangeGroup) => void
  readonly onDiscardAll: (group: GitChangeGroup) => void
  readonly onOpen: (entry: GitChangeEntry) => void
  readonly onStage: (entry: GitChangeEntry) => void
  readonly onUnstage: (entry: GitChangeEntry) => void
  readonly onDiscard: (entry: GitChangeEntry) => void
}

function ChangeGroupSection(props: ChangeGroupProps): ReactNode {
  const { t, group, expanded } = props
  const label = t(groupLabelKey(group.id))
  const pathTree = useMemo(
    () => (props.listing === 'tree' ? buildPathTree(group.entries) : null),
    [group.entries, props.listing],
  )
  const visibleTreeRows = useMemo(
    () => (expanded && pathTree !== null ? visiblePathTreeRows(pathTree, props.collapsedDirs) : []),
    [expanded, pathTree, props.collapsedDirs],
  )

  let rows: ReactNode[] = []
  if (expanded) {
    if (props.listing === 'tree') {
      rows = visibleTreeRows.map((row) => {
        const node = row.node
        if (node.kind === 'dir') {
          return h(MemoChangeDirRow, {
            key: `d:${node.path}`,
            t,
            groupId: group.id,
            path: node.path,
            name: node.name,
            depth: row.depth,
            collapsed: row.collapsed,
            onToggleDir: props.onToggleDir,
          })
        }
        const entry = node.entry
        if (entry === undefined) return null
        return h(MemoChangeRow, {
          key: changeIdentity(entry),
          t,
          entry,
          busy: props.busy,
          depth: row.depth,
          showFullPath: false,
          onOpen: props.onOpen,
          onStage: props.onStage,
          onUnstage: props.onUnstage,
          onDiscard: props.onDiscard,
        })
      })
    } else {
      rows = group.entries.map((entry) =>
        h(MemoChangeRow, {
          key: changeIdentity(entry),
          t,
          entry,
          busy: props.busy,
          onOpen: props.onOpen,
          onStage: props.onStage,
          onUnstage: props.onUnstage,
          onDiscard: props.onDiscard,
        }),
      )
    }
  }

  const actions: ReactNode[] = []
  if (group.id === 'worktree' && props.hasDiscardable) {
    actions.push(
      h(IconButton, {
        key: 'discardAll',
        label: `${t('action.discardAll')}: ${label}`,
        glyph: IconDiscard,
        danger: true,
        disabled: props.busy,
        onClick: () => props.onDiscardAll(group),
      }),
    )
  }
  if (group.id === 'worktree' || group.id === 'untracked') {
    actions.push(
      h(IconButton, {
        key: 'stageAll',
        label: `${t('action.stageAll')}: ${label}`,
        glyph: IconPlus,
        disabled: props.busy,
        onClick: () => props.onStageAll(group),
      }),
    )
  }
  if (group.id === 'staged') {
    actions.push(
      h(IconButton, {
        key: 'unstageAll',
        label: `${t('action.unstageAll')}: ${label}`,
        glyph: IconMinus,
        disabled: props.busy,
        onClick: () => props.onUnstageAll(group),
      }),
    )
  }
  return dom(
    'div',
    { className: 'git-scm-group' },
    dom(
      'div',
      { className: 'git-scm-group-header' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-row-open',
          'aria-expanded': expanded,
          onClick: () => props.onToggle(group.id),
        },
        dom(
          'span',
          {
            className: expanded ? 'git-scm-chevron git-scm-chevron--expanded' : 'git-scm-chevron',
            'aria-hidden': 'true',
          },
          renderIcon(IconChevron, 10),
        ),
        dom('span', { className: 'git-scm-group-label' }, label),
        dom('span', { className: 'git-scm-count' }, String(group.entries.length)),
      ),
      dom('span', { className: 'git-scm-group-actions' }, actions),
    ),
    rows,
  )
}

const MemoChangeGroupSection = safeMemo(ChangeGroupSection)

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>()

interface RepositorySectionProps {
  readonly t: GitScmTranslate
  readonly snapshot: GitRepositorySnapshot
  readonly store: GitScmStore
  readonly onRequestDiscard: (repoId: string, paths: readonly string[]) => void
}

function RepositorySection(props: RepositorySectionProps): ReactNode {
  const { t, snapshot, store, onRequestDiscard } = props
  const repoId = snapshot.repoId
  const slice = useStoreSelector(
    store,
    (state) => ({
      expanded: state.collapsedRepositories[repoId] !== true,
      busy: state.busy[repoId] === true,
      error: state.repositoryErrors[repoId] ?? null,
      listing: (state.changeListing ?? 'list') as GitCommitFileListing,
      collapsedConflicted: state.collapsedGroups[groupKey(repoId, 'conflicted')] === true,
      collapsedStaged: state.collapsedGroups[groupKey(repoId, 'staged')] === true,
      collapsedWorktree: state.collapsedGroups[groupKey(repoId, 'worktree')] === true,
      collapsedUntracked: state.collapsedGroups[groupKey(repoId, 'untracked')] === true,
      collapsedChangeDirs: state.collapsedChangeDirs,
    }),
    shallowEqualRecord,
  )
  const { expanded, busy, listing } = slice
  const branch = branchLabel(snapshot)
  const groups = useMemo(() => groupChanges(snapshot.changes), [snapshot.changes])
  const error = useMemo(
    () => (
      slice.error === null || slice.error.code === 'git-scm/privacy-findings'
        ? null
        : describeError(slice.error)
    ),
    [slice.error],
  )
  const total = changeCount(snapshot.changes)

  const requestDiscard = useCallback(
    (paths: readonly string[]): void => {
      const allowed = discardablePaths(snapshot.changes, paths)
      if (allowed.length > 0) onRequestDiscard(repoId, allowed)
    },
    [snapshot.changes, onRequestDiscard, repoId],
  )

  const collapsedDirsByGroup = useMemo(() => {
    const map = slice.collapsedChangeDirs
    const out: Record<GitChangeGroupId, ReadonlySet<string>> = {
      conflicted: EMPTY_STRING_SET,
      staged: EMPTY_STRING_SET,
      worktree: EMPTY_STRING_SET,
      untracked: EMPTY_STRING_SET,
    }
    if (map === undefined) return out
    const repoPrefix = `${repoId}\u0000`
    const buckets: Partial<Record<GitChangeGroupId, Set<string>>> = {}
    for (const key of Object.keys(map)) {
      if (map[key] !== true || !key.startsWith(repoPrefix)) continue
      const rest = key.slice(repoPrefix.length)
      const sep = rest.indexOf('\u0000')
      if (sep < 0) continue
      const groupId = rest.slice(0, sep) as GitChangeGroupId
      if (groupId !== 'conflicted' && groupId !== 'staged' && groupId !== 'worktree' && groupId !== 'untracked') {
        continue
      }
      let set = buckets[groupId]
      if (set === undefined) {
        set = new Set<string>()
        buckets[groupId] = set
      }
      set.add(rest.slice(sep + 1))
    }
    for (const id of ['conflicted', 'staged', 'worktree', 'untracked'] as const) {
      if (buckets[id] !== undefined) out[id] = buckets[id]!
    }
    return out
  }, [slice.collapsedChangeDirs, repoId])

  const onDraft = useCallback((message: string) => store.setDraft(repoId, message), [store, repoId])
  const onCommit = useCallback(() => store.commit(repoId), [store, repoId])
  const onStageAllAndCommit = useCallback(() => store.stageAllAndCommit(repoId), [store, repoId])
  const onToggleGroup = useCallback((groupId: GitChangeGroupId) => store.toggleGroup(repoId, groupId), [store, repoId])
  const onToggleDir = useCallback(
    (groupId: GitChangeGroupId, dirPath: string) => store.toggleChangeDir(repoId, groupId, dirPath),
    [store, repoId],
  )
  const onStageAll = useCallback((group: GitChangeGroup) => store.stage(repoId, groupPaths(group)), [store, repoId])
  const onUnstageAll = useCallback((group: GitChangeGroup) => store.unstage(repoId, groupPaths(group)), [store, repoId])
  const onDiscardAll = useCallback((group: GitChangeGroup) => requestDiscard(groupPaths(group)), [requestDiscard])
  const onOpenEntry = useCallback(
    (entry: GitChangeEntry) => store.openDiff(repoId, entry.path, entry.area),
    [store, repoId],
  )
  const onStageEntry = useCallback((entry: GitChangeEntry) => store.stage(repoId, [entry.path]), [store, repoId])
  const onUnstageEntry = useCallback((entry: GitChangeEntry) => store.unstage(repoId, [entry.path]), [store, repoId])
  const onDiscardEntry = useCallback((entry: GitChangeEntry) => requestDiscard([entry.path]), [requestDiscard])

  const groupExpanded = (id: GitChangeGroupId): boolean => {
    if (id === 'conflicted') return !slice.collapsedConflicted
    if (id === 'staged') return !slice.collapsedStaged
    if (id === 'worktree') return !slice.collapsedWorktree
    return !slice.collapsedUntracked
  }

  const body = expanded
    ? dom(
        'div',
        { className: 'git-scm-repo-body' },
        h(CommitBox, {
          store,
          t,
          snapshot,
          busy,
          onDraft,
          onCommit,
          onStageAllAndCommit,
        }),
        error === null ? null : h(ErrorNotice, { display: error, t }),
        groups.length === 0
          ? dom('div', { className: 'git-scm-notice' }, t('state.clean'))
          : groups.map((group) => {
              const hasDiscardable =
                group.id === 'worktree' && discardablePaths(snapshot.changes, groupPaths(group)).length > 0
              return h(MemoChangeGroupSection, {
                key: group.id,
                t,
                group,
                expanded: groupExpanded(group.id),
                busy,
                listing,
                collapsedDirs: collapsedDirsByGroup[group.id],
                hasDiscardable,
                onToggle: onToggleGroup,
                onToggleDir,
                onStageAll,
                onUnstageAll,
                onDiscardAll,
                onOpen: onOpenEntry,
                onStage: onStageEntry,
                onUnstage: onUnstageEntry,
                onDiscard: onDiscardEntry,
              })
            }),
      )
    : null

  return dom(
    'section',
    { className: 'git-scm-repo' },
    dom(
      'div',
      { className: 'git-scm-repo-bar' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-repo-header',
          'aria-expanded': expanded,
          onClick: () => {
            store.toggleRepository(repoId)
          },
        },
        dom(
          'span',
          {
            className: expanded ? 'git-scm-chevron git-scm-chevron--expanded' : 'git-scm-chevron',
            'aria-hidden': 'true',
          },
          renderIcon(IconChevron, 12),
        ),
        dom('span', { className: 'git-scm-repo-name', title: repoId }, snapshot.name),
        dom(
          'span',
          { className: 'git-scm-repo-branch', title: t(branch.key, branch.params) },
          renderIcon(IconBranch, 11),
          t(branch.key, branch.params),
        ),
        dom('span', { className: 'git-scm-count', title: String(total) }, String(total)),
      ),
      expanded && total > 0
        ? dom(
            'span',
            { className: 'git-scm-repo-tools', role: 'group', 'aria-label': t('view.changes') },
            h(IconButton, {
              label: t('changes.view.list'),
              glyph: IconList,
              size: 13,
              active: listing === 'list',
              pressed: listing === 'list',
              onClick: () => store.setChangeListing('list'),
            }),
            h(IconButton, {
              label: t('changes.view.tree'),
              glyph: IconTree,
              size: 13,
              active: listing === 'tree',
              pressed: listing === 'tree',
              onClick: () => store.setChangeListing('tree'),
            }),
          )
        : null,
    ),
    body,
  )
}

export const MemoRepositorySection = safeMemo(RepositorySection)
