/**
 * The panel's browsing views: history, branches, and the recorded Git output.
 *
 * Uses `createElement` only — no JSX and no external runtime dependencies beyond
 * `react`.
 * @module @local/dsh-git-scm/client/browse
 */

import {
  createElement,
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FunctionComponent,
  type ReactNode,
} from 'react'

import type {
  GitCommitFileEntry,
  GitLogCommit,
  GitLogSort,
  GitOutputEntry,
  GitRef,
  GitRemoteInfo,
  GitSortDirection,
  GitStashEntry,
} from '../shared/index.js'
import { GIT_LOG_HEAD_REF, GIT_SCM_LOG_LIMITS } from '../shared/index.js'
import { splitPath, statusLabelKey, statusLetter } from './changes.js'
import {
  buildCommitFileTree,
  commitFileKey,
  fileCounts,
  visibleCommitFileRows,
  type GitCommitFileListing,
} from './commit-files.js'
import type { GitScmClientError, GitScmErrorDisplay } from './errors.js'
import { describeError } from './errors.js'
import {
  GIT_LOG_SORTS,
  filterCommits,
  formatCommitDate,
  groupRefs,
  isGraphOrder,
  layoutCommitGraph,
  prepareCommitsForGraph,
  refGroupLabelKey,
  refKindLabelKey,
  refLetter,
  refShortName,
  refsOf,
  relativeTime,
  shortHash,
  sortLabelKey,
  type GitGraphRow,
  type GitRefGroupId,
} from './history.js'
import {
  GIT_OUTPUT_STREAM_ORDER,
  commandLine,
  failedCount,
  formatDuration,
  formatExitCode,
  outputTone,
  type GitOutputTone,
  type GitOutputStreamId,
} from './diagnostics.js'
import {
  IconCheck,
  IconCheckout,
  IconChevron,
  IconClear,
  IconCopy,
  IconEdit,
  IconFolder,
  IconFolderOpen,
  IconList,
  IconRefresh,
  IconSearch,
  IconSortAsc,
  IconSortDesc,
  IconStashPop,
  IconTrash,
  IconTree,
} from './icons.js'
import type { GitScmLocaleKey } from './locales.js'
import type { GitBrowseState, GitCommitFilesState, GitRemoteOperation, GitScmViewId } from './store.js'
import { outputEntryKey } from './store.js'

/** The translate function the seat binds to this plugin's namespace. */
export type GitScmBrowseTranslate = (
  key: GitScmLocaleKey,
  params?: Readonly<Record<string, string | number>>,
) => string

type GitScmGlyph = FunctionComponent<{ readonly size?: number }>

const h = createElement

function safeMemo<P extends object>(component: FunctionComponent<P>): FunctionComponent<P> {
  return typeof memo === 'function' ? (memo(component) as unknown as FunctionComponent<P>) : component
}

type DomProps = Record<string, unknown>

const createDomElement = createElement as unknown as (
  type: string,
  props: DomProps | null,
  ...children: ReactNode[]
) => ReactNode

function dom(type: string, props: DomProps | null, ...children: ReactNode[]): ReactNode {
  return createDomElement(type, props ?? null, ...children)
}

function renderIcon(glyph: GitScmGlyph, size?: number): ReactNode {
  return size === undefined ? h(glyph, {}) : h(glyph, { size })
}

function displayOf(error: GitScmClientError | null): GitScmErrorDisplay {
  return error === null ? { key: 'error.internal', params: {} } : describeError(error)
}

const GRAPH_LANE_WIDTH = 14
const GRAPH_LEFT_PAD = 6

function laneCenterX(laneIndex: number): number {
  return GRAPH_LEFT_PAD + laneIndex * GRAPH_LANE_WIDTH + GRAPH_LANE_WIDTH / 2
}

function graphTrackWidth(lanes: number): number {
  return GRAPH_LEFT_PAD + Math.max(lanes, 1) * GRAPH_LANE_WIDTH + 2
}

function laneColorVar(laneIndex: number): string {
  const slot = ((laneIndex % 6) + 6) % 6
  return `var(--git-scm-lane-color-${String(slot)})`
}

// ── The view switch ──────────────────────────────────────────────────────────

const VIEW_LABEL_KEY: Record<GitScmViewId, GitScmLocaleKey> = {
  changes: 'view.changes',
  history: 'view.history',
  refs: 'view.refs',
  output: 'view.output',
}

export interface ViewSwitchProps {
  readonly t: GitScmBrowseTranslate
  readonly active: GitScmViewId
  readonly views: readonly GitScmViewId[]
  readonly onSelect: (view: GitScmViewId) => void
  /** A count to draw beside a view, or `null` for none. */
  readonly countOf: (view: GitScmViewId) => number | null
}

/**
 * The row of view segments above the panel body.
 *
 * Only actionable counts are surfaced: `changes` shows pending local edits and
 * `output` highlights failed invocations with an error badge.
 */
export function ViewSwitch(props: ViewSwitchProps): ReactNode {
  const { t, active, views } = props
  const segments = views.map((view) => {
    const count = props.countOf(view)
    const isActive = view === active
    const badgeClass =
      view === 'output' ? 'git-scm-view-count git-scm-view-count--error' : 'git-scm-view-count'
    return dom(
      'button',
      {
        key: view,
        type: 'button',
        className: isActive ? 'git-scm-view git-scm-view--active' : 'git-scm-view',
        role: 'tab',
        'aria-selected': isActive,
        'aria-label': t(VIEW_LABEL_KEY[view]),
        onClick: () => {
          props.onSelect(view)
        },
      },
      t(VIEW_LABEL_KEY[view]),
      count === null || count === 0
        ? null
        : dom('span', { className: badgeClass, 'aria-hidden': 'true' }, String(count)),
    )
  })
  return dom('div', { className: 'git-scm-views', role: 'tablist', 'aria-label': t('view.switch') }, segments)
}

// ── Ref badges ───────────────────────────────────────────────────────────────

interface RefBadgeProps {
  readonly t: GitScmBrowseTranslate
  readonly gitRef: GitRef
}

function RefBadge(props: RefBadgeProps): ReactNode {
  const { t, gitRef: ref } = props
  const head = ref.isHead === true
  const classes = ['git-scm-ref']
  if (head) classes.push('git-scm-ref--head')
  if (ref.kind === 'tag') classes.push('git-scm-ref--tag')
  const name = refShortName(ref)
  return dom(
    'span',
    {
      className: classes.join(' '),
      title: `${t(refKindLabelKey(ref.kind))}: ${ref.name}`,
    },
    dom('span', { className: 'git-scm-ref-letter', 'aria-hidden': 'true' }, refLetter(ref.kind)),
    dom('span', { className: 'git-scm-ref-name' }, name),
    head ? dom('span', { className: 'git-scm-mark' }, t('refs.current')) : null,
  )
}

// ── The commit graph ─────────────────────────────────────────────────────────

interface GraphCellProps {
  readonly layout: GitGraphRow | undefined
  readonly lanes: number
  readonly label: string
  readonly merge: boolean
  readonly root: boolean
}

/**
 * Inline SVG commit-graph cell with constant-width strokes (`non-scaling-stroke`),
 * vertical own-lane stems, smooth cubic Bezier fork/merge curves, and a round node.
 */
function GraphCell(props: GraphCellProps): ReactNode {
  const layout = props.layout
  const lane = layout === undefined ? 0 : layout.lane
  const width = graphTrackWidth(props.lanes)
  const svgShapes: ReactNode[] = []

  if (layout !== undefined) {
    for (const col of layout.passLanes) {
      const x = String(laneCenterX(col))
      svgShapes.push(
        dom('line', {
          key: `p${String(col)}`,
          x1: x,
          y1: '0',
          x2: x,
          y2: '100',
          stroke: laneColorVar(col),
          strokeWidth: '1.75',
          vectorEffect: 'non-scaling-stroke',
        }),
      )
    }

    const nodeX = String(laneCenterX(lane))
    if (layout.hasChildAbove) {
      svgShapes.push(
        dom('line', {
          key: 'stem-up',
          x1: nodeX,
          y1: '0',
          x2: nodeX,
          y2: '50',
          stroke: laneColorVar(lane),
          strokeWidth: '1.75',
          vectorEffect: 'non-scaling-stroke',
        }),
      )
    }
    if (layout.hasParentBelow) {
      svgShapes.push(
        dom('line', {
          key: 'stem-down',
          x1: nodeX,
          y1: '50',
          x2: nodeX,
          y2: '100',
          stroke: laneColorVar(lane),
          strokeWidth: '1.75',
          vectorEffect: 'non-scaling-stroke',
        }),
      )
    }

    for (let index = 0; index < layout.directedEdges.length; index += 1) {
      const edge = layout.directedEdges[index]
      if (edge === undefined) continue
      const x1 = String(laneCenterX(edge.fromLane))
      const x2 = String(laneCenterX(edge.toLane))
      const d =
        edge.kind === 'join'
          ? `M ${x1} 0 C ${x1} 32, ${x2} 18, ${x2} 50`
          : `M ${x1} 50 C ${x1} 82, ${x2} 68, ${x2} 100`
      svgShapes.push(
        dom('path', {
          key: `e${String(index)}`,
          d,
          fill: 'none',
          stroke: laneColorVar(edge.colorLane),
          strokeWidth: '1.75',
          strokeLinecap: 'round',
          vectorEffect: 'non-scaling-stroke',
        }),
      )
    }
  }

  const nodeClasses = ['git-scm-graph-node']
  if (props.merge) nodeClasses.push('git-scm-graph-node--merge')
  if (props.root) nodeClasses.push('git-scm-graph-node--root')

  return dom(
    'span',
    {
      className: 'git-scm-graph',
      style: { width: `${String(width)}px` },
      role: 'img',
      'aria-label': props.label,
    },
    dom(
      'svg',
      {
        className: 'git-scm-graph-svg',
        viewBox: `0 0 ${String(width)} 100`,
        preserveAspectRatio: 'none',
        'aria-hidden': 'true',
      },
      svgShapes,
    ),
    dom('span', {
      className: nodeClasses.join(' '),
      style: {
        left: `${String(laneCenterX(lane))}px`,
        '--lane-color': laneColorVar(lane),
      },
      'aria-hidden': 'true',
    }),
  )
}

