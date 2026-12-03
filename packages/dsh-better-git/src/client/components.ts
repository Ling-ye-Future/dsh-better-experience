/**
 * The panel's React components: title bar, repository change sections (list and
 * tree), compact commit box, full-loop diff panel, and root layout.
 *
 * Uses `createElement` only — no JSX and no external runtime dependencies beyond
 * `react`. All modal dialogs live in `./dialogs.js`.
 * @module @local/dsh-git-scm/client/components
 */

import {
  createElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FunctionComponent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'

import type {
  GitChangeEntry,
  GitCommitFileEntry,
  GitRepositorySnapshot,
  GitResetMode,
  GitShowFileValue,
} from '../shared/index.js'
import {
  HistoryView,
  OutputDock,
  OutputView,
  RefsView,
  ViewSwitch,
  type GitScmBrowseTranslate,
} from './browse.js'
import {
  areaDiffEntries,
  branchLabel,
  canDiscard,
  canStage,
  canUnstage,
  changeCount,
  changeIdentity,
  discardablePaths,
  groupChanges,
  groupLabelKey,
  groupPaths,
  splitPath,
  statusLabelKey,
  statusLetter,
  type GitChangeGroup,
  type GitChangeGroupId,
} from './changes.js'
import {
  buildPathTree,
  commitFileKey,
  fileCounts,
  visiblePathTreeRows,
  type GitCommitFileListing,
} from './commit-files.js'
import { failedCount } from './diagnostics.js'
import { parseUnifiedDiff } from './diff.js'
import {
  LONG_LINE_THRESHOLD,
  MIN_GAP,
  hunkGaps,
  inlineDiff,
  langOfPath,
  pairMods,
  tokenizeLine,
  type GitDiffRow,
  type GitHunkGap,
  type GitInlineDiff,
  type GitInlineSegment,
} from './diff-view.js'
import {
  BranchFormDialog,
  CloneDialog,
  DeleteBranchDialog,
  DiscardDialog,
  ErrorNotice,
  InitIdentityDialog,
  ManageIdentitiesDialog,
  NewBranchDialog,
  PullTargetDialog,
  RemoteConfigDialog,
  ResetDialog,
  RevertDialog,
  StashDialog,
  identityLookupNotice,
  identityText,
  type GitScmDiscardRequest,
} from './dialogs.js'
import { GitScmErrorBoundary } from './error-boundary.js'
import { GitScmClientError, describeError, type GitScmErrorDisplay } from './errors.js'
import { branchFilterNames, type GitRefGroupId } from './history.js'
import type { GitScmFetch } from './http.js'
import {
  IconBack,
  IconBranch,
  IconCheck,
  IconChevron,
  IconClear,
  IconCollapseAll,
  IconDiscard,
  IconExpandAll,
  IconFolder,
  IconFolderOpen,
  IconList,
  IconMinus,
  IconMore,
  IconNext,
  IconPlus,
  IconPrev,
  IconRefresh,
  IconSparkles,
  IconTree,
  IconWrap,
} from './icons.js'
import { GIT_SCM_REFRESH_INTERVALS, intervalKey } from './interval.js'
import type { GitScmLocaleKey } from './locales.js'
import {
  GIT_SCM_VIEW_ORDER,
  changeDirKey,
  createGitScmStore,
  groupKey,
  identityChoiceIsCurrent,
  identityScopeKey,
  showFileKey,
  type GitIdentityLookup,
  type GitScmDiffState,
  type GitScmStore,
  type GitScmStoreOptions,
  type GitScmStoreState,
  type GitScmViewId,
  type GitShowFileState,
} from './store.js'
import { GIT_SCM_CSS } from './styles.js'

export {
  DiscardDialog,
  InitIdentityDialog,
  PullTargetDialog,
  RemoteConfigDialog,
  type GitScmDiscardRequest,
}

/** The translate function the seat binds to this plugin's namespace. */
export type GitScmTranslate = (
  key: GitScmLocaleKey,
  params?: Readonly<Record<string, string | number>>,
) => string

type GitScmGlyph = FunctionComponent<{ readonly size?: number }>

const h = createElement

function safeMemo<P extends object>(
  component: FunctionComponent<P>,
  areEqual?: (prev: Readonly<P>, next: Readonly<P>) => boolean,
): FunctionComponent<P> {
  return typeof memo === 'function'
    ? (memo(component, areEqual) as unknown as FunctionComponent<P>)
    : component
}

const STYLE_MARKER = 'dsh-better-git'
const INJECTED_STYLE_ELS =
  typeof WeakMap === 'function' ? new WeakMap<Document, HTMLStyleElement>() : null

/**
 * Inject the plugin stylesheet once into `document.head` as a singleton `<style>`
 * element instead of re-reconciling 52 KB of CSS text inside the React tree.
 */
export function ensureGitScmStyles(doc?: Document): void {
  const targetDoc = doc ?? (typeof document === 'undefined' ? undefined : document)
  if (targetDoc === undefined || targetDoc.head === null || targetDoc.head === undefined) return
  const cached = INJECTED_STYLE_ELS?.get(targetDoc)
  if (cached !== undefined && cached.isConnected) return
  let el = targetDoc.head.querySelector(`style[data-plugin-css="${STYLE_MARKER}"]`) as HTMLStyleElement | null
  if (el === null) {
    el = targetDoc.createElement('style')
    el.setAttribute('data-plugin-css', STYLE_MARKER)
    el.textContent = GIT_SCM_CSS
    targetDoc.head.appendChild(el)
  } else if (el.textContent !== GIT_SCM_CSS) {
    el.textContent = GIT_SCM_CSS
  }
  INJECTED_STYLE_ELS?.set(targetDoc, el)
}

type DomProps = Readonly<Record<string, unknown>>

const createDomElement = createElement as unknown as (
  type: string,
  props?: DomProps | null,
  ...children: ReactNode[]
) => ReactNode

function dom(type: string, props?: DomProps | null, ...children: ReactNode[]): ReactNode {
  return createDomElement(type, props ?? null, ...children)
}

function renderIcon(glyph: GitScmGlyph, size?: number): ReactNode {
  return size === undefined ? h(glyph, {}) : h(glyph, { size })
}

function displayOf(error: GitScmClientError | null): GitScmErrorDisplay {
  return error === null ? { key: 'error.internal', params: {} } : describeError(error)
}

/** Which recovery an empty workspace offers. */
export type GitScmEmptyRecovery =
  | { readonly kind: 'init' }
  | { readonly kind: 'error'; readonly error: GitScmClientError }

export function emptyRecovery(error: GitScmClientError | null): GitScmEmptyRecovery {
  return error === null ? { kind: 'init' } : { kind: 'error', error }
}

export interface GitScmTabInfo {
  readonly tab: {
    readonly signal: AbortSignal
  }
}

export type GitScmUseTabInfo = () => GitScmTabInfo

const FALLBACK_SIGNAL = new AbortController().signal
const FALLBACK_TAB_INFO: GitScmTabInfo = { tab: { signal: FALLBACK_SIGNAL } }

function useFallbackTabInfo(): GitScmTabInfo {
  return FALLBACK_TAB_INFO
}

/** Grace period before an unmounted fallback-signal session store is disposed. */
export const IDLE_STORE_GRACE_MS = 60_000

/** Maximum idle fallback-signal session stores kept before LRU eviction. */
export const MAX_IDLE_SESSION_STORES = 8

interface SessionStoreEntry {
  readonly store: GitScmStore
  readonly signal: AbortSignal | undefined
  readonly onAbort: (() => void) | null
  refs: number
  idleTimer: ReturnType<typeof setTimeout> | null
  idleSince: number | null
}

const SESSION_STORES = new Map<string, SessionStoreEntry>()

function isFallbackSignal(signal: AbortSignal | undefined): boolean {
  return signal === undefined || signal === FALLBACK_SIGNAL
}

function evictSessionStore(sessionId: string, entry: SessionStoreEntry): void {
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
  if (entry.signal !== undefined && entry.onAbort !== null) {
    entry.signal.removeEventListener('abort', entry.onAbort)
  }
  if (SESSION_STORES.get(sessionId) === entry) {
    SESSION_STORES.delete(sessionId)
  }
  entry.store.dispose()
}

function pruneIdleSessionStores(): void {
  const idle: Array<readonly [string, SessionStoreEntry]> = []
  for (const [id, entry] of SESSION_STORES) {
    if (entry.refs === 0 && isFallbackSignal(entry.signal) && entry.idleSince !== null) {
      idle.push([id, entry])
    }
  }
  const excess = idle.length - MAX_IDLE_SESSION_STORES
  for (let i = 0; i < excess; i += 1) {
    const pair = idle[i]
    if (pair !== undefined) evictSessionStore(pair[0], pair[1])
  }
}

/**
 * Pure non-hook lookup of total tracked/untracked changes across repositories
 * already loaded for `sessionId` (returns `null` when zero or unloaded).
 */
export function sessionChangeCount(sessionId: string): number | null {
  const held = SESSION_STORES.get(sessionId)
  if (held === undefined) return null
  const state = held.store.getSnapshot()
  if (!state.loaded) return null
  let total = 0
  for (const repo of state.repositories) {
    total += changeCount(repo.changes)
  }
  return total > 0 ? total : null
}

export function acquireSessionStore(
  sessionId: string,
  fetcher: GitScmFetch | undefined,
  signal: AbortSignal | undefined,
  remote?: unknown,
): GitScmStore {
  const existing = SESSION_STORES.get(sessionId)
  if (existing !== undefined && existing.signal === signal) {
    if (existing.idleTimer !== null) {
      clearTimeout(existing.idleTimer)
      existing.idleTimer = null
    }
    existing.idleSince = null
    // Refresh Map order for LRU.
    SESSION_STORES.delete(sessionId)
    SESSION_STORES.set(sessionId, existing)
    return existing.store
  }
  if (existing !== undefined) evictSessionStore(sessionId, existing)
  const effectiveSignal = isFallbackSignal(signal) ? undefined : signal
  const options: GitScmStoreOptions = {
    sessionId,
    ...(fetcher === undefined ? {} : { fetcher }),
    ...(effectiveSignal === undefined ? {} : { signal: effectiveSignal }),
    ...(remote === undefined ? {} : { remote }),
  }
  const store = createGitScmStore(options)
  let onAbort: (() => void) | null = null
  const entry: SessionStoreEntry = {
    store,
    signal,
    onAbort: null,
    refs: 0,
    idleTimer: null,
    idleSince: null,
  }
  if (effectiveSignal !== undefined) {
    onAbort = () => {
      if (SESSION_STORES.get(sessionId) === entry) {
        if (entry.idleTimer !== null) {
          clearTimeout(entry.idleTimer)
          entry.idleTimer = null
        }
        SESSION_STORES.delete(sessionId)
      }
    }
    ;(entry as { onAbort: (() => void) | null }).onAbort = onAbort
    effectiveSignal.addEventListener('abort', onAbort, { once: true })
  }
  SESSION_STORES.set(sessionId, entry)
  return store
}

export function retainSessionStore(sessionId: string, store: GitScmStore): void {
  const entry = SESSION_STORES.get(sessionId)
  if (entry === undefined || entry.store !== store) return
  entry.refs += 1
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
  entry.idleSince = null
  SESSION_STORES.delete(sessionId)
  SESSION_STORES.set(sessionId, entry)
}

export function releaseSessionStore(
  sessionId: string,
  store: GitScmStore,
  graceMs = IDLE_STORE_GRACE_MS,
): void {
  const entry = SESSION_STORES.get(sessionId)
  if (entry === undefined || entry.store !== store) return
  entry.refs = Math.max(0, entry.refs - 1)
  if (entry.refs > 0 || !isFallbackSignal(entry.signal)) return
  entry.idleSince = Date.now()
  // Move to end (most recently used idle store).
  SESSION_STORES.delete(sessionId)
  SESSION_STORES.set(sessionId, entry)
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer)
  const timer = setTimeout(() => {
    entry.idleTimer = null
    if (SESSION_STORES.get(sessionId) === entry && entry.refs === 0) {
      evictSessionStore(sessionId, entry)
    }
  }, graceMs)
  timer.unref?.()
  entry.idleTimer = timer
  pruneIdleSessionStores()
}

