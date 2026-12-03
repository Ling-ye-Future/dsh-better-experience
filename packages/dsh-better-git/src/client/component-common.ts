import { createElement, memo, useCallback, useRef, useSyncExternalStore, type FunctionComponent, type ReactNode } from 'react'
import { changeCount } from './changes.js'
import { GitScmClientError, describeError, type GitScmErrorDisplay } from './errors.js'
import type { GitScmFetch } from './http.js'
import type { GitScmLocaleKey } from './locales.js'
import { createGitScmStore, type GitScmStore, type GitScmStoreOptions, type GitScmStoreState } from './store.js'
import { GIT_SCM_CSS } from './styles.js'

/** The translate function the seat binds to this plugin's namespace. */
export type GitScmTranslate = (
  key: GitScmLocaleKey,
  params?: Readonly<Record<string, string | number>>,
) => string

export type GitScmGlyph = FunctionComponent<{ readonly size?: number }>

export const h = createElement

export function safeMemo<P extends object>(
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

export function dom(type: string, props?: DomProps | null, ...children: ReactNode[]): ReactNode {
  return createDomElement(type, props ?? null, ...children)
}

export function renderIcon(glyph: GitScmGlyph, size?: number): ReactNode {
  return size === undefined ? h(glyph, {}) : h(glyph, { size })
}

export function displayOf(error: GitScmClientError | null): GitScmErrorDisplay {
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

export function useFallbackTabInfo(): GitScmTabInfo {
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

export const SESSION_STORES = new Map<string, SessionStoreEntry>()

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

export function shallowEqualRecord<T extends Record<string, unknown>>(a: T, b: T): boolean {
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