/**
 * Vertical rail continuation drawn alongside an expanded commit detail panel so
 * active branch lines run uninterrupted into the next commit row.
 */
function GraphContinuation(props: {
  readonly lanes: number
  readonly outgoingLanes: readonly number[]
}): ReactNode {
  const width = graphTrackWidth(props.lanes)
  return dom(
    'span',
    {
      className: 'git-scm-graph git-scm-graph-continuation',
      style: { width: `${String(width)}px` },
      'aria-hidden': 'true',
    },
    dom(
      'svg',
      {
        className: 'git-scm-graph-svg',
        viewBox: `0 0 ${String(width)} 100`,
        preserveAspectRatio: 'none',
        'aria-hidden': 'true',
      },
      props.outgoingLanes.map((col) => {
        const x = String(laneCenterX(col))
        return dom('line', {
          key: `c${String(col)}`,
          x1: x,
          y1: '0',
          x2: x,
          y2: '100',
          stroke: laneColorVar(col),
          strokeWidth: '1.75',
          vectorEffect: 'non-scaling-stroke',
        })
      }),
    ),
  )
}

// ── The commit detail ────────────────────────────────────────────────────────

interface CommitDetailProps {
  readonly t: GitScmBrowseTranslate
  readonly commit: GitLogCommit
}

/**
 * One commit in full: hash (with one-click copy), parents, author, date, refs, and message.
 */
function CommitDetail(props: CommitDetailProps): ReactNode {
  const { t, commit } = props
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    },
    [],
  )

  const copyHash = (): void => {
    const clipboard = (globalThis as { navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } } })
      .navigator?.clipboard
    if (typeof clipboard?.writeText === 'function') {
      void clipboard.writeText(commit.hash).then(
        () => {
          setCopied(true)
          if (timerRef.current !== null) clearTimeout(timerRef.current)
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            setCopied(false)
          }, 1500)
        },
        () => {},
      )
    }
  }

  const parentText = commit.parents.length === 0 ? t('history.noParents') : commit.parents.join('  ')
  const time = relativeTime(commit.date, Date.now())
  const copyLabel = t(copied ? 'history.copiedHash' : 'history.copyHash')
  return dom(
    'div',
    { className: 'git-scm-commit-detail' },
    dom(
      'div',
      { className: 'git-scm-kv' },
      dom('span', { className: 'git-scm-kv-label' }, t('history.hash')),
      dom('span', { className: 'git-scm-kv-value' }, commit.hash),
      dom(
        'button',
        {
          type: 'button',
          className: copied ? 'git-scm-iconbutton git-scm-iconbutton--active' : 'git-scm-iconbutton',
          'aria-label': copyLabel,
          title: copyLabel,
          onClick: copyHash,
        },
        renderIcon(copied ? IconCheck : IconCopy, 12),
      ),
    ),
    dom(
      'div',
      { className: 'git-scm-kv' },
      dom('span', { className: 'git-scm-kv-label' }, t('history.parents')),
      dom('span', { className: 'git-scm-kv-value' }, parentText),
    ),
    dom(
      'div',
      { className: 'git-scm-kv' },
      dom('span', { className: 'git-scm-kv-label' }, t('history.author')),
      dom('span', { className: 'git-scm-kv-value' }, `${commit.author} <${commit.authorEmail}>`),
    ),
    dom(
      'div',
      { className: 'git-scm-kv' },
      dom('span', { className: 'git-scm-kv-label' }, t('history.date')),
      dom(
        'span',
        { className: 'git-scm-kv-value' },
        `${formatCommitDate(commit.date)} (${t(time.key, { count: time.count })})`,
      ),
    ),
    commit.refs.length === 0
      ? null
      : dom(
          'div',
          { className: 'git-scm-kv' },
          dom('span', { className: 'git-scm-kv-label' }, t('history.refs')),
          dom(
            'span',
            { className: 'git-scm-kv-value' },
            commit.refs.map((ref) => ref.name).join(', '),
          ),
        ),
    dom(
      'pre',
      { className: 'git-scm-commit-message' },
      [
        commit.subject,
        typeof commit.body === 'string'
          ? commit.body.trim() === ''
            ? t('history.noMessageBody')
            : commit.body
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    ),
  )
}

// ── One commit's changed files ───────────────────────────────────────────────

interface CommitFilesSectionProps {
  readonly t: GitScmBrowseTranslate
  readonly listing: GitCommitFilesState | null
  readonly mode: GitCommitFileListing
  readonly onListing: (listing: GitCommitFileListing) => void
  readonly onOpenFile: (entry: GitCommitFileEntry) => void
  readonly onRetry: () => void
  readonly collapsed: boolean
  readonly collapsedDirs: ReadonlySet<string>
  readonly onToggleCollapsed: () => void
  readonly onToggleDir: (path: string) => void
}

/**
 * Filename-first label for a changed file in list or tree presentation.
 */
function commitFileLabel(
  t: GitScmBrowseTranslate,
  entry: GitCommitFileEntry,
  showFullPath: boolean,
): readonly ReactNode[] {
  const parts = splitPath(entry.path)
  const counts = fileCounts(entry)
  return [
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
      : dom('span', { className: 'git-scm-file-name' }, parts.base),
    counts === null
      ? null
      : dom(
          'span',
          {
            className: 'git-scm-file-counts',
            'aria-hidden': 'true',
            title: t('history.files.counts', {
              additions: counts.additions,
              deletions: counts.deletions,
            }),
          },
          dom('span', { className: 'git-scm-file-counts-add' }, `+${counts.additions}`),
          dom('span', { className: 'git-scm-file-counts-del' }, `−${counts.deletions}`),
        ),
  ]
}

function CommitFileRow(props: {
  readonly t: GitScmBrowseTranslate
  readonly entry: GitCommitFileEntry
  readonly depth: number
  readonly showFullPath: boolean
  readonly onOpen: () => void
}): ReactNode {
  const { t, entry } = props
  const renameNote = entry.from === undefined ? undefined : t('status.renamedFrom', { path: entry.from })
  return dom(
    'li',
    { className: 'git-scm-file-row', style: depthStyle(props.depth) },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-file-open',
        'aria-label': `${t('diff.heading')}: ${entry.path}`,
        title: renameNote ?? entry.path,
        onClick: props.onOpen,
      },
      ...commitFileLabel(t, entry, props.showFullPath),
    ),
  )
}