export function getSessionStoreCount(): number {
  return SESSION_STORES.size
}

export function resetSessionStores(): void {
  for (const [id, entry] of [...SESSION_STORES.entries()]) {
    evictSessionStore(id, entry)
  }
}

function shallowEqualRecord<T extends Record<string, unknown>>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) return false
  }
  return true
}

/**
 * Subscribe to a derived slice of `GitScmStore` and only trigger a re-render
 * when `isEqual(previousSlice, nextSlice)` returns `false`.
 */
export function useStoreSelector<T>(
  store: GitScmStore,
  selector: (state: GitScmStoreState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector)
  const isEqualRef = useRef(isEqual)
  selectorRef.current = selector
  isEqualRef.current = isEqual
  const cacheRef = useRef<{ store: GitScmStore | null; value: T }>({
    store: null,
    value: undefined as unknown as T,
  })
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store])
  const getSnapshot = useCallback((): T => {
    const next = selectorRef.current(store.getSnapshot())
    if (cacheRef.current.store === store && isEqualRef.current(cacheRef.current.value, next)) {
      return cacheRef.current.value
    }
    cacheRef.current = { store, value: next }
    return next
  }, [store])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Props of one icon button. */
interface IconButtonProps {
  readonly label: string
  readonly onClick: () => void
  readonly glyph: GitScmGlyph
  readonly disabled?: boolean
  readonly spinning?: boolean
  readonly active?: boolean
  readonly danger?: boolean
  readonly expanded?: boolean
  readonly pressed?: boolean
  readonly hasPopup?: boolean
  readonly size?: number
}

function IconButton(props: IconButtonProps): ReactNode {
  const classes = ['git-scm-iconbutton']
  if (props.spinning === true) classes.push('git-scm-iconbutton--spinning')
  if (props.active === true) classes.push('git-scm-iconbutton--active')
  if (props.danger === true) classes.push('git-scm-iconbutton--danger')
  const attributes: Record<string, unknown> = {
    type: 'button',
    className: classes.join(' '),
    'aria-label': props.label,
    title: props.label,
    onClick: props.onClick,
  }
  if (props.disabled === true) attributes['disabled'] = true
  if (props.expanded !== undefined) attributes['aria-expanded'] = props.expanded
  if (props.pressed !== undefined) attributes['aria-pressed'] = props.pressed
  if (props.hasPopup === true) attributes['aria-haspopup'] = 'menu'
  return dom('button', attributes, renderIcon(props.glyph, props.size))
}

/** Props of the title bar. */
interface TitleBarProps {
  readonly t: GitScmTranslate
  readonly busy: boolean
  readonly live: boolean
  readonly workspaceRoot?: string
  readonly onRefresh: () => void
  readonly onExpandAll: () => void
  readonly onCollapseAll: () => void
  readonly treeActionsApply: boolean
  readonly refreshIntervalMs: number
  readonly onRefreshInterval: (ms: number) => void
}

export function panelBusy(state: GitScmStoreState): boolean {
  const browse = state.browse
  return (
    state.discovering ||
    browse.historyPhase === 'loading' ||
    browse.refsPhase === 'loading' ||
    browse.outputPhase === 'loading' ||
    browse.stashPhase === 'loading'
  )
}

export interface RefreshIntervalFieldProps {
  readonly t: GitScmTranslate
  readonly refreshIntervalMs: number
  readonly onSelect: (ms: number) => void
  readonly onChosen?: () => void
}

export function RefreshIntervalField(props: RefreshIntervalFieldProps): ReactNode {
  const { t } = props
  return dom(
    'span',
    { className: 'git-scm-menu-field' },
    dom('span', { className: 'git-scm-field-label' }, t('interval.label')),
    dom(
      'select',
      {
        className: 'git-scm-select',
        value: String(props.refreshIntervalMs),
        'aria-label': t('interval.label'),
        onChange: (event: ChangeEvent<HTMLSelectElement>) => {
          props.onSelect(Number(event.target.value))
          props.onChosen?.()
        },
      },
      GIT_SCM_REFRESH_INTERVALS.map((ms) =>
        dom('option', { key: String(ms), value: String(ms) }, t(intervalKey(ms))),
      ),
    ),
  )
}

export function TitleBar(props: TitleBarProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const container = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!menuOpen) return
    const node = container.current
    if (node === null) return
    const onPointerDown = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && node.contains(target)) return
      setMenuOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const doc = node.ownerDocument
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  const item = (label: string, run: () => void, key: string, glyph: GitScmGlyph): ReactNode =>
    dom(
      'li',
      { key, role: 'none' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-menu-item',
          role: 'menuitem',
          onClick: () => {
            setMenuOpen(false)
            run()
          },
        },
        dom('span', { className: 'git-scm-menu-icon', 'aria-hidden': 'true' }, renderIcon(glyph, 12)),
        label,
      ),
    )

  const entries: ReactNode[] = [item(props.t('action.refresh'), props.onRefresh, 'refresh', IconRefresh)]
  if (props.treeActionsApply) {
    entries.push(item(props.t('action.expandAll'), props.onExpandAll, 'expand', IconExpandAll))
    entries.push(item(props.t('action.collapseAll'), props.onCollapseAll, 'collapse', IconCollapseAll))
  }
  entries.push(
    dom(
      'li',
      { key: 'interval', role: 'none' },
      h(RefreshIntervalField, {
        t: props.t,
        refreshIntervalMs: props.refreshIntervalMs,
        onSelect: props.onRefreshInterval,
        onChosen: () => {
          setMenuOpen(false)
        },
      }),
    ),
  )

  const headingTitle =
    props.workspaceRoot !== undefined && props.workspaceRoot !== ''
      ? props.t('state.workspace', { path: props.workspaceRoot })
      : props.t('panel.heading')

  return dom(
    'div',
    { className: 'git-scm-titlebar' },
    dom('h2', { className: 'git-scm-titlebar-heading', title: headingTitle }, props.t('panel.heading')),
    props.live
      ? dom(
          'span',
          {
            className: 'git-scm-live',
            role: 'status',
            title: props.t('state.live'),
          },
          dom('span', { className: 'git-scm-live-dot', 'aria-hidden': 'true' }),
          props.t('state.live'),
        )
      : null,
    props.refreshIntervalMs > 0
      ? dom(
          'span',
          {
            className: 'git-scm-auto',
            role: 'status',
            title: props.t('state.autoRefresh', {
              interval: props.t(intervalKey(props.refreshIntervalMs)),
            }),
          },
          props.t('state.autoRefresh', { interval: props.t(intervalKey(props.refreshIntervalMs)) }),
        )
      : null,
    h(IconButton, {
      label: props.t('action.refresh'),
      glyph: IconRefresh,
      spinning: props.busy,
      disabled: props.busy,
      onClick: props.onRefresh,
    }),
    dom(
      'div',
      { className: 'git-scm-menu', ref: container },
      h(IconButton, {
        label: props.t('action.more'),
        glyph: IconMore,
        hasPopup: true,
        expanded: menuOpen,
        onClick: () => {
          setMenuOpen((open) => !open)
        },
      }),
      menuOpen ? dom('ul', { className: 'git-scm-menu-list', role: 'menu' }, entries) : null,
    ),
  )
}