function CommitDirRow(props: {
  readonly t: GitScmBrowseTranslate
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly collapsed: boolean
  readonly onToggle: () => void
}): ReactNode {
  const label = props.t('history.files.dir', { path: props.path })
  return dom(
    'li',
    {
      className: 'git-scm-file-row git-scm-file-dir',
      style: depthStyle(props.depth),
    },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-dir-open',
        'aria-expanded': !props.collapsed,
        'aria-label': label,
        title: label,
        onClick: props.onToggle,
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

function depthStyle(depth: number): Record<string, string> {
  return { '--git-scm-depth': String(depth) }
}

function CommitFilesSection(props: CommitFilesSectionProps): ReactNode {
  const { t, listing } = props
  const files = listing === null ? null : listing.files
  const phase = listing === null ? 'idle' : listing.phase
  const fileTree = useMemo(
    () => (files !== null && files.length > 0 && props.mode === 'tree' ? buildCommitFileTree(files) : null),
    [files, props.mode],
  )
  const treeRows = useMemo(
    () => (fileTree === null || props.collapsed ? [] : visibleCommitFileRows(fileTree, props.collapsedDirs)),
    [fileTree, props.collapsed, props.collapsedDirs],
  )
  if (files === null && phase !== 'loading') return null

  const count = files === null ? 0 : files.length
  const countText = t('history.files.count', { count })
  const toggle = (mode: GitCommitFileListing, key: GitScmLocaleKey, glyph: GitScmGlyph): ReactNode => {
    const active = props.mode === mode
    return dom(
      'button',
      {
        type: 'button',
        className: active ? 'git-scm-button git-scm-button--small git-scm-button--active' : 'git-scm-button git-scm-button--small',
        'aria-pressed': active,
        'aria-label': t(key),
        title: t(key),
        onClick: () => {
          props.onListing(mode)
        },
      },
      renderIcon(glyph, 11),
      t(key),
    )
  }

  const heading =
    count === 0
      ? dom('span', { className: 'git-scm-commit-files-title' }, countText)
      : dom(
          'button',
          {
            type: 'button',
            className: 'git-scm-commit-files-title git-scm-commit-files-open',
            'aria-expanded': !props.collapsed,
            'aria-label': countText,
            onClick: props.onToggleCollapsed,
          },
          dom(
            'span',
            {
              className: props.collapsed ? 'git-scm-chevron' : 'git-scm-chevron git-scm-chevron--expanded',
              'aria-hidden': 'true',
            },
            renderIcon(IconChevron, 10),
          ),
          countText,
        )

  const body: ReactNode[] = []
  if (listing !== null && listing.error !== null) {
    const display = displayOf(listing.error)
    body.push(
      dom(
        'div',
        { className: 'git-scm-notice git-scm-notice--error', role: 'alert', key: 'error' },
        dom('span', { className: 'git-scm-notice-title' }, t(display.key, display.params)),
        display.detail === undefined
          ? null
          : dom(
              'details',
              { className: 'git-scm-details' },
              dom('summary', {}, t('action.details')),
              dom('pre', { className: 'git-scm-pre' }, display.detail),
            ),
        dom(
          'div',
          { className: 'git-scm-notice-actions' },
          dom(
            'button',
            { type: 'button', className: 'git-scm-button git-scm-button--small', onClick: props.onRetry },
            t('action.retry'),
          ),
        ),
      ),
    )
  } else if (count === 0 && phase === 'loading') {
    body.push(dom('div', { className: 'git-scm-notice', key: 'loading' }, t('history.files.loading')))
  } else if (count === 0) {
    body.push(dom('div', { className: 'git-scm-notice', key: 'empty' }, t('history.files.empty')))
  } else if (props.collapsed) {
    // Collapsed heading retains the file count.
  } else if (props.mode === 'tree') {
    const rows = treeRows
    body.push(
      dom(
        'ul',
        { className: 'git-scm-file-list', key: 'tree', 'aria-label': t('history.files') },
        rows.map((row) => {
          const node = row.node
          if (node.kind === 'dir') {
            return h(CommitDirRow, {
              key: `d:${node.path}`,
              t,
              path: node.path,
              name: node.name,
              depth: row.depth,
              collapsed: row.collapsed,
              onToggle: () => {
                props.onToggleDir(node.path)
              },
            })
          }
          const entry = node.entry
          if (entry === undefined) return null
          return h(CommitFileRow, {
            key: commitFileKey(entry),
            t,
            entry,
            depth: row.depth,
            showFullPath: false,
            onOpen: () => {
              props.onOpenFile(entry)
            },
          })
        }),
      ),
    )
  } else {
    body.push(
      dom(
        'ul',
        { className: 'git-scm-file-list', key: 'list', 'aria-label': t('history.files') },
        (files ?? []).map((entry) =>
          h(CommitFileRow, {
            key: commitFileKey(entry),
            t,
            entry,
            depth: 0,
            showFullPath: true,
            onOpen: () => {
              props.onOpenFile(entry)
            },
          }),
        ),
      ),
    )
  }

  return dom(
    'div',
    { className: 'git-scm-commit-files' },
    dom(
      'div',
      { className: 'git-scm-commit-files-header' },
      heading,
      props.collapsed && count > 0
        ? null
        : dom(
            'span',
            { className: 'git-scm-commit-files-toggle', role: 'group', 'aria-label': t('history.files') },
            toggle('list', 'history.files.list', IconList),
            toggle('tree', 'history.files.tree', IconTree),
          ),
    ),
    dom('div', {}, body),
  )
}

// ── The history view ─────────────────────────────────────────────────────────

export interface HistoryViewProps {
  readonly t: GitScmBrowseTranslate
  readonly browse: GitBrowseState
  readonly branchOptions: readonly string[]
  readonly onSort: (sort: GitLogSort) => void
  readonly onDirection: (direction: GitSortDirection) => void
  readonly onSearch: (search: string) => void
  readonly onAuthor: (author: string) => void
  readonly onBranch: (branch: string) => void
  readonly onClearFilters: () => void
  readonly onToggleCommit: (hash: string) => void
  readonly onLoadMore: () => void
  readonly onRetry: () => void
  readonly onOpenCommitFile: (commit: GitLogCommit, entry: GitCommitFileEntry) => void
  readonly onFileListing: (listing: GitCommitFileListing) => void
  readonly onToggleFiles: () => void
  readonly onToggleCommitDir: (path: string) => void
  readonly onRetryFiles: (hash: string) => void
  readonly onRevert: ((commit: GitLogCommit) => void) | undefined
  readonly onReset: ((commit: GitLogCommit) => void) | undefined
}

export function HistoryView(props: HistoryViewProps): ReactNode {
  const { t, browse } = props
  const filters = browse.filters
  const [search, setSearch] = useState(filters.search)
  const [author, setAuthor] = useState(filters.author)
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const authorTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (searchTimer.current !== null) return
    setSearch(filters.search)
  }, [filters.search])
  useEffect(() => {
    if (authorTimer.current !== null) return
    setAuthor(filters.author)
  }, [filters.author])

  useEffect(
    () => () => {
      if (searchTimer.current !== null) clearTimeout(searchTimer.current)
      if (authorTimer.current !== null) clearTimeout(authorTimer.current)
    },
    [],
  )

  const debounce = (
    holder: { current: ReturnType<typeof setTimeout> | null },
    run: () => void,
  ): void => {
    if (holder.current !== null) clearTimeout(holder.current)
    holder.current = setTimeout(() => {
      holder.current = null
      run()
    }, 250)
  }

  const commits = browse.commits
  const graph = isGraphOrder(filters.sort, filters.direction)
  const isTextFiltered = Boolean(filters.search.trim() || filters.author.trim())
  const visible = useMemo(
    () => (browse.historyPhase === 'loading' ? filterCommits(commits, filters) : commits),
    [commits, filters, browse.historyPhase],
  )
  const graphCommits = useMemo(
    () => prepareCommitsForGraph(visible, isTextFiltered),
    [visible, isTextFiltered],
  )
  const layout = useMemo(() => layoutCommitGraph(graphCommits), [graphCommits])
  const collapsedDirs = useMemo(
    () => new Set(Object.keys(browse.collapsedCommitDirs)),
    [browse.collapsedCommitDirs],
  )
  const now = useMemo(() => Date.now(), [commits])
  const duplicates = useMemo(() => {
    const seen = new Set<string>()
    let repeated = 0
    for (const commit of commits) {
      if (seen.has(commit.hash)) repeated += 1
      seen.add(commit.hash)
    }
    return repeated
  }, [commits])

  const filtered = Boolean(
    search.trim() ||
      author.trim() ||
      browse.filters.search.trim() ||
      browse.filters.author.trim() ||
      browse.filters.branch,
  )

  const clearAllFilters = (): void => {
    if (searchTimer.current !== null) clearTimeout(searchTimer.current)
    if (authorTimer.current !== null) clearTimeout(authorTimer.current)
    searchTimer.current = null
    authorTimer.current = null
    setSearch('')
    setAuthor('')
    props.onClearFilters()
  }

  const directionLabel = t(filters.direction === 'desc' ? 'history.direction.desc' : 'history.direction.asc')

  const controls = dom(
    'div',
    { className: 'git-scm-history-filters' },
    dom(
      'div',
      { className: 'git-scm-filter-row' },
      dom(
        'span',
        { className: 'git-scm-search-box' },
        dom('span', { className: 'git-scm-search-icon', 'aria-hidden': 'true' }, renderIcon(IconSearch, 12)),
        dom('input', {
          className: 'git-scm-input git-scm-input--search',
          type: 'search',
          value: search,
          placeholder: t('history.searchPlaceholder'),
          'aria-label': t('history.searchLabel'),
          spellCheck: false,
          onChange: (event: { target: { value: string } }) => {
            const value = event.target.value
            setSearch(value)
            debounce(searchTimer, () => {
              props.onSearch(value)
            })
          },
        }),
        search === ''
          ? null
          : dom(
              'button',
              {
                type: 'button',
                className: 'git-scm-iconbutton git-scm-search-clear',
                'aria-label': t('history.clearFilters'),
                onClick: () => {
                  if (searchTimer.current !== null) clearTimeout(searchTimer.current)
                  searchTimer.current = null
                  setSearch('')
                  props.onSearch('')
                },
              },
              renderIcon(IconClear, 11),
            ),
      ),
      dom(
        'select',
        {
          className: 'git-scm-select',
          value: filters.branch,
          'aria-label': t('history.branchLabel'),
          title: t('history.branchLabel'),
          onChange: (event: { target: { value: string } }) => {
            props.onBranch(event.target.value)
          },
        },
        dom('option', { key: '', value: '' }, t('history.branchAll')),
        dom('option', { key: GIT_LOG_HEAD_REF, value: GIT_LOG_HEAD_REF }, t('history.branchCurrent')),
        props.branchOptions.map((name) => dom('option', { key: name, value: name }, name)),
      ),
    ),
    dom(
      'div',
      { className: 'git-scm-filter-row' },
      dom('input', {
        className: 'git-scm-input git-scm-input--search',
        type: 'text',
        value: author,
        placeholder: t('history.authorPlaceholder'),
        'aria-label': t('history.authorLabel'),
        spellCheck: false,
        onChange: (event: { target: { value: string } }) => {
          const value = event.target.value
          setAuthor(value)
          debounce(authorTimer, () => {
            props.onAuthor(value)
          })
        },
      }),
      dom(
        'select',
        {
          className: 'git-scm-select',
          value: filters.sort,
          'aria-label': t('history.sortLabel'),
          title: t('history.sortLabel'),
          onChange: (event: { target: { value: string } }) => {
            const value = event.target.value
            for (const sort of GIT_LOG_SORTS) {
              if (sort === value) props.onSort(sort)
            }
          },
        },
        GIT_LOG_SORTS.map((sort) =>
          dom('option', { key: sort, value: sort }, t(sortLabelKey(sort))),
        ),
      ),
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-toolbar-btn git-scm-toolbar-btn--icon',
          'aria-label': `${t('history.directionLabel')}: ${directionLabel}`,
          title: `${t('history.directionLabel')}: ${directionLabel}`,
          onClick: () => {
            props.onDirection(filters.direction === 'desc' ? 'asc' : 'desc')
          },
        },
        renderIcon(filters.direction === 'desc' ? IconSortDesc : IconSortAsc, 13),
      ),
      filtered
        ? dom(
            'button',
            {
              type: 'button',
              className: 'git-scm-toolbar-btn git-scm-toolbar-btn--icon',
              'aria-label': t('history.clearFilters'),
              title: t('history.clearFilters'),
              onClick: clearAllFilters,
            },
            renderIcon(IconClear, 13),
          )
        : null,
    ),
  )

  const logListRef = useRef<HTMLUListElement | null>(null)
  const [logScroll, setLogScroll] = useState({ scrollTop: 0, height: 600 })
  const hasExpandedCommit = useMemo(
    () => visible.some((commit) => browse.expandedCommits[commit.hash] === true),
    [visible, browse.expandedCommits],
  )
  const virtualizeLog = visible.length > 120 && !hasExpandedCommit

  useEffect(() => {
    if (!virtualizeLog) return
    const listEl = logListRef.current
    if (!listEl) return
    let scroller: HTMLElement | null = listEl.parentElement
    while (scroller && scroller !== document.body) {
      const ov = typeof getComputedStyle === 'function' ? getComputedStyle(scroller).overflowY : ''
      if (ov === 'auto' || ov === 'scroll') break
      scroller = scroller.parentElement
    }
    if (!scroller) return
    let raf = 0
    const update = (): void => {
      raf = 0
      const listOffset = listEl.offsetTop
      const nextTop = Math.max(0, scroller.scrollTop - listOffset)
      const nextH = scroller.clientHeight || 600
      setLogScroll((prev) =>
        Math.abs(prev.scrollTop - nextTop) < 36 && prev.height === nextH
          ? prev
          : { scrollTop: nextTop, height: nextH },
      )
    }
    const onScroll = (): void => {
      if (raf !== 0) return
      raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : (update(), 0)
    }
    update()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      if (raf !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [virtualizeLog])

  const COMMIT_ROW_PX = 46
  const COMMIT_OVERSCAN = 10
  const logStart = virtualizeLog
    ? Math.max(0, Math.floor(logScroll.scrollTop / COMMIT_ROW_PX) - COMMIT_OVERSCAN)
    : 0
  const logEnd = virtualizeLog
    ? Math.min(visible.length, logStart + Math.ceil(logScroll.height / COMMIT_ROW_PX) + COMMIT_OVERSCAN * 2)
    : visible.length

  const rows: ReactNode[] = []
  if (virtualizeLog && logStart > 0) {
    rows.push(
      dom('li', {
        key: '__vtop__',
        'aria-hidden': 'true',
        style: { height: `${String(logStart * COMMIT_ROW_PX)}px`, listStyle: 'none' },
      }),
    )
  }
  for (let index = logStart; index < logEnd; index += 1) {
    const commit = visible[index]
    if (commit === undefined) continue
    rows.push(
      h(MemoCommitRow, {
        key: commit.hash,
        t,
        commit,
        graphRow: layout.rows[index],
        lanes: layout.lanes,
        graph,
        now,
        expanded: browse.expandedCommits[commit.hash] === true,
        selected: browse.selectedCommit === commit.hash,
        commitFiles: browse.commitFiles[commit.hash] ?? null,
        fileListing: browse.fileListing,
        filesCollapsed: browse.filesCollapsed,
        collapsedDirs,
        onFileListing: props.onFileListing,
        onToggleFiles: props.onToggleFiles,
        onToggleCommitDir: props.onToggleCommitDir,
        onOpenCommitFile: props.onOpenCommitFile,
        onRetryFiles: props.onRetryFiles,
        resettable:
          (browse.filters.branch === '' || browse.filters.branch === GIT_LOG_HEAD_REF) &&
          commit.onCurrentBranch !== false,
        onRevert: props.onRevert,
        onReset: props.onReset,
        onToggleCommit: props.onToggleCommit,
      }),
    )
  }
  if (virtualizeLog && logEnd < visible.length) {
    rows.push(
      dom('li', {
        key: '__vbot__',
        'aria-hidden': 'true',
        style: { height: `${String((visible.length - logEnd) * COMMIT_ROW_PX)}px`, listStyle: 'none' },
      }),
    )
  }

  const more = browse.historyNextSkip !== null
  const isServerFiltered = Boolean(browse.filters.search.trim() || browse.filters.author.trim() || browse.filters.branch)
  const body: ReactNode[] = []
  if (browse.historyError !== null) {
    const display = displayOf(browse.historyError)
    body.push(
      dom(
        'div',
        { className: 'git-scm-notice git-scm-notice--error', role: 'alert', key: 'error' },
        dom('span', { className: 'git-scm-notice-title' }, t(display.key, display.params)),
        display.detail === undefined
          ? null
          : dom(
              'details',
              { className: 'git-scm-details' },
              dom('summary', {}, t('action.details')),
              dom('pre', { className: 'git-scm-pre' }, display.detail),
            ),
        dom(
          'div',
          { className: 'git-scm-notice-actions' },
          dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onRetry }, t('action.retry')),
        ),
      ),
    )
  }
  if (browse.historyPhase === 'loading' && visible.length === 0) {
    body.push(dom('div', { className: 'git-scm-notice', key: 'loading' }, t('history.loading')))
  } else if (visible.length === 0 && browse.historyError === null) {
    body.push(
      dom(
        'div',
        { className: 'git-scm-notice', key: 'empty' },
        dom('span', { className: 'git-scm-notice-title' }, t(isServerFiltered ? 'history.filteredEmpty' : 'history.empty')),
        isServerFiltered ? null : dom('span', { className: 'git-scm-notice-hint' }, t('history.emptyHint')),
      ),
    )
  } else {
    body.push(
      dom('ul', { className: 'git-scm-log', key: 'rows', ref: logListRef, 'aria-label': t('view.history') }, rows),
    )
  }
  if (!graph && visible.length > 0) {
    body.push(
      dom('div', { className: 'git-scm-notice', key: 'graph' }, t('history.graphUnavailable')),
    )
  }
  if (browse.revertConflict) {
    body.push(
      dom('div', { className: 'git-scm-notice', key: 'revertConflict' }, t('history.revertConflict')),
    )
  }
  if (duplicates > 0) {
    body.push(dom('div', { className: 'git-scm-notice', key: 'duplicate' }, t('history.duplicate')))
  }
  if (more || (browse.historyTruncated && browse.historyPhase !== 'loading')) {
    body.push(
      more ? dom('div', { className: 'git-scm-notice', key: 'truncated' }, t('history.truncated')) : null,
      more
        ? dom(
            'div',
            { className: 'git-scm-notice-actions', key: 'more', style: { padding: '0 8px 8px' } },
            dom(
              'button',
              {
                type: 'button',
                className: 'git-scm-button',
                disabled: browse.historyPhase === 'loading',
                onClick: props.onLoadMore,
              },
              t('history.loadMore'),
            ),
          )
        : dom(
            'div',
            { className: 'git-scm-readonly', key: 'limit' },
            t('history.limitReached', { count: MAX_LOG_COUNT }),
          ),
    )
  }

  return dom('div', {}, controls, dom('div', {}, body))
}

const MAX_LOG_COUNT = GIT_SCM_LOG_LIMITS.maxCount

interface CommitRowProps {
  readonly t: GitScmBrowseTranslate
  readonly commit: GitLogCommit
  readonly graphRow: GitGraphRow | undefined
  readonly lanes: number
  readonly graph: boolean
  readonly now: number
  readonly expanded: boolean
  readonly selected: boolean
  readonly onToggleCommit: (hash: string) => void
  readonly onRevert: ((commit: GitLogCommit) => void) | undefined
  readonly onReset: ((commit: GitLogCommit) => void) | undefined
  readonly resettable: boolean
  readonly commitFiles: GitCommitFilesState | null
  readonly fileListing: GitCommitFileListing
  readonly filesCollapsed: boolean
  readonly collapsedDirs: ReadonlySet<string>
  readonly onFileListing: (listing: GitCommitFileListing) => void
  readonly onToggleFiles: () => void
  readonly onToggleCommitDir: (path: string) => void
  readonly onOpenCommitFile: (commit: GitLogCommit, entry: GitCommitFileEntry) => void
  readonly onRetryFiles: (hash: string) => void
}

function CommitActions(props: CommitRowProps): ReactNode {
  const { t, commit } = props
  const mergeNote =
    commit.parents.length > 1
      ? dom('span', { className: 'git-scm-commit-meta' }, t('history.merge'))
      : null
  return dom(
    'div',
    { className: 'git-scm-commit-actions' },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-button git-scm-button--small',
        disabled: props.onRevert === undefined,
        onClick: () => props.onRevert?.(commit),
      },
      t('action.revert'),
    ),
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-button git-scm-button--small',
        disabled: props.onReset === undefined || !props.resettable,
        title: props.resettable ? undefined : t('history.resetUnreachable'),
        onClick: () => props.onReset?.(commit),
      },
      t('action.reset'),
    ),
    mergeNote,
  )
}