/**
 * Full-width recovery / stale notices associated with commit identity selection,
 * rendered below the commit subbar so they never squeeze the author pill.
 */
function CommitIdentityNotices({
  t,
  store,
  repoId,
  busy,
}: {
  readonly t: GitScmTranslate
  readonly store: GitScmStore
  readonly repoId: string
  readonly busy: boolean
}): ReactNode {
  const key = identityScopeKey(repoId)
  const slice = useStoreSelector(
    store,
    (state) => ({
      lookupPhase: state.identityLookups[key]?.phase,
      stale: !identityChoiceIsCurrent(state, repoId),
      recovery: state.identityRecovery?.repoId === repoId,
    }),
    shallowEqualRecord,
  )
  const { lookupPhase, stale, recovery } = slice
  if (!recovery && !(stale && lookupPhase !== 'loading')) return null
  return dom(
    'div',
    { className: 'git-scm-identity-notices' },
    recovery
      ? dom(
          'div',
          { className: 'git-scm-notice', role: 'status' },
          t('identity.initPartial'),
          dom(
            'button',
            {
              type: 'button',
              className: 'git-scm-button git-scm-button--small',
              disabled: busy,
              onClick: () => store.retryDefaultIdentity(repoId),
            },
            t('identity.retryDefault'),
          ),
        )
      : null,
    stale && lookupPhase !== 'loading'
      ? dom('p', { className: 'git-scm-commit-hint git-scm-identity-stale', role: 'status' }, t('identity.reselect'))
      : null,
  )
}

/**
 * Pure-text Author Pill + floating Popover menu (no person/avatar glyph).
 *
 * Eagerly reads the repository's effective Git author on client mount, supports
 * both single-commit overrides and setting the repository-local default identity
 * (`git config --local user.name / user.email`), and opens the visual identity
 * library manager dialog.
 */
export function CommitIdentityControl({
  t,
  store,
  repoId,
  busy,
}: {
  readonly t: GitScmTranslate
  readonly store: GitScmStore
  readonly repoId: string
  readonly busy: boolean
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [managing, setManaging] = useState(false)
  const container = useRef<HTMLDivElement | null>(null)
  const key = identityScopeKey(repoId)
  const slice = useStoreSelector(
    store,
    (state) => ({
      lookup: state.identityLookups[key] as GitIdentityLookup | undefined,
      library: state.identityLibrary,
      selected: state.identityChoices[key],
      stale: !identityChoiceIsCurrent(state, repoId),
      savingIdentities: state.savingIdentities,
    }),
    shallowEqualRecord,
  )
  const { lookup, library, selected, stale, savingIdentities } = slice
  const defaultIdentity = lookup?.phase === 'ready' ? lookup.defaultIdentity : null
  const load = () => store.loadIdentities(repoId, true)

  useEffect(() => {
    if (lookup === undefined) {
      store.loadIdentities(repoId)
    }
  }, [lookup, repoId, store])

  useEffect(() => {
    if (!open) return
    const node = container.current
    if (node === null) return
    const onPointerDown = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && node.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    const doc = node.ownerDocument
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const pillClasses = ['git-scm-identity-pill']
  let pillText: string
  let pillTitle: string
  let pillBadge: string | null = null

  if (selected !== undefined) {
    pillText = selected.name
    pillTitle = `${t('identity.label')}: ${identityText(selected)} — ${t('identity.once')}`
    if (stale) {
      pillClasses.push('git-scm-identity-pill--warn')
      pillBadge = '!'
    } else {
      pillClasses.push('git-scm-identity-pill--override')
      pillBadge = t('identity.onceBadge')
    }
  } else if (lookup?.phase === 'ready') {
    if (defaultIdentity !== null) {
      pillText = defaultIdentity.name
      pillTitle = t('identity.defaultNamed', { identity: identityText(defaultIdentity) })
    } else {
      pillText = t('identity.unconfigured')
      pillTitle = `${t('identity.unconfigured')} — ${t('identity.unconfiguredHint')}`
      pillClasses.push('git-scm-identity-pill--warn')
    }
  } else if (lookup?.phase === 'loading') {
    pillText = t('identity.default')
    pillTitle = t('identity.loading')
  } else if (lookup?.phase === 'failed') {
    const errDisplay = describeError(lookup.error)
    pillText = t('identity.default')
    pillTitle = t(errDisplay.key, errDisplay.params)
    pillClasses.push('git-scm-identity-pill--warn')
  } else {
    pillText = t('identity.default')
    pillTitle = lookup?.phase === 'unsupported' ? t('identity.unsupported') : t('identity.label')
  }
  if (open) pillClasses.push('git-scm-identity-pill--open')

  return dom(
    'div',
    { className: 'git-scm-identity', ref: container },
    dom(
      'button',
      {
        type: 'button',
        className: pillClasses.join(' '),
        'aria-label': `${t('identity.label')}: ${pillText}`,
        'aria-expanded': open,
        'aria-haspopup': 'dialog',
        title: pillTitle,
        onClick: () => {
          const nextOpen = !open
          setOpen(nextOpen)
          if (nextOpen && (lookup === undefined || lookup.phase === 'failed')) {
            load()
          }
        },
      },
      dom('span', { className: 'git-scm-identity-pill-name' }, pillText),
      pillBadge === null ? null : dom('span', { className: 'git-scm-identity-pill-tag' }, pillBadge),
      dom(
        'span',
        {
          className: open ? 'git-scm-identity-caret git-scm-identity-caret--open' : 'git-scm-identity-caret',
          'aria-hidden': 'true',
        },
        renderIcon(IconChevron, 10),
      ),
    ),
    open
      ? dom(
          'div',
          { className: 'git-scm-identity-popover', role: 'dialog', 'aria-label': t('identity.label') },
          dom(
            'div',
            { className: 'git-scm-identity-popover-head' },
            dom('span', { className: 'git-scm-identity-popover-title' }, t('identity.label')),
            dom(
              'button',
              {
                type: 'button',
                className:
                  lookup?.phase === 'loading'
                    ? 'git-scm-iconbutton git-scm-iconbutton--spinning'
                    : 'git-scm-iconbutton',
                disabled: lookup?.phase === 'loading',
                'aria-label': t('identity.refresh'),
                title: t('identity.refresh'),
                onClick: load,
              },
              renderIcon(IconRefresh, 12),
            ),
          ),
          identityLookupNotice(t, lookup, load),
          lookup?.phase === 'ready' || selected !== undefined
            ? dom(
                'button',
                {
                  type: 'button',
                  className:
                    selected === undefined
                      ? 'git-scm-identity-option-main git-scm-identity-option-main--active'
                      : 'git-scm-identity-option-main',
                  disabled: busy,
                  onClick: () => {
                    store.selectIdentity(repoId, null)
                    setOpen(false)
                  },
                },
                dom('span', { className: 'git-scm-identity-check', 'aria-hidden': 'true' }, selected === undefined ? renderIcon(IconCheck, 12) : null),
                dom(
                  'span',
                  { className: 'git-scm-identity-option-text' },
                  dom(
                    'span',
                    { className: 'git-scm-identity-option-title' },
                    dom(
                      'span',
                      { className: 'git-scm-identity-option-name' },
                      defaultIdentity !== null ? defaultIdentity.name : t('identity.unconfigured'),
                    ),
                    dom('span', { className: 'git-scm-identity-badge' }, t('identity.defaultBadge')),
                  ),
                  dom(
                    'span',
                    { className: 'git-scm-identity-option-meta' },
                    defaultIdentity !== null ? `<${defaultIdentity.email}>` : t('identity.unconfiguredHint'),
                  ),
                ),
              )
            : null,
          lookup?.phase === 'ready' && library !== null
            ? dom(
                'div',
                { className: 'git-scm-identity-popover-section' },
                dom('div', { className: 'git-scm-identity-popover-caption' }, t('identity.savedSectionHint')),
                library.profiles.length === 0
                  ? dom('p', { className: 'git-scm-identity-empty' }, t('identity.emptyLibrary'))
                  : dom(
                      'ul',
                      { className: 'git-scm-identity-popover-list' },
                      library.profiles.map((profile) => {
                        const isSelected = !stale && selected?.identityId === profile.id
                        const isRepoDefault =
                          defaultIdentity !== null &&
                          defaultIdentity.name === profile.name &&
                          defaultIdentity.email === profile.email
                        return dom(
                          'li',
                          { key: profile.id, className: 'git-scm-identity-option' },
                          dom(
                            'button',
                            {
                              type: 'button',
                              className: isSelected
                                ? 'git-scm-identity-option-main git-scm-identity-option-main--active'
                                : 'git-scm-identity-option-main',
                              disabled: busy,
                              onClick: () => {
                                store.selectIdentity(repoId, {
                                  identityId: profile.id,
                                  libraryRevision: library.revision,
                                })
                                setOpen(false)
                              },
                            },
                            dom(
                              'span',
                              { className: 'git-scm-identity-check', 'aria-hidden': 'true' },
                              isSelected ? renderIcon(IconCheck, 12) : null,
                            ),
                            dom(
                              'span',
                              { className: 'git-scm-identity-option-text' },
                              dom(
                                'span',
                                { className: 'git-scm-identity-option-title' },
                                dom('span', { className: 'git-scm-identity-option-name' }, profile.name),
                              ),
                              dom('span', { className: 'git-scm-identity-option-meta' }, `<${profile.email}>`),
                            ),
                          ),
                          isRepoDefault
                            ? dom('span', { className: 'git-scm-identity-badge' }, t('identity.isRepoDefault'))
                            : dom(
                                'button',
                                {
                                  type: 'button',
                                  className: 'git-scm-button git-scm-button--small git-scm-identity-default-btn',
                                  disabled: busy,
                                  title: t('identity.setRepoDefaultHint'),
                                  onClick: () => {
                                    store.setDefaultIdentity(repoId, { name: profile.name, email: profile.email })
                                    setOpen(false)
                                  },
                                },
                                t('identity.setRepoDefault'),
                              ),
                        )
                      }),
                    ),
              )
            : null,
          dom(
            'div',
            { className: 'git-scm-identity-popover-foot' },
            dom('small', { className: 'git-scm-commit-hint' }, t('identity.once')),
            library === null
              ? null
              : library.canManage
                ? dom(
                    'button',
                    {
                      type: 'button',
                      className: 'git-scm-button git-scm-button--small',
                      disabled: busy || savingIdentities,
                      onClick: () => {
                        setOpen(false)
                        setManaging(true)
                      },
                    },
                    t('identity.manage'),
                  )
                : dom('small', { className: 'git-scm-commit-hint' }, t('identity.manageUnavailable')),
          ),
        )
      : null,
    !managing || library?.canManage !== true
      ? null
      : h(ManageIdentitiesDialog, {
          t,
          store,
          repoId,
          library,
          defaultIdentity,
          busy: savingIdentities,
          onCancel: () => setManaging(false),
        }),
  )
}

/** Props of the commit box. */
interface CommitBoxProps {
  readonly store: GitScmStore
  readonly t: GitScmTranslate
  readonly snapshot: GitRepositorySnapshot
  readonly draft?: string
  readonly busy: boolean
  readonly onDraft: (message: string) => void
  readonly onCommit: () => void
  readonly onStageAllAndCommit?: (() => void) | undefined
}

/**
 * Compact commit box: single-row title + inline AI button (tooltip carries scope
 * notice), collapsible optional description field that auto-opens when populated,
 * and full-width primary Commit (or 1-click Stage All & Commit) action.
 */
export function CommitBox(props: CommitBoxProps): ReactNode {
  const { t, snapshot, busy } = props
  const repoId = snapshot.repoId
  const slice = useStoreSelector(
    props.store,
    (state) => ({
      draft: state.drafts[repoId] ?? '',
      bodyValue: state.draftBodies[repoId] ?? '',
      generation: state.commitGenerations[repoId],
      identityCurrent: identityChoiceIsCurrent(state, repoId),
      sessionId: state.sessionId,
      workspaceRoot: state.workspaceRoot,
    }),
    shallowEqualRecord,
  )
  const draft = props.draft ?? slice.draft
  const bodyValue = slice.bodyValue
  const [bodyExpanded, setBodyExpanded] = useState(() => bodyValue !== '')
  const canStageAll =
    !snapshot.hasStagedChanges &&
    snapshot.counts.staged === 0 &&
    snapshot.counts.conflicted === 0 &&
    snapshot.counts.worktree + snapshot.counts.untracked > 0
  const draftReady =
    !busy &&
    draft.trim() !== '' &&
    slice.identityCurrent
  const ready = snapshot.hasStagedChanges && draftReady
  const readyStageAll = canStageAll && draftReady
  const generation = slice.generation
  const generateButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (bodyValue !== '') setBodyExpanded(true)
  }, [bodyValue])

  const showBody = bodyExpanded || bodyValue !== ''

  const dismiss = (): void => {
    props.store.cancelCommitGeneration(repoId)
    generateButton.current?.focus()
  }
  const submit = (): void => {
    if (ready) {
      props.onCommit()
      return
    }
    if (readyStageAll) {
      const commitAll = props.onStageAllAndCommit ?? (() => props.store.stageAllAndCommit(repoId))
      commitAll()
    }
  }
  const onChord = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return
    event.preventDefault()
    submit()
  }

  const titleAttributes: Record<string, unknown> = {
    className: 'git-scm-commit-input',
    rows: 1,
    value: draft,
    placeholder: t('commit.placeholder'),
    'aria-label': t('commit.label'),
    spellCheck: false,
    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
      props.onDraft(event.target.value.replace(/[\r\n\u2028\u2029]+/g, ' '))
    },
    onKeyDown: onChord,
  }
  if (busy) titleAttributes['disabled'] = true

  const aiLoading = generation?.phase === 'loading'

  return dom(
    'div',
    { className: 'git-scm-commit-box' },
    dom(
      'div',
      { className: 'git-scm-commit-title-row' },
      dom('textarea', titleAttributes),
      dom(
        'button',
        {
          type: 'button',
          className: aiLoading
            ? 'git-scm-button git-scm-commit-ai-btn git-scm-iconbutton--spinning'
            : 'git-scm-button git-scm-commit-ai-btn',
          ref: generateButton,
          disabled: busy || snapshot.changes.length === 0 || aiLoading,
          'aria-busy': aiLoading,
          title: t('commit.aiNotice'),
          'aria-label': `${t(aiLoading ? 'commit.generating' : 'commit.generate')} — ${t('commit.aiNotice')}`,
          onClick: () => {
            props.store.generateCommitMessage(repoId, t('commit.aiLanguage') === 'zh' ? 'zh' : 'en')
          },
        },
        renderIcon(aiLoading ? IconRefresh : IconSparkles, 13),
        t(aiLoading ? 'commit.generating' : 'commit.generate'),
      ),
      aiLoading
        ? h(IconButton, {
            label: t('action.cancel'),
            glyph: IconClear,
            onClick: dismiss,
          })
        : null,
    ),
    dom(
      'div',
      { className: 'git-scm-commit-subbar' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-button git-scm-button--ghost git-scm-commit-body-toggle',
          'aria-expanded': showBody,
          onClick: () => {
            setBodyExpanded((open) => !open)
          },
        },
        renderIcon(showBody ? IconMinus : IconPlus, 11),
        t(showBody ? 'commit.hideBody' : 'commit.addBody'),
      ),
      h(CommitIdentityControl, {
        key: JSON.stringify([slice.sessionId, slice.workspaceRoot, repoId]),
        t,
        store: props.store,
        repoId,
        busy,
      }),
    ),
    dom('textarea', {
      className: 'git-scm-commit-input git-scm-commit-description',
      value: bodyValue,
      rows: 3,
      hidden: !showBody,
      disabled: busy,
      placeholder: t('commit.bodyPlaceholder'),
      'aria-label': t('commit.bodyLabel'),
      onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
        props.store.setBody(repoId, event.target.value)
      },
      onKeyDown: onChord,
    }),
    h(CommitIdentityNotices, {
      t,
      store: props.store,
      repoId,
      busy,
    }),
    generation?.value?.truncated ? dom('div', { className: 'git-scm-notice', role: 'status' }, t('commit.truncated')) : null,
    generation?.error
      ? dom(
          'div',
          { className: 'git-scm-notice git-scm-notice--error', role: 'alert' },
          t(
            generation.error.code === 'git-scm/ai-unavailable'
              ? 'error.aiUnavailable'
              : generation.error.code === 'git-scm/no-changes'
                ? 'error.noChanges'
                : generation.error.code === 'git-scm/timeout'
                  ? 'error.timeout'
                  : 'error.aiFailed',
          ),
        )
      : null,
    generation?.phase === 'confirm' && generation.value
      ? dom(
          'section',
          {
            className: 'git-scm-commit-suggestion',
            role: 'region',
            'aria-label': t('commit.replace'),
            'aria-live': 'polite',
            onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                dismiss()
              }
            },
          },
          dom('p', {}, t('commit.replaceNotice')),
          dom('pre', { className: 'git-scm-pre' }, `${generation.value.title}\n\n${generation.value.body}`),
          dom(
            'div',
            { className: 'git-scm-commit-actions', style: { marginTop: '6px' } },
            dom(
              'button',
              {
                type: 'button',
                className: 'git-scm-button git-scm-button--primary',
                onClick: () => {
                  props.store.acceptCommitGeneration(repoId)
                  generateButton.current?.focus()
                },
              },
              t('commit.replace'),
            ),
            dom('button', { type: 'button', className: 'git-scm-button', onClick: dismiss }, t('action.cancel')),
          ),
        )
      : null,
    !snapshot.hasStagedChanges && !canStageAll && draft.trim() !== ''
      ? dom('span', { className: 'git-scm-commit-hint' }, t('state.noStaged'))
      : null,
    dom(
      'div',
      { className: 'git-scm-commit-actions' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-button git-scm-button--primary git-scm-commit-submit',
          disabled: !(ready || readyStageAll),
          title: !snapshot.hasStagedChanges && !canStageAll ? t('state.noStaged') : undefined,
          onClick: submit,
        },
        t(canStageAll ? 'action.stageAllAndCommit' : 'action.commit'),
      ),
    ),
  )
}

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
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly collapsed: boolean
  readonly onToggle: () => void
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
          return h(ChangeDirRow, {
            key: `d:${node.path}`,
            t,
            path: node.path,
            name: node.name,
            depth: row.depth,
            collapsed: row.collapsed,
            onToggle: () => props.onToggleDir(group.id, node.path),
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
    () => (slice.error === null ? null : describeError(slice.error)),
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

const MemoRepositorySection = safeMemo(RepositorySection)

// ── Diff panel & file selector ───────────────────────────────────────────────

export interface DiffPanelProps {
  readonly t: GitScmTranslate
  readonly diff: GitScmDiffState
  readonly onBack: () => void
  readonly onSelectFile: ((path: string) => void) | undefined
  readonly onExpandGap?: ((rev: string, parent: string | null, path: string) => void) | undefined
  readonly showFiles?: Readonly<Record<string, GitShowFileState>> | undefined
  readonly expandedGaps?: readonly string[] | undefined
  /** Optional sibling file list for working-tree/staged diffs. */
  readonly siblingFiles?: readonly GitCommitFileEntry[] | undefined
  /** Controlled soft word-wrap flag. */
  readonly wordWrap?: boolean | undefined
  readonly onToggleWordWrap?: (() => void) | undefined
  readonly busy?: boolean | undefined
  /** Inline working-tree / staged review actions. */
  readonly onStage?: (() => void) | undefined
  readonly onUnstage?: (() => void) | undefined
  readonly onDiscard?: (() => void) | undefined
}

export function gapKey(rev: string, path: string, gap: GitHunkGap): string {
  return [rev, path, String(gap.oldStart), String(gap.newStart), String(gap.count)].join('\u0000')
}

const SHOW_FILE_LINES_CACHE =
  typeof WeakMap === 'function' ? new WeakMap<GitShowFileValue, readonly string[]>() : null

function linesOfShowFile(file: GitShowFileValue): readonly string[] {
  const cached = SHOW_FILE_LINES_CACHE?.get(file)
  if (cached !== undefined) return cached
  const lines = file.text.split('\n')
  SHOW_FILE_LINES_CACHE?.set(file, lines)
  return lines
}

function gapSlices(
  gap: GitHunkGap,
  before: GitShowFileValue,
  after: GitShowFileValue,
): { readonly old: readonly string[]; readonly next: readonly string[] } | null {
  if (before.truncated || after.truncated) return null
  const old = linesOfShowFile(before).slice(gap.oldStart - 1, gap.oldStart - 1 + gap.count)
  const next = linesOfShowFile(after).slice(gap.newStart - 1, gap.newStart - 1 + gap.count)
  if (old.length < gap.count || next.length < gap.count) return null
  return { old, next }
}

function gapRows(gap: GitHunkGap, key: string, context: DiffGapContext): readonly ReactNode[] {
  const rev = context.rev
  if (rev === null) return []
  if (gap.count < MIN_GAP) return []

  const before = context.files[showFileKey(context.revBefore ?? rev, context.path)]
  const after = context.files[showFileKey(rev, context.path)]
  const state = gapChipState(before, after, gap.count, context.t)
  const expanded = context.expanded.has(key)
  const slices = gapSliceOf(state, before, after, gap)
  const clickable = gapClickable(state)

  const rows: ReactNode[] = []
  if (expanded && slices !== null) {
    for (let offset = 0; offset < gap.count; offset += 1) {
      rows.push(
        gapLineRow(
          slices.old[offset] ?? slices.next[offset] ?? '',
          gap.oldStart + offset,
          gap.newStart + offset,
          `${key}\u0000${String(offset)}`,
        ),
      )
    }
  }
  rows.push(
    dom(
      'button',
      {
        key: `${key}\u0000chip`,
        type: 'button',
        className: 'git-scm-diff-gap',
        disabled: !clickable,
        title: state.label,
        onClick: clickable
          ? () => {
              context.onToggle(key)
            }
          : undefined,
      },
      dom('span', { className: 'git-scm-diff-gap-label' }, state.label),
    ),
  )
  return rows
}

type GapChipState =
  | { readonly kind: 'expandable'; readonly label: string }
  | { readonly kind: 'busy'; readonly label: string }
  | { readonly kind: 'inert'; readonly label: string }
  | { readonly kind: 'expanded'; readonly label: string }

function gapClickable(state: GapChipState): boolean {
  return state.kind === 'expandable' || state.kind === 'expanded'
}

function gapSliceOf(
  state: GapChipState,
  before: GitShowFileState | undefined,
  after: GitShowFileState | undefined,
  gap: GitHunkGap,
): { readonly old: readonly string[]; readonly next: readonly string[] } | null {
  if (state.kind === 'inert') return null
  const one = before?.value
  const other = after?.value
  if (before?.phase !== 'ready' || after?.phase !== 'ready') return null
  if (one === null || one === undefined || other === null || other === undefined) return null
  if (one.missing || other.missing || one.binary || other.binary) return null
  return gapSlices(gap, one, other)
}

function gapChipState(
  before: GitShowFileState | undefined,
  after: GitShowFileState | undefined,
  count: number,
  t: GitScmTranslate,
): GapChipState {
  const label = t('diff.gap', { count })
  if (isUnasked(before) && isUnasked(after)) return { kind: 'expandable', label }
  if (before?.phase === 'loading' || after?.phase === 'loading') return { kind: 'busy', label: t('diff.gapLoading') }
  if (before?.phase === 'failed' || after?.phase === 'failed') return { kind: 'inert', label: t('diff.gapFailed') }
  const one = before?.value
  const other = after?.value
  if (one === null || other === null || one === undefined || other === undefined) {
    return { kind: 'inert', label: t('diff.gapFailed') }
  }
  if (one.missing || other.missing) return { kind: 'inert', label: t('diff.gapMissing') }
  if (one.binary || other.binary) return { kind: 'inert', label: t('diff.gapFailed') }
  return { kind: 'expanded', label }
}

function isUnasked(state: GitShowFileState | undefined): boolean {
  return state === undefined || state.phase === 'idle'
}

function gapLineRow(text: string, oldLine: number, newLine: number, key: string): ReactNode {
  return dom(
    'div',
    { className: 'git-scm-diff-line git-scm-diff-line--gap', key },
    dom(
      'span',
      { className: 'git-scm-diff-gutter' },
      dom('span', { className: 'git-scm-diff-line-number--del' }, String(oldLine)),
      dom('span', { className: 'git-scm-diff-line-number--add' }, String(newLine)),
    ),
    dom('span', { className: 'git-scm-diff-marker' }, ' '),
    dom('span', { className: 'git-scm-diff-content' }, text),
  )
}

function diffMarker(kind: GitDiffRow['kind']): string {
  if (kind === 'add') return '+'
  if (kind === 'del') return '-'
  if (kind === 'context') return ' '
  if (kind === 'mod') return '!'
  return ''
}

interface RenderedDiffRow {
  readonly key: string
  readonly kind: GitDiffRow['kind']
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly marker: string
  readonly body: ReactNode
}

function tokenClass(type: string): string | undefined {
  if (type === 'comment') return 'git-scm-tok-comment'
  if (type === 'string') return 'git-scm-tok-string'
  if (type === 'number') return 'git-scm-tok-number'
  if (type === 'keyword') return 'git-scm-tok-keyword'
  return undefined
}

function syntaxNodes(text: string, lang: string | undefined): ReactNode {
  const tokens = tokenizeLine(text, lang)
  if (tokens.length === 1 && tokens[0]?.type === 'plain') return text
  return tokens.map((token, index) => {
    const className = tokenClass(token.type)
    return className === undefined
      ? token.text
      : dom('span', { key: index, className }, token.text)
  })
}

interface DiffRowContext {
  readonly lang: string | undefined
  readonly wordWrap: boolean
  readonly unfolded: ReadonlySet<number>
  readonly onToggleFold: (index: number) => void
  readonly t: GitScmTranslate
}

function pairedSegments(
  segments: readonly GitInlineSegment[],
  index: number,
  context: DiffRowContext,
): { readonly nodes: readonly ReactNode[]; readonly folded: boolean; readonly text: string } {
  const text = segments.map((segment) => segment.text).join('')
  const long = !context.wordWrap && text.length > LONG_LINE_THRESHOLD
  const folded = long && !context.unfolded.has(index)
  const visible = folded ? LONG_LINE_THRESHOLD : text.length
  let remaining = visible
  const nodes: ReactNode[] = []
  for (const [position, segment] of segments.entries()) {
    if (remaining <= 0) break
    const run = segment.text.slice(0, remaining)
    remaining -= run.length
    nodes.push(
      segment.changed
        ? dom('span', { key: position, className: 'git-scm-diff-inline-change' }, syntaxNodes(run, context.lang))
        : dom('span', { key: position }, syntaxNodes(run, context.lang)),
    )
  }
  return { nodes, folded, text }
}

function pairedContent(
  segments: readonly GitInlineSegment[],
  index: number,
  className: string,
  context: DiffRowContext,
): ReactNode {
  const half = pairedSegments(segments, index, context)
  const nodes: ReactNode[] = [...half.nodes]
  if (half.folded) nodes.push(dom('span', { key: 'fold', className: 'git-scm-diff-fold' }, '…'))
  return dom(
    'span',
    {
      className,
      title: half.folded ? half.text : context.t('diff.mod'),
      'aria-label': context.t('diff.mod'),
      onClick: half.folded
        ? () => {
            context.onToggleFold(index)
          }
        : undefined,
    },
    nodes,
  )
}

function diffContent(text: string, index: number, context: DiffRowContext): ReactNode {
  const long = !context.wordWrap && text.length > LONG_LINE_THRESHOLD
  const folded = long && !context.unfolded.has(index)
  const visible = folded ? text.slice(0, LONG_LINE_THRESHOLD) : text
  const nodes: ReactNode[] = [syntaxNodes(visible, context.lang)]
  if (folded) nodes.push(dom('span', { key: 'fold', className: 'git-scm-diff-fold' }, '…'))
  return dom(
    'span',
    {
      className: 'git-scm-diff-content',
      title: long ? text : undefined,
      'aria-label': long ? context.t('diff.foldLine') : undefined,
      onClick: folded
        ? () => {
            context.onToggleFold(index)
          }
        : undefined,
    },
    nodes,
  )
}

function partnerOf(rows: readonly GitDiffRow[], index: number): number {
  const row = rows[index]
  if (row?.kind !== 'mod') return -1
  if (row.partnerIndex !== undefined) {
    return row.partnerIndex >= 0 && row.partnerIndex < rows.length && rows[row.partnerIndex]?.kind === 'mod'
      ? row.partnerIndex
      : -1
  }
  for (let cursor = index + 1; cursor < rows.length; cursor += 1) {
    const kind = rows[cursor]?.kind
    if (kind === 'mod') return cursor
    if (kind !== 'del' && kind !== 'add') break
  }
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const kind = rows[cursor]?.kind
    if (kind === 'mod') return cursor
    if (kind !== 'del' && kind !== 'add') break
  }
  return -1
}

/**
 * Compute intra-line diffs once per modified pair, keyed by the pair's lower
 * row index so the deleted and added halves share a single `inlineDiff` call.
 */
export function computeInlineDiffs(
  rows: readonly GitDiffRow[],
  diffFn: (oldText: string, newText: string) => GitInlineDiff = inlineDiff,
): ReadonlyMap<number, GitInlineDiff> {
  const out = new Map<number, GitInlineDiff>()
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row === undefined || row.kind !== 'mod') continue
    const partner = partnerOf(rows, index)
    if (partner < 0) continue
    const pairKey = index < partner ? index : partner
    if (out.has(pairKey)) continue
    const isDelSide = row.modSide !== undefined ? row.modSide === 'del' : index < partner
    const removed = isDelSide ? row : rows[partner]
    const added = isDelSide ? rows[partner] : row
    if (removed === undefined || added === undefined) continue
    out.set(pairKey, diffFn(removed.text, added.text))
  }
  return out
}