function CommitRow(props: CommitRowProps): ReactNode {
  const { t, commit } = props
  const time = relativeTime(commit.date, props.now)
  const relative = t(time.key, { count: time.count })
  const refs = refsOf(commit)
  const merge = commit.parents.length > 1
  const root = commit.parents.length === 0
  return dom(
    'li',
    { className: props.selected ? 'git-scm-commit git-scm-commit--selected' : 'git-scm-commit' },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-commit-row',
        'aria-expanded': props.expanded,
        'aria-label': t('history.commitLabel', { hash: shortHash(commit), subject: commit.subject }),
        onClick: () => {
          props.onToggleCommit(commit.hash)
        },
      },
      props.graph
        ? h(GraphCell, {
            layout: props.graphRow,
            lanes: props.lanes,
            label: t('graph.label'),
            merge,
            root,
          })
        : null,
      dom(
        'span',
        { className: 'git-scm-commit-body' },
        dom(
          'span',
          { className: 'git-scm-commit-top' },
          dom('span', { className: 'git-scm-commit-subject', title: commit.subject }, commit.subject),
          refs.length === 0
            ? null
            : dom(
                'span',
                { className: 'git-scm-commit-refs' },
                refs.map((ref) => h(RefBadge, { key: `${ref.kind}:${ref.name}`, t, gitRef: ref })),
              ),
        ),
        dom(
          'span',
          { className: 'git-scm-commit-meta' },
          dom('span', { className: 'git-scm-commit-hash' }, shortHash(commit)),
          dom('span', { className: 'git-scm-commit-author', title: commit.authorEmail }, commit.author),
          dom('span', { className: 'git-scm-commit-time', title: formatCommitDate(commit.date) }, relative),
        ),
      ),
    ),
    props.expanded
      ? dom(
          'div',
          { className: 'git-scm-commit-expanded-row' },
          props.graph
            ? h(GraphContinuation, {
                lanes: props.lanes,
                outgoingLanes: props.graphRow?.outgoingLanes ?? [],
              })
            : null,
          dom(
            'div',
            { className: 'git-scm-commit-expanded' },
            h(CommitActions, props),
            h(CommitDetail, { t, commit }),
            h(CommitFilesSection, {
              t,
              listing: props.commitFiles,
              mode: props.fileListing,
              collapsed: props.filesCollapsed,
              collapsedDirs: props.collapsedDirs,
              onToggleCollapsed: props.onToggleFiles,
              onToggleDir: props.onToggleCommitDir,
              onListing: props.onFileListing,
              onOpenFile: (entry) => {
                props.onOpenCommitFile(commit, entry)
              },
              onRetry: () => {
                props.onRetryFiles(commit.hash)
              },
            }),
          ),
        )
      : null,
  )
}

const MemoCommitRow = safeMemo(CommitRow)

// ── The refs view ────────────────────────────────────────────────────────────

export interface RefsToolbarProps {
  readonly t: GitScmBrowseTranslate
  readonly busy: boolean
  readonly onFetch: () => void
  readonly onPull: () => void
  readonly onPush: () => void
  readonly onPushSetUpstream?: () => void
  readonly onSync: () => void
  readonly onNewBranch: () => void
  readonly onClone: () => void
  readonly onStash: () => void
  readonly onAddRemote?: () => void
  readonly onPullFrom?: () => void
  readonly onInit?: () => void
}

/**
 * Minimalist single-row toolbar: keeps primary `Fetch`, `Pull`, `Push`, and
 * `New Branch` inline, and tucks secondary setup/sync actions (`Pull & Push`,
 * `Pull from remote…`, `Push and set upstream`, `Stash`, `Add remote`, `Init`,
 * `Clone…`) into a clean `⋯` overflow menu.
 */
export function RefsToolbar(props: RefsToolbarProps): ReactNode {
  const { t, busy } = props
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    if (busy && moreOpen) setMoreOpen(false)
  }, [busy, moreOpen])

  useEffect(() => {
    if (!moreOpen) return
    const node = moreRef.current
    const doc = node?.ownerDocument
    if (!node || !doc) return
    const onPointerDown = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && node.contains(target)) return
      setMoreOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMoreOpen(false)
      }
    }
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [moreOpen])

  const inlineAction = (
    label: GitScmLocaleKey,
    hint: GitScmLocaleKey,
    onClick?: () => void,
  ): ReactNode =>
    onClick === undefined
      ? null
      : dom(
          'span',
          { className: 'git-scm-toolbar-action', key: label, title: t(hint) },
          dom(
            'button',
            {
              type: 'button',
              className: 'git-scm-toolbar-btn',
              'aria-label': t(label),
              onClick,
              disabled: busy,
            },
            t(label),
          ),
        )

  const menuAction = (
    label: GitScmLocaleKey,
    hint: GitScmLocaleKey,
    onClick?: () => void,
  ): ReactNode =>
    onClick === undefined
      ? null
      : dom(
          'span',
          { className: 'git-scm-toolbar-action git-scm-toolbar-menu-action', key: label, title: t(hint) },
          dom(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: 'git-scm-menu-item git-scm-toolbar-menu-item',
              'aria-label': t(label),
              onClick: () => {
                setMoreOpen(false)
                onClick()
              },
              disabled: busy,
            },
            t(label),
          ),
        )

  const primaryActions = [
    inlineAction('action.fetch', 'refs.hint.fetch', props.onFetch),
    inlineAction('action.pull', 'refs.hint.pull', props.onPull),
    inlineAction('action.push', 'refs.hint.push', props.onPush),
    inlineAction('action.newBranch', 'refs.hint.newBranch', props.onNewBranch),
  ].filter((item): item is ReactNode => item !== null)

  const secondaryActions = [
    menuAction('action.pullFrom', 'refs.hint.pullFrom', props.onPullFrom),
    menuAction('action.pushSetUpstream', 'refs.hint.pushSetUpstream', props.onPushSetUpstream),
    menuAction('action.sync', 'refs.hint.sync', props.onSync),
    menuAction('action.stash', 'refs.hint.stash', props.onStash),
    menuAction('remote.add', 'refs.hint.addRemote', props.onAddRemote),
    menuAction('action.initRepository', 'action.initRepository', props.onInit),
    menuAction('action.clone', 'refs.hint.clone', props.onClone),
  ].filter((item): item is ReactNode => item !== null)

  return dom(
    'div',
    { className: 'git-scm-refs-toolbar', role: 'toolbar', 'aria-label': t('refs.actionsLabel') },
    dom(
      'span',
      { className: 'git-scm-refs-toolbar-row git-scm-refs-toolbar-primary' },
      ...primaryActions,
      secondaryActions.length === 0
        ? null
        : dom(
            'span',
            { className: 'git-scm-toolbar-more', ref: moreRef },
            dom(
              'button',
              {
                type: 'button',
                className: moreOpen
                  ? 'git-scm-toolbar-btn git-scm-toolbar-more-btn git-scm-button--active'
                  : 'git-scm-toolbar-btn git-scm-toolbar-more-btn',
                'aria-haspopup': 'menu',
                'aria-expanded': moreOpen,
                'aria-label': t('action.more'),
                title: t('action.more'),
                disabled: busy,
                onClick: () => setMoreOpen((open) => !open),
              },
              '⋯',
            ),
            dom(
              'div',
              {
                className: 'git-scm-toolbar-menu',
                role: 'menu',
                'aria-label': t('action.more'),
                hidden: !moreOpen,
              },
              ...secondaryActions,
            ),
          ),
    ),
  )
}