interface PreparedDiffRow {
  readonly key: string
  readonly index: number
  readonly kind: GitDiffRow['kind']
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly marker: string
  readonly text: string
  readonly long: boolean
  readonly segments: readonly GitInlineSegment[] | null
  readonly contentClass: string
  /** Precomputed body for short lines (`!long`). */
  readonly staticBody: ReactNode | null
  /** Lazy cache for long lines keyed by mode (`folded` | `unfolded` | `wrapped`). */
  readonly variants: {
    folded?: ReactNode
    unfolded?: ReactNode
    wrapped?: ReactNode
  } | null
}

function prepareDiffRows(
  rows: readonly GitDiffRow[],
  inlineDiffs: ReadonlyMap<number, GitInlineDiff>,
  lang: string | undefined,
  t: GitScmTranslate,
): readonly PreparedDiffRow[] {
  const staticCtx: DiffRowContext = {
    lang,
    wordWrap: false,
    unfolded: EMPTY_NUMBER_SET,
    onToggleFold: NOOP_FOLD,
    t,
  }
  const out: PreparedDiffRow[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row === undefined) continue
    const partner = partnerOf(rows, index)
    if (row.kind !== 'mod' || partner < 0) {
      const long = row.text.length > LONG_LINE_THRESHOLD
      out.push({
        key: String(index),
        index,
        kind: row.kind,
        oldLine: row.oldLine,
        newLine: row.newLine,
        marker: diffMarker(row.kind),
        text: row.text,
        long,
        segments: null,
        contentClass: 'git-scm-diff-content',
        staticBody: long ? null : diffContent(row.text, index, staticCtx),
        variants: long ? {} : null,
      })
      continue
    }
    const isDelSide = row.modSide !== undefined ? row.modSide === 'del' : index < partner
    const pairKey = index < partner ? index : partner
    const diff = inlineDiffs.get(pairKey)
    if (diff === undefined) continue
    const segments = isDelSide ? diff.old : diff.next
    const text = segments.map((segment) => segment.text).join('')
    const long = text.length > LONG_LINE_THRESHOLD
    const contentClass = isDelSide ? 'git-scm-diff-content' : 'git-scm-diff-content git-scm-diff-content--add'
    out.push({
      key: String(index),
      index,
      kind: isDelSide ? 'mod' : 'add',
      oldLine: row.oldLine,
      newLine: row.newLine,
      marker: isDelSide ? diffMarker('mod') : '+',
      text,
      long,
      segments,
      contentClass,
      staticBody: long ? null : pairedContent(segments, index, contentClass, staticCtx),
      variants: long ? {} : null,
    })
  }
  return out
}