function refsNotice(t: GitScmBrowseTranslate, key: string, error: GitScmClientError, retry?: () => void): ReactNode {
  const display = describeError(error)
  return dom(
    'div',
    { className: 'git-scm-notice git-scm-notice--error', role: 'alert', key },
    dom('span', { className: 'git-scm-notice-title' }, t(display.key, display.params)),
    display.detail === undefined
      ? null
      : dom(
          'details',
          { className: 'git-scm-details' },
          dom('summary', {}, t('action.details')),
          dom('pre', { className: 'git-scm-pre' }, display.detail),
        ),
    retry === undefined
      ? null
      : dom(
          'div',
          { className: 'git-scm-notice-actions' },
          dom('button', { type: 'button', className: 'git-scm-button', onClick: retry }, t('action.retry')),
        ),
  )
}

export interface RefsViewProps {
  readonly t: GitScmBrowseTranslate
  readonly browse: GitBrowseState
  readonly busy: boolean
  readonly remoteOperation?: GitRemoteOperation | undefined
  readonly onToggleGroup: (group: GitRefGroupId) => void
  readonly onRetry: () => void
  readonly onFetch?: () => void
  readonly onPull?: () => void
  readonly onPush?: () => void
  readonly onPushSetUpstream?: () => void
  readonly onSync?: () => void
  readonly onNewBranch?: () => void
  readonly onClone?: () => void
  readonly onStash?: () => void
  readonly onAddRemote?: () => void
  readonly onEditRemote?: (name: string) => void
  readonly onPullFrom?: () => void
  readonly onCheckout?: (branch: string) => void
  readonly onRenameBranch?: (branch: string) => void
  readonly onDeleteBranch?: (branch: string, force: boolean) => void
  readonly onStashPop?: (index: number) => void
  readonly onRefreshStash?: () => void
}

export function RefsView(props: RefsViewProps): ReactNode {
  const { t, browse } = props
  const groups = useMemo(() => groupRefs(browse.refs), [browse.refs])
  const onEdit = props.onFetch === undefined ? undefined : props.onEditRemote
  const body: ReactNode[] = []

  if (props.onFetch !== undefined) {
    body.push(
      h(RefsToolbar, {
        key: 'toolbar',
        t,
        busy: props.busy,
        onFetch: props.onFetch,
        onPull: props.onPull ?? (() => {}),
        onPush: props.onPush ?? (() => {}),
        ...(props.onPushSetUpstream === undefined ? {} : { onPushSetUpstream: props.onPushSetUpstream }),
        onSync: props.onSync ?? (() => {}),
        onNewBranch: props.onNewBranch ?? (() => {}),
        onClone: props.onClone ?? (() => {}),
        onStash: props.onStash ?? (() => {}),
        ...(props.onAddRemote === undefined ? {} : { onAddRemote: props.onAddRemote }),
        ...(props.onPullFrom === undefined ? {} : { onPullFrom: props.onPullFrom }),
      }),
    )
    if (props.remoteOperation?.phase === 'running') {
      body.push(
        dom('div', {
          className: 'git-scm-remote-progress',
          key: 'remote-progress',
          role: 'progressbar',
          'aria-label': t('refs.remoteProgress'),
        }),
      )
    } else if (props.remoteOperation?.phase === 'failed') {
      body.push(refsNotice(t, 'remote-error', props.remoteOperation.error))
    }
  } else {
    body.push(dom('div', { className: 'git-scm-readonly', key: 'readonly' }, t('refs.readOnly')))
  }

  if (props.onStashPop !== undefined && browse.stashPhase !== 'idle') {
    body.push(
      h(StashSection, {
        key: 'stash',
        t,
        entries: browse.stashes,
        phase: browse.stashPhase,
        error: browse.stashError,
        expanded: browse.collapsedRefGroups['stash'] !== true,
        onToggle: () => {
          props.onToggleGroup('stash' as GitRefGroupId)
        },
        onRefresh: props.onRefreshStash ?? (() => {}),
        onPop: props.onStashPop,
      }),
    )
  }

  if (browse.refsError !== null) {
    body.push(refsNotice(t, 'error', browse.refsError, props.onRetry))
  }

  if (browse.refsPhase === 'loading' && browse.refs === null) {
    body.push(dom('div', { className: 'git-scm-notice', key: 'loading' }, t('refs.loading')))
  } else if (groups.length === 0 && browse.refsError === null) {
    body.push(dom('div', { className: 'git-scm-notice', key: 'empty' }, t('refs.empty')))
  } else {
    for (const group of groups) {
      const label = t(refGroupLabelKey(group.id))
      const expanded = browse.collapsedRefGroups[group.id] !== true
      const rows: ReactNode[] = group.remotes.map((remote) =>
        h(RemoteRow, {
          key: `remote:${remote.name}`,
          t,
          remote,
          busy: props.busy,
          onEdit,
        }),
      )
      for (const ref of group.refs) {
        if (group.id === 'branches') {
          rows.push(
            h(BranchActionRow, {
              key: `${ref.kind}:${ref.name}`,
              t,
              gitRef: ref,
              busy: props.busy,
              onCheckout: props.onCheckout,
              onRename: props.onRenameBranch,
              onDelete: props.onDeleteBranch,
            }),
          )
        } else {
          rows.push(h(RefRow, { key: `${ref.kind}:${ref.name}`, t, gitRef: ref }))
        }
      }
      body.push(
        dom(
          'div',
          { className: 'git-scm-ref-group', key: group.id },
          dom(
            'div',
            { className: 'git-scm-ref-group-header' },
            dom(
              'button',
              {
                type: 'button',
                className: 'git-scm-row-open',
                'aria-expanded': expanded,
                onClick: () => {
                  props.onToggleGroup(group.id)
                },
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
              dom('span', { className: 'git-scm-count' }, String(rows.length)),
            ),
          ),
          expanded ? dom('ul', { className: 'git-scm-ref-list' }, rows) : null,
        ),
      )
    }
  }

  return dom('div', {}, body)
}

interface RefRowProps {
  readonly t: GitScmBrowseTranslate
  readonly gitRef: GitRef
}

function RefRow(props: RefRowProps): ReactNode {
  const { t, gitRef: ref } = props
  const head = ref.isHead === true
  return dom(
    'li',
    { className: head ? 'git-scm-ref-row git-scm-ref-row--head' : 'git-scm-ref-row' },
    dom('span', { className: 'git-scm-ref-letter', 'aria-hidden': 'true', title: t(refKindLabelKey(ref.kind)) }, refLetter(ref.kind)),
    dom('span', { className: 'git-scm-ref-row-name', title: ref.name }, ref.name),
    head ? dom('span', { className: 'git-scm-mark git-scm-mark--head' }, t('refs.current')) : null,
    dom('span', { className: 'git-scm-ref-row-hash' }, ref.hash.slice(0, 8)),
  )
}

interface RemoteRowProps {
  readonly t: GitScmBrowseTranslate
  readonly remote: GitRemoteInfo
  readonly busy: boolean
  readonly onEdit: ((name: string) => void) | undefined
}

function RemoteRow(props: RemoteRowProps): ReactNode {
  const { t, remote, onEdit } = props
  return dom(
    'li',
    { className: 'git-scm-remote' },
    dom(
      'div',
      { className: 'git-scm-remote-heading' },
      dom('span', { className: 'git-scm-remote-name' }, remote.name),
      onEdit === undefined
        ? null
        : dom(
            'button',
            {
              type: 'button',
              className: 'git-scm-button git-scm-button--small',
              'aria-label': t('remote.editNamed', { name: remote.name }),
              disabled: props.busy,
              onClick: () => onEdit(remote.name),
            },
            renderIcon(IconEdit, 11),
            t('remote.edit'),
          ),
    ),
    dom('span', { className: 'git-scm-remote-url' }, t('refs.fetchUrl', { url: remote.fetchUrl })),
    remote.pushUrl === remote.fetchUrl
      ? null
      : dom('span', { className: 'git-scm-remote-url' }, t('refs.pushUrl', { url: remote.pushUrl })),
  )
}

// ── The Git output view ──────────────────────────────────────────────────────

export interface OutputViewProps {
  readonly t: GitScmBrowseTranslate
  readonly browse: GitBrowseState
  readonly onRefresh: () => void
  readonly onToggle: (key: string) => void
}

export function OutputView(props: OutputViewProps): ReactNode {
  const { t, browse } = props
  const entries = browse.output
  const failures = failedCount(entries)
  const head = dom(
    'div',
    { className: 'git-scm-filters' },
    dom(
      'span',
      { className: 'git-scm-field-label', style: { flex: 1 } },
      entries.length === 0
        ? t('view.output')
        : t('output.failureSummary', { count: failures, total: entries.length }),
    ),
    h(OutputRefreshButton, { t, onRefresh: props.onRefresh, busy: browse.outputPhase === 'loading' }),
  )

  const body = renderOutputRecords(t, browse, props.onToggle)
  return dom('div', {}, head, dom('div', {}, body))
}

function renderOutputRecords(
  t: GitScmBrowseTranslate,
  browse: GitBrowseState,
  onToggle: (key: string) => void,
): ReactNode[] {
  const entries = browse.output
  const body: ReactNode[] = []
  if (browse.outputError !== null) {
    const display = displayOf(browse.outputError)
    body.push(
      dom(
        'div',
        { className: 'git-scm-notice git-scm-notice--error', role: 'alert', key: 'error' },
        dom('span', { className: 'git-scm-notice-title' }, t(display.key, display.params)),
        display.detail === undefined
          ? null
          : dom(
              'details',
              { className: 'git-scm-details' },
              dom('summary', {}, t('action.details')),
              dom('pre', { className: 'git-scm-pre' }, display.detail),
            ),
      ),
    )
  }
  if (browse.outputPhase === 'loading' && entries.length === 0) {
    body.push(dom('div', { className: 'git-scm-notice', key: 'loading' }, t('output.loading')))
  } else if (entries.length === 0 && browse.outputError === null) {
    body.push(dom('div', { className: 'git-scm-notice', key: 'empty' }, t('output.empty')))
  } else {
    body.push(
      dom(
        'ul',
        { className: 'git-scm-output-list', key: 'list', 'aria-label': t('output.listLabel') },
        entries.map((entry) => {
          const key = outputEntryKey(entry)
          return h(OutputEntryRow, {
            key,
            t,
            entry,
            open: browse.openOutputEntry === key,
            onToggle: () => {
              onToggle(key)
            },
          })
        }),
      ),
    )
  }
  return body
}

export interface OutputDockProps {
  readonly t: GitScmBrowseTranslate
  readonly browse: GitBrowseState
  readonly open: boolean
  readonly hasRecentFailure?: boolean
  readonly repositories?: readonly { readonly repoId: string; readonly name: string }[]
  readonly onSelectRepository?: (repoId: string) => void
  readonly onToggleOpen: () => void
  readonly onRefresh: () => void
  readonly onToggleEntry: (key: string) => void
}

/**
 * Collapsible, drag-resizable Git Output dock pinned to the bottom of the sidebar.
 */
export function OutputDock(props: OutputDockProps): ReactNode {
  const { t, browse, open } = props
  const dockRef = useRef<HTMLElement | null>(null)
  const [heightPx, setHeightPx] = useState<number | null>(null)
  const dragState = useRef<{
    readonly pointerId: number
    readonly startY: number
    readonly startHeight: number
    readonly maxHeight: number
  } | null>(null)
  const rafRef = useRef<number | null>(null)
  const pendingHeightRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    },
    [],
  )

  const cancelPendingDragFrame = (commitFinal: boolean): void => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (commitFinal && pendingHeightRef.current !== null) {
      setHeightPx(pendingHeightRef.current)
    }
    pendingHeightRef.current = null
  }

  const entries = browse.output
  const recordedFailures = failedCount(entries)
  const errorCount = recordedFailures > 0 ? recordedFailures : props.hasRecentFailure === true ? 1 : 0

  const clampHeight = (raw: number, maxOverride?: number): number => {
    const parentHeight = dockRef.current?.parentElement?.getBoundingClientRect().height ?? 560
    const maxHeight = maxOverride ?? Math.max(140, Math.floor(parentHeight * 0.75))
    return Math.min(maxHeight, Math.max(96, Math.round(raw)))
  }

  const dockStyle =
    open && heightPx !== null ? { height: `${String(heightPx)}px` } : undefined

  return dom(
    'section',
    {
      ref: dockRef,
      className: open ? 'git-scm-output-dock git-scm-output-dock--open' : 'git-scm-output-dock',
      'aria-label': t('output.dockTitle'),
      ...(dockStyle === undefined ? {} : { style: dockStyle }),
    },
    open
      ? dom('div', {
          className: 'git-scm-output-sash',
          role: 'separator',
          'aria-orientation': 'horizontal',
          'aria-label': t('output.resize'),
          title: t('output.resize'),
          tabIndex: 0,
          onPointerDown: (event: {
            pointerId: number
            clientY: number
            currentTarget: { setPointerCapture?: (id: number) => void }
            preventDefault: () => void
          }) => {
            event.preventDefault()
            event.currentTarget.setPointerCapture?.(event.pointerId)
            const currentHeight = dockRef.current?.getBoundingClientRect().height ?? 200
            const parentHeight = dockRef.current?.parentElement?.getBoundingClientRect().height ?? 560
            dragState.current = {
              pointerId: event.pointerId,
              startY: event.clientY,
              startHeight: currentHeight,
              maxHeight: Math.max(140, Math.floor(parentHeight * 0.75)),
            }
          },
          onPointerMove: (event: { pointerId: number; clientY: number }) => {
            const drag = dragState.current
            if (drag === null || drag.pointerId !== event.pointerId) return
            const delta = drag.startY - event.clientY
            const nextHeight = clampHeight(drag.startHeight + delta, drag.maxHeight)
            pendingHeightRef.current = nextHeight
            if (typeof requestAnimationFrame === 'function') {
              if (rafRef.current === null) {
                rafRef.current = requestAnimationFrame(() => {
                  rafRef.current = null
                  const pending = pendingHeightRef.current
                  pendingHeightRef.current = null
                  if (pending !== null) setHeightPx(pending)
                })
              }
            } else {
              pendingHeightRef.current = null
              setHeightPx(nextHeight)
            }
          },
          onPointerUp: (event: { pointerId: number }) => {
            if (dragState.current?.pointerId === event.pointerId) {
              dragState.current = null
              cancelPendingDragFrame(true)
            }
          },
          onPointerCancel: () => {
            dragState.current = null
            cancelPendingDragFrame(false)
          },
          onKeyDown: (event: { key: string; preventDefault: () => void }) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            const base = heightPx ?? (dockRef.current?.getBoundingClientRect().height ?? 200)
            setHeightPx(clampHeight(base + (event.key === 'ArrowUp' ? 24 : -24)))
          },
        })
      : null,
    dom(
      'div',
      { className: 'git-scm-output-dock-bar' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-output-dock-toggle',
          'aria-expanded': open,
          onClick: props.onToggleOpen,
        },
        dom(
          'span',
          {
            className: open ? 'git-scm-chevron git-scm-chevron--expanded' : 'git-scm-chevron',
            'aria-hidden': 'true',
          },
          renderIcon(IconChevron, 10),
        ),
        dom('span', { className: 'git-scm-output-dock-title' }, t('output.dockTitle')),
        errorCount > 0
          ? dom('span', { className: 'git-scm-view-count git-scm-view-count--error' }, String(errorCount))
          : open && entries.length > 0
            ? dom('span', { className: 'git-scm-count' }, String(entries.length))
            : null,
      ),
      open && props.repositories !== undefined && props.repositories.length > 1 && props.onSelectRepository !== undefined
        ? dom(
            'select',
            {
              className: 'git-scm-select git-scm-output-repo-select',
              value: browse.repoId ?? '',
              'aria-label': t('panel.heading'),
              onChange: (event: { target: { value: string } }) => {
                if (event.target.value !== '') props.onSelectRepository?.(event.target.value)
              },
            },
            props.repositories.map((repo) =>
              dom('option', { key: repo.repoId, value: repo.repoId }, repo.name),
            ),
          )
        : null,
      open
        ? h(OutputRefreshButton, {
            t,
            onRefresh: props.onRefresh,
            busy: browse.outputPhase === 'loading',
          })
        : null,
    ),
    open
      ? dom(
          'div',
          { className: 'git-scm-output-dock-body' },
          renderOutputRecords(t, browse, props.onToggleEntry),
        )
      : null,
  )
}

interface OutputRefreshButtonProps {
  readonly t: GitScmBrowseTranslate
  readonly busy: boolean
  readonly onRefresh: () => void
}