const EMPTY_NUMBER_SET: ReadonlySet<number> = new Set<number>()
const NOOP_FOLD = (_index: number): void => {}

function resolvePreparedRows(
  prepared: readonly PreparedDiffRow[],
  context: DiffRowContext,
): readonly RenderedDiffRow[] {
  const out: RenderedDiffRow[] = []
  for (const item of prepared) {
    let body: ReactNode
    if (!item.long) {
      body = item.staticBody
    } else {
      const variantKey: 'wrapped' | 'unfolded' | 'folded' = context.wordWrap
        ? 'wrapped'
        : context.unfolded.has(item.index)
          ? 'unfolded'
          : 'folded'
      const cached = item.variants?.[variantKey]
      if (cached !== undefined) {
        body = cached
      } else {
        body =
          item.segments !== null
            ? pairedContent(item.segments, item.index, item.contentClass, context)
            : diffContent(item.text, item.index, context)
        if (item.variants !== null) item.variants[variantKey] = body
      }
    }
    out.push({
      key: item.key,
      kind: item.kind,
      oldLine: item.oldLine,
      newLine: item.newLine,
      marker: item.marker,
      body,
    })
  }
  return out
}

function diffLineRow(row: RenderedDiffRow): ReactNode {
  return dom(
    'div',
    { className: `git-scm-diff-line git-scm-diff-line--${row.kind}`, key: row.key },
    dom(
      'span',
      { className: 'git-scm-diff-gutter' },
      dom('span', { className: 'git-scm-diff-line-number--del' }, row.oldLine === null ? '' : String(row.oldLine)),
      dom('span', { className: 'git-scm-diff-line-number--add' }, row.newLine === null ? '' : String(row.newLine)),
    ),
    dom('span', { className: 'git-scm-diff-marker' }, row.marker),
    row.body,
  )
}

interface DiffGapContext {
  readonly t: GitScmTranslate
  readonly rev: string | null
  readonly revBefore?: string | null
  readonly path: string
  readonly expanded: ReadonlySet<string>
  readonly files: Readonly<Record<string, GitShowFileState>>
  readonly onToggle: (key: string) => void
}

export interface CommitFileSelectState {
  readonly open: boolean
  readonly activeIndex: number
  readonly path: string
}

export type CommitFileSelectAction =
  | { readonly kind: 'toggle' }
  | { readonly kind: 'close' }
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'pick'; readonly path: string }