function OutputRefreshButton(props: OutputRefreshButtonProps): ReactNode {
  const attributes: DomProps = {
    type: 'button',
    className: props.busy ? 'git-scm-iconbutton git-scm-iconbutton--spinning' : 'git-scm-iconbutton',
    'aria-label': props.t('output.refresh'),
    title: props.t('output.refresh'),
    onClick: props.onRefresh,
  }
  if (props.busy) attributes['disabled'] = true
  return dom('button', attributes, renderIcon(IconRefresh))
}

interface OutputEntryRowProps {
  readonly t: GitScmBrowseTranslate
  readonly entry: GitOutputEntry
  readonly open: boolean
  readonly onToggle: () => void
}

const OUTPUT_TONE_LABEL_KEY: Record<GitOutputTone, GitScmLocaleKey> = {
  ok: 'output.state.ok',
  failed: 'output.state.failed',
  timedOut: 'output.state.timedOut',
}

function OutputEntryRow(props: OutputEntryRowProps): ReactNode {
  const { t, entry } = props
  const tone = outputTone(entry)
  const titleId = useId()
  return dom(
    'li',
    { className: `git-scm-output-entry git-scm-output-entry--${tone}` },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-output-head',
        'aria-expanded': props.open,
        'aria-describedby': titleId,
        onClick: props.onToggle,
      },
      dom('span', { className: 'git-scm-output-state', 'aria-hidden': 'true' }, tone === 'ok' ? '✓' : '!'),
      dom('span', { className: 'git-scm-output-command', title: commandLine(entry.args) }, commandLine(entry.args)),
      dom(
        'span',
        { className: 'git-scm-output-meta' },
        dom('span', { id: titleId }, t(OUTPUT_TONE_LABEL_KEY[tone])),
        dom('span', {}, t('output.exitCode', { code: formatExitCode(entry) })),
        dom('span', {}, t('output.duration', { duration: formatDuration(entry.durationMs) })),
        dom('span', {}, t('output.startedAt', { time: formatCommitDate(entry.at) })),
      ),
    ),
    props.open ? h(OutputEntryBody, { t, entry }) : null,
  )
}

interface OutputEntryBodyProps {
  readonly t: GitScmBrowseTranslate
  readonly entry: GitOutputEntry
}

function OutputEntryBody(props: OutputEntryBodyProps): ReactNode {
  const { t, entry } = props
  if (entry.stdout === '' && entry.stderr === '') {
    return dom('div', { className: 'git-scm-output-body' }, dom('div', { className: 'git-scm-notice' }, t('output.noOutput')))
  }
  const text: Record<GitOutputStreamId, string> = { stdout: entry.stdout, stderr: entry.stderr }
  const label: Record<GitOutputStreamId, GitScmLocaleKey> = {
    stdout: 'output.stdout',
    stderr: 'output.stderr',
  }
  const blocks: ReactNode[] = []
  for (const stream of GIT_OUTPUT_STREAM_ORDER) {
    if (text[stream] === '') continue
    blocks.push(
      dom('span', { className: 'git-scm-stream-label', key: `${stream}-label` }, t(label[stream])),
      dom(
        'pre',
        { className: `git-scm-stream git-scm-stream--${stream}`, key: stream },
        text[stream],
      ),
    )
  }
  return dom('div', { className: 'git-scm-output-body' }, blocks)
}

// ── Stage 3: branch hover ghost actions and collapsible stash section ─────────

interface BranchActionRowProps {
  readonly t: GitScmBrowseTranslate
  readonly gitRef: GitRef
  readonly busy: boolean
  readonly onCheckout: ((branch: string) => void) | undefined
  readonly onRename: ((branch: string) => void) | undefined
  readonly onDelete: ((branch: string, force: boolean) => void) | undefined
}

/**
 * Local branch row with hover/focus-revealed ghost icon buttons — keeping branch
 * names wide and readable while removing the permanent red Delete button wall.
 */
function BranchActionRow(props: BranchActionRowProps): ReactNode {
  const { t, gitRef: ref } = props
  const head = ref.isHead === true
  const ghostIcon = (
    label: string,
    glyph: GitScmGlyph,
    onClick: () => void,
    key: string,
    disabled: boolean,
    danger = false,
  ): ReactNode =>
    dom(
      'button',
      {
        type: 'button',
        className: danger ? 'git-scm-iconbutton git-scm-iconbutton--danger' : 'git-scm-iconbutton',
        key,
        'aria-label': `${label}: ${ref.name}`,
        title: label,
        onClick,
        disabled,
      },
      renderIcon(glyph, 13),
    )

  return dom(
    'li',
    { className: head ? 'git-scm-ref-row git-scm-ref-row--head' : 'git-scm-ref-row' },
    dom('span', { className: 'git-scm-ref-letter', 'aria-hidden': 'true', title: t(refKindLabelKey(ref.kind)) }, refLetter(ref.kind)),
    dom('span', { className: 'git-scm-ref-row-name', title: ref.name }, ref.name),
    head ? dom('span', { className: 'git-scm-mark git-scm-mark--head' }, t('refs.current')) : null,
    dom('span', { className: 'git-scm-ref-row-hash' }, ref.hash.slice(0, 8)),
    dom(
      'span',
      { className: 'git-scm-ref-row-actions' },
      ghostIcon(t('action.checkout'), IconCheckout, () => props.onCheckout?.(ref.name), 'checkout', props.busy || head || props.onCheckout === undefined),
      ghostIcon(t('action.rename'), IconEdit, () => props.onRename?.(ref.name), 'rename', props.busy || props.onRename === undefined),
      ghostIcon(t('action.delete'), IconTrash, () => props.onDelete?.(ref.name, false), 'delete', props.busy || head || props.onDelete === undefined, true),
    ),
  )
}

interface StashSectionProps {
  readonly t: GitScmBrowseTranslate
  readonly entries: readonly GitStashEntry[]
  readonly phase: 'idle' | 'loading' | 'ready' | 'failed'
  readonly error: GitScmClientError | null
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly onRefresh: () => void
  readonly onPop: (index: number) => void
}

/**
 * Collapsible stash group with dedicated refresh glyph and hover-revealed pop action.
 */
function StashSection(props: StashSectionProps): ReactNode {
  const { t, entries, expanded } = props
  const rows: ReactNode[] = []
  if (expanded) {
    if (props.phase === 'loading' && entries.length === 0) {
      rows.push(dom('div', { className: 'git-scm-notice', key: 'loading' }, t('stash.loading')))
    } else if (props.phase === 'failed' && entries.length === 0) {
      rows.push(dom('div', { className: 'git-scm-notice', key: 'failed' }, t('stash.listFailed')))
    } else if (entries.length === 0) {
      rows.push(dom('div', { className: 'git-scm-notice', key: 'empty' }, t('stash.empty')))
    } else {
      rows.push(
        dom(
          'ul',
          { className: 'git-scm-ref-list', key: 'list' },
          entries.map((entry) =>
            dom(
              'li',
              { className: 'git-scm-ref-row', key: entry.index },
              dom('span', { className: 'git-scm-ref-letter', 'aria-hidden': 'true' }, 'S'),
              dom('span', { className: 'git-scm-ref-row-name', title: entry.message }, entry.message === '' ? t('stash.unnamed') : entry.message),
              dom('span', { className: 'git-scm-ref-row-hash' }, entry.hash.slice(0, 8)),
              dom(
                'span',
                { className: 'git-scm-ref-row-actions' },
                dom(
                  'button',
                  {
                    type: 'button',
                    className: 'git-scm-button git-scm-button--small',
                    title: t('stash.pop'),
                    onClick: () => {
                      props.onPop(entry.index)
                    },
                  },
                  renderIcon(IconStashPop, 12),
                  t('stash.pop'),
                ),
              ),
            ),
          ),
        ),
      )
    }
  }

  return dom(
    'div',
    { className: 'git-scm-ref-group' },
    dom(
      'div',
      { className: 'git-scm-ref-group-header' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-row-open',
          'aria-expanded': expanded,
          onClick: props.onToggle,
        },
        dom(
          'span',
          {
            className: expanded ? 'git-scm-chevron git-scm-chevron--expanded' : 'git-scm-chevron',
            'aria-hidden': 'true',
          },
          renderIcon(IconChevron, 10),
        ),
        dom('span', { className: 'git-scm-group-label' }, t('stash.title', { count: entries.length })),
        dom('span', { className: 'git-scm-count' }, String(entries.length)),
      ),
      dom(
        'button',
        {
          type: 'button',
          className: props.phase === 'loading' ? 'git-scm-iconbutton git-scm-iconbutton--spinning' : 'git-scm-iconbutton',
          'aria-label': t('stash.refresh'),
          title: t('stash.refresh'),
          disabled: props.phase === 'loading',
          onClick: props.onRefresh,
        },
        renderIcon(IconRefresh, 13),
      ),
    ),
    ...rows,
  )
}