export interface CommitFileSelectOutcome {
  readonly state: CommitFileSelectState
  readonly chosen: string | null
}

export function closedCommitFileSelectState(path: string): CommitFileSelectState {
  return { open: false, activeIndex: -1, path }
}

function fileIndexOf(files: readonly GitCommitFileEntry[], path: string): number {
  return files.findIndex((entry) => entry.path === path)
}

function moveActiveIndex(index: number, delta: number, count: number): number {
  if (count === 0) return -1
  if (index < 0) return delta > 0 ? 0 : count - 1
  return (index + delta + count) % count
}

export function commitFileSelectStep(
  state: CommitFileSelectState,
  action: CommitFileSelectAction,
  files: readonly GitCommitFileEntry[],
): CommitFileSelectOutcome {
  switch (action.kind) {
    case 'toggle':
      return {
        state: state.open
          ? closedCommitFileSelectState(state.path)
          : { open: true, activeIndex: fileIndexOf(files, state.path), path: state.path },
        chosen: null,
      }
    case 'close':
      return { state: closedCommitFileSelectState(state.path), chosen: null }
    case 'pick':
      return state.open
        ? { state: closedCommitFileSelectState(state.path), chosen: action.path }
        : { state, chosen: null }
    case 'key': {
      if (!state.open) return { state, chosen: null }
      if (action.key === 'Escape') {
        return { state: closedCommitFileSelectState(state.path), chosen: null }
      }
      if (action.key === 'ArrowDown' || action.key === 'ArrowUp') {
        return {
          state: {
            open: true,
            activeIndex: moveActiveIndex(
              state.activeIndex,
              action.key === 'ArrowDown' ? 1 : -1,
              files.length,
            ),
            path: state.path,
          },
          chosen: null,
        }
      }
      if (action.key === 'Enter' || action.key === ' ') {
        const entry = files[state.activeIndex]
        return entry === undefined
          ? { state, chosen: null }
          : { state: closedCommitFileSelectState(state.path), chosen: entry.path }
      }
      return { state, chosen: null }
    }
  }
}

function commitFileCountsNode(entry: GitCommitFileEntry): ReactNode {
  const counts = fileCounts(entry)
  if (counts === null) return null
  return dom(
    'span',
    { className: 'git-scm-file-option-counts' },
    dom('span', { className: 'git-scm-file-counts-add' }, `+${counts.additions}`),
    dom('span', { className: 'git-scm-file-counts-del' }, `−${counts.deletions}`),
  )
}

function commitFileRowText(entry: GitCommitFileEntry): string {
  return `${statusLetter(entry.status)} ${entry.path}`
}

export interface CommitFileSelectViewProps {
  readonly t: GitScmTranslate
  readonly files: readonly GitCommitFileEntry[]
  readonly path: string
  readonly open: boolean
  readonly activeIndex: number
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly onToggle: () => void
  readonly onSelect: (path: string) => void
}

export function commitFileSelectView(props: CommitFileSelectViewProps): ReactNode {
  const { t, files, path, open } = props
  const shown = files.find((entry) => entry.path === path)
  const triggerText = shown === undefined ? path : commitFileRowText(shown)
  return dom(
    'div',
    { className: 'git-scm-diff-file', ref: props.containerRef },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-diff-file-trigger',
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-label': t('diff.fileSelect'),
        title: triggerText,
        onClick: props.onToggle,
      },
      dom('span', { className: 'git-scm-file-option-label' }, triggerText),
    ),
    open
      ? dom(
          'ul',
          {
            className: 'git-scm-file-option-list',
            role: 'listbox',
            'aria-label': t('diff.fileSelect'),
          },
          files.map((entry, index) => {
            const counts = fileCounts(entry)
            const status = statusLetter(entry.status)
            return dom(
              'li',
              {
                key: commitFileKey(entry),
                className:
                  index === props.activeIndex
                    ? 'git-scm-file-option git-scm-file-option--active'
                    : 'git-scm-file-option',
                role: 'option',
                'aria-selected': entry.path === path,
                'aria-label':
                  counts === null
                    ? t('diff.fileOptionPlain', { status, path: entry.path })
                    : t('diff.fileOption', {
                        status,
                        path: entry.path,
                        additions: counts.additions,
                        deletions: counts.deletions,
                      }),
              },
              dom(
                'button',
                {
                  type: 'button',
                  className: 'git-scm-file-option-button',
                  tabIndex: -1,
                  onClick: () => {
                    props.onSelect(entry.path)
                  },
                },
                dom('span', { className: 'git-scm-file-option-label' }, commitFileRowText(entry)),
                commitFileCountsNode(entry),
              ),
            )
          }),
        )
      : null,
  )
}

export function commitFileSelectFollow(
  state: CommitFileSelectState,
  path: string,
): CommitFileSelectState {
  return state.path === path ? state : closedCommitFileSelectState(path)
}

export function commitFileSelectDispatch(
  state: CommitFileSelectState,
  action: CommitFileSelectAction,
  files: readonly GitCommitFileEntry[],
  onSelectFile: ((path: string) => void) | undefined,
): CommitFileSelectState {
  const outcome = commitFileSelectStep(state, action, files)
  if (outcome.chosen !== null) onSelectFile?.(outcome.chosen)
  return outcome.state
}

export interface CommitFileSelectProps {
  readonly t: GitScmTranslate
  readonly files: readonly GitCommitFileEntry[]
  readonly path: string
  readonly onSelectFile: ((path: string) => void) | undefined
}

export function CommitFileSelect(props: CommitFileSelectProps): ReactNode {
  const { files, path, t } = props
  const onSelectFile = props.onSelectFile
  const [state, setState] = useState<CommitFileSelectState>(() => closedCommitFileSelectState(path))
  const container = useRef<HTMLDivElement | null>(null)

  const run = useCallback(
    (action: CommitFileSelectAction): void => {
      setState((previous) => commitFileSelectDispatch(previous, action, files, onSelectFile))
    },
    [files, onSelectFile],
  )

  useEffect(() => {
    setState((previous) => commitFileSelectFollow(previous, path))
  }, [path])

  useEffect(() => {
    if (!state.open) return
    const node = container.current
    if (node === null) return
    const onPointerDown = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && node.contains(target)) return
      run({ kind: 'close' })
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Enter' ||
        event.key === ' '
      ) {
        event.preventDefault()
      }
      run({ kind: 'key', key: event.key })
    }
    const doc = node.ownerDocument
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [state.open, run])

  return commitFileSelectView({
    t,
    files,
    path,
    open: state.open,
    activeIndex: state.activeIndex,
    containerRef: container,
    onToggle: () => {
      run({ kind: 'toggle' })
    },
    onSelect: (chosen: string) => {
      run({ kind: 'pick', path: chosen })
    },
  })
}

/**
 * Full-loop DiffPanel:
 * - File selector + Prev/Next stepper for both commit diffs and working-tree/staged diffs
 * - Inline Stage / Unstage / Discard actions on working-tree/staged files
 * - Soft Word Wrap toggle (disabling 120-char line truncation when active)
 * - Leading `diff --git` file-header meta lines tucked into a closed `<details>` summary
 */
export function DiffPanel(props: DiffPanelProps): ReactNode {
  const { t, diff } = props
  const [localWrap, setLocalWrap] = useState(false)
  const wordWrap = props.wordWrap ?? localWrap
  const toggleWrap = props.onToggleWordWrap ?? (() => setLocalWrap((prev) => !prev))

  const context =
    diff.commit !== null
      ? t('diff.commit', { hash: diff.commit.slice(0, 8) })
      : diff.area === 'staged'
        ? t('diff.area.staged')
        : t('diff.area.worktree')
  const value = diff.value
  const isBinary = value !== null && value.binary
  const isEmpty = value !== null && !value.binary && value.text.trim() === ''
  const truncated = value !== null && !value.binary && value.truncated
  const notice =
    diff.phase === 'loading'
      ? t('diff.loading')
      : diff.phase === 'failed'
        ? null
        : isBinary
          ? t('diff.binary')
          : isEmpty
            ? t('diff.empty')
            : null

  const activeFiles: readonly GitCommitFileEntry[] =
    diff.commit !== null
      ? diff.commitFiles
      : (props.siblingFiles ?? [])

  const showSelector =
    (diff.commit !== null && diff.commitFiles.length > 0) ||
    (diff.commit === null && activeFiles.length > 0)

  const headerPath = showSelector
    ? h(CommitFileSelect, {
        t,
        files: activeFiles,
        path: diff.path,
        onSelectFile: props.onSelectFile,
      })
    : dom('span', { className: 'git-scm-diff-path', title: diff.path }, diff.path)

  const currentFileIdx = activeFiles.findIndex((entry) => entry.path === diff.path)
  const canStep = activeFiles.length > 1 && props.onSelectFile !== undefined
  const stepFile = (delta: number): void => {
    if (!canStep) return
    const nextIdx = moveActiveIndex(currentFileIdx, delta, activeFiles.length)
    const target = activeFiles[nextIdx]
    if (target !== undefined) props.onSelectFile?.(target.path)
  }

  const lang = langOfPath(diff.path)
  const rev = diff.commit
  const revBefore = value !== null && 'parent' in value && typeof value.parent === 'string' ? value.parent : null
  const parsed = useMemo(() => {
    const lines = value !== null && !value.binary ? parseUnifiedDiff(value.text) : []
    const rows = pairMods(lines)
    const gaps = truncated || rev === null ? [] : hunkGaps(rows)
    const inlineDiffs = computeInlineDiffs(rows)
    let addedCount = 0
    let deletedCount = 0
    for (const line of lines) {
      if (line.kind === 'add') addedCount += 1
      else if (line.kind === 'del') deletedCount += 1
    }
    const starts: number[] = gaps.map((gap) => {
      const wanted = gap.oldStart + gap.count
      return rows.findIndex((row) => row.kind === 'hunk' && row.oldLine === wanted)
    })
    const ordered = gaps
      .map((gap, position) => ({ gap, position, at: starts[position] ?? -1 }))
      .filter((entry) => entry.at >= 0)
      .sort((left, right) => left.at - right.at)
    return { lines, rows, gaps, inlineDiffs, addedCount, deletedCount, ordered }
  }, [value, truncated, rev])

  const { lines, rows, inlineDiffs, addedCount, deletedCount, ordered } = parsed

  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(() => new Set<number>())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(props.expandedGaps ?? []))

  const onToggleFold = useCallback((index: number): void => {
    setUnfolded((previous) => {
      const next = new Set(previous)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }, [])

  const onGapToggle = (key: string): void => {
    if (expanded.has(key)) {
      setExpanded((previous) => {
        const next = new Set(previous)
        next.delete(key)
        return next
      })
      return
    }
    setExpanded((previous) => new Set(previous).add(key))
    if (rev !== null) props.onExpandGap?.(rev, revBefore, diff.path)
  }

  const preparedRows = useMemo(
    () => prepareDiffRows(rows, inlineDiffs, lang, t),
    [rows, inlineDiffs, lang, t],
  )
  const rendered = useMemo(
    () => resolvePreparedRows(preparedRows, { lang, wordWrap, unfolded, onToggleFold, t }),
    [preparedRows, lang, wordWrap, unfolded, onToggleFold, t],
  )
  const gapContext: DiffGapContext = {
    t,
    rev,
    revBefore,
    path: diff.path,
    expanded,
    files: props.showFiles ?? {},
    onToggle: onGapToggle,
  }

  // Collapse leading file-header `meta` rows (`diff --git`, `index`, `---`, `+++`)
  // into a closed `<details>` summary so code hunks appear immediately at line 1.
  let leadingMetaCount = 0
  while (leadingMetaCount < rendered.length && rendered[leadingMetaCount]?.kind === 'meta') {
    leadingMetaCount += 1
  }

  const pushHunkBlocks = (target: ReactNode[], startIdx: number, endIdx: number): void => {
    if (startIdx >= endIdx) return
    let sliceStart = startIdx
    for (let idx = startIdx + 1; idx < endIdx; idx += 1) {
      if (rendered[idx]?.kind === 'hunk') {
        target.push(
          dom(
            'div',
            { className: 'git-scm-hunk', key: `hunk-${sliceStart}` },
            rendered.slice(sliceStart, idx).map(diffLineRow),
          ),
        )
        sliceStart = idx
      }
    }
    target.push(
      dom(
        'div',
        { className: 'git-scm-hunk', key: `hunk-${sliceStart}` },
        rendered.slice(sliceStart, endIdx).map(diffLineRow),
      ),
    )
  }

  const body: ReactNode[] = []
  if (leadingMetaCount > 0) {
    body.push(
      dom(
        'details',
        { className: 'git-scm-diff-meta-details', key: 'meta-header' },
        dom('summary', {}, t('diff.metaSummary', { count: leadingMetaCount })),
        rendered.slice(0, leadingMetaCount).map(diffLineRow),
      ),
    )
  }

  let cursor = leadingMetaCount
  for (const entry of ordered) {
    const { gap, at } = entry
    const key = gapKey(rev ?? '', diff.path, gap)
    pushHunkBlocks(body, cursor, at)
    body.push(...gapRows(gap, key, gapContext))
    cursor = at
  }
  pushHunkBlocks(body, cursor, rendered.length)

  const actionBusy = props.busy === true

  return dom(
    'div',
    { className: 'git-scm-diff' },
    dom(
      'div',
      { className: 'git-scm-diff-header' },
      h(IconButton, { label: t('action.back'), glyph: IconBack, onClick: props.onBack }),
      headerPath,
      canStep
        ? dom(
            'span',
            { className: 'git-scm-diff-nav' },
            h(IconButton, {
              label: t('diff.prevFile'),
              glyph: IconPrev,
              size: 13,
              onClick: () => stepFile(-1),
            }),
            h(IconButton, {
              label: t('diff.nextFile'),
              glyph: IconNext,
              size: 13,
              onClick: () => stepFile(1),
            }),
          )
        : null,
      dom(
        'span',
        { className: 'git-scm-diff-tools' },
        !isBinary && lines.length > 0
          ? dom(
              'span',
              {
                className: 'git-scm-file-counts',
                'aria-hidden': 'true',
                title: t('history.files.counts', { additions: addedCount, deletions: deletedCount }),
              },
              dom('span', { className: 'git-scm-file-counts-add' }, `+${addedCount}`),
              dom('span', { className: 'git-scm-file-counts-del' }, `−${deletedCount}`),
            )
          : null,
        h(IconButton, {
          label: t('diff.wordWrap'),
          glyph: IconWrap,
          size: 13,
          active: wordWrap,
          pressed: wordWrap,
          onClick: toggleWrap,
        }),
        props.onStage !== undefined
          ? h(IconButton, {
              label: `${t('action.stage')}: ${diff.path}`,
              glyph: IconPlus,
              size: 13,
              disabled: actionBusy,
              onClick: props.onStage,
            })
          : null,
        props.onUnstage !== undefined
          ? h(IconButton, {
              label: `${t('action.unstage')}: ${diff.path}`,
              glyph: IconMinus,
              size: 13,
              disabled: actionBusy,
              onClick: props.onUnstage,
            })
          : null,
        props.onDiscard !== undefined
          ? h(IconButton, {
              label: `${t('action.discard')}: ${diff.path}`,
              glyph: IconDiscard,
              size: 13,
              danger: true,
              disabled: actionBusy,
              onClick: props.onDiscard,
            })
          : null,
        dom('span', { className: 'git-scm-repo-branch' }, context),
      ),
    ),
    dom(
      'div',
      { className: 'git-scm-diff-body' },
      diff.phase === 'failed' ? h(ErrorNotice, { display: displayOf(diff.error), t }) : null,
      notice === null ? null : dom('div', { className: 'git-scm-notice' }, notice),
      truncated ? dom('div', { className: 'git-scm-notice' }, t('diff.truncated')) : null,
      rows.length === 0
        ? null
        : dom(
            'div',
            { className: wordWrap ? 'git-scm-diff-lines git-scm-diff-lines--wrap' : 'git-scm-diff-lines' },
            body,
          ),
    ),
  )
}

const MemoDiffPanel = safeMemo(DiffPanel)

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

  useEffect(() => {
    if (store.getSnapshot().loaded) store.refresh()
  }, [store])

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

  const repoIdOf = (): string | null => (selected === null ? null : selected.repoId)
  const branchOptions = useMemo(() => branchFilterNames(browse.refs), [browse.refs])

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
        onSort: (sort) => {
          store.setFilters({ sort })
        },
        onDirection: (direction) => {
          store.setFilters({ direction })
        },
        onSearch: (search) => {
          store.setFilters({ search })
        },
        onAuthor: (author) => {
          store.setFilters({ author })
        },
        onBranch: (branch) => {
          store.setFilters({ branch })
        },
        onClearFilters: () => {
          store.setFilters({ search: '', author: '', branch: '' })
        },
        onToggleCommit: (hash) => {
          store.toggleCommit(hash)
        },
        onLoadMore: () => {
          store.loadMoreCommits()
        },
        onRevert: (commit) => {
          const repoId = repoIdOf()
          if (repoId === null) return
          setPending({
            kind: 'revert',
            repoId,
            hash: commit.hash,
            subject: commit.subject,
            merge: commit.parents.length > 1,
          })
        },
        onReset: (commit) => {
          const repoId = repoIdOf()
          if (repoId === null) return
          setPending({
            kind: 'reset',
            repoId,
            hash: commit.hash,
            subject: commit.subject,
            mode: 'mixed',
          })
        },
        onRetry: () => {
          store.refreshBrowse()
        },
        onOpenCommitFile: (commit, entry) => {
          const repoId = repoIdOf()
          if (repoId === null) return
          store.openCommitDiff(repoId, commit.hash, entry.path)
        },
        onFileListing: (listing) => {
          store.setFileListing(listing)
        },
        onToggleFiles: () => {
          store.toggleCommitFiles()
        },
        onToggleCommitDir: (path) => {
          store.toggleCommitDir(path)
        },
        onRetryFiles: (hash) => {
          store.retryCommitFiles(hash)
        },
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
