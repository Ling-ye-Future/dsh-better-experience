/**
 * Browser half of the git source-control plugin: the right-Sidebar tab.
 *
 * This package's client half is published as a **single self-contained bundle**
 * (`lib/client.js`) in the DSH Client bundle format:
 *
 * ```js
 * window.__ModuleLoader__.load({
 *   id: '@local/dsh-git-scm',
 *   factory: (require) => { … return { inject, apply } },
 * })
 * ```
 *
 * The bundle is produced by `scripts/build-client.mjs`, which compiles this file
 * and the modules it imports, then links them into one factory whose only external
 * request is `react`. The format is not cosmetic: the DSH client module system
 * materializes plugins from `window.__ModuleLoader__.load` registrations, so a plain
 * ESM `lib/client.js` would simply never register and the tab would never appear.
 *
 * ## Registration: the two-stage pattern
 *
 * Stage one is a static type declaration into `ctx.sidebarRightTabs`, claiming the
 * `git` kind at the `builtin` band. Stage two is the keyed pair
 * `sidebar.right.pane.tab` and `sidebar.right.pane.tab.title`, both keyed by the
 * same `id`, which is what the tab system looks up when it draws the page and its
 * chip.
 *
 * ## Where the Session id comes from
 *
 * The body's registration passes an `inject` factory, and the slot machinery calls
 * it with the framework-resolved Session id for the occurrence being rendered (a
 * `session`-scoped slot's inject receives `[sessionId]`). The value reaches the
 * component as an ordinary prop. The panel therefore never guesses which Session it
 * belongs to, and the browser never names a directory.
 *
 * ## Transport
 *
 * Every request is a same-origin `fetch` to a document-relative path under the
 * Host's `/api` channel. Authentication is the browser's own same-origin cookie, so
 * no credential is constructed here; see `./client/http.js`.
 *
 * Every registration is wrapped in `ctx.effect`, so unloading the plugin releases
 * the type, the body, the title, and the dictionaries together — an `id` registered
 * twice throws, so leaving any of them behind would break the next load.
 *
 * The module imports only `react` (through the components) and its own modules. It
 * never imports a DSH UI primitive: those live behind internal paths of the shipped
 * packages and are not a public surface for extensions.
 * @module @local/dsh-git-scm/client
 */

import { createElement, useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'

import {
  GIT_SCM_BETTER_SIDEBAR_ORDER,
  GIT_SCM_BETTER_SIDEBAR_TAB_ID,
  asBetterSidebarService,
  hasFeature,
} from './client/better-sidebar.js'
import type { GitScmPanelProps, GitScmUseTabInfo } from './client/components.js'
import { IconBranch } from './client/icons.js'
import { dictionaries } from './client/locales.js'
import { GIT_SCM_LOCALE_NS, GIT_SCM_TAB_ID, GIT_SCM_TAB_KIND } from './shared/index.js'

interface GitPanelChunk {
  readonly GitScmPanel: (props: GitScmPanelProps) => ReturnType<typeof createElement>
  readonly GitScmTitle?: (props: { t?: (k: string) => string }) => ReturnType<typeof createElement>
  readonly resetSessionStores?: () => void
  readonly sessionChangeCount?: (sessionId: string) => number | null
}

declare const __dshLoadChunk: ((spec: string) => Promise<unknown>) | undefined

const HOOKS_KEY = '__DSH_BETTER_GIT_PANEL_HOOKS__'
let cachedPanel: GitPanelChunk | null = null
let inflightPanel: Promise<GitPanelChunk | null> | null = null

function loadGitPanelChunk(): Promise<GitPanelChunk | null> {
  if (cachedPanel) return Promise.resolve(cachedPanel)
  if (inflightPanel) return inflightPanel
  const loader = typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined
  if (!loader) return Promise.resolve(null)
  inflightPanel = Promise.resolve()
    .then(() => loader('./client.panel.js'))
    .then((mod) => {
      const panel = mod as GitPanelChunk | null
      if (panel && typeof panel.GitScmPanel === 'function') {
        cachedPanel = panel
        return panel
      }
      return null
    })
    .catch(() => null)
    .finally(() => {
      inflightPanel = null
    })
  return inflightPanel
}

function readHooks(): { resetSessionStores?: () => void; sessionChangeCount?: (id: string) => number | null } | undefined {
  if (cachedPanel) return cachedPanel
  const host = typeof globalThis !== 'undefined' ? (globalThis as Record<string, unknown>) : undefined
  return host?.[HOOKS_KEY] as { resetSessionStores?: () => void; sessionChangeCount?: (id: string) => number | null } | undefined
}

function resetSessionStores(): void {
  readHooks()?.resetSessionStores?.()
}

function sessionChangeCount(sessionId: string): number | null {
  return readHooks()?.sessionChangeCount?.(sessionId) ?? null
}

function GitScmPanel(props: GitScmPanelProps): ReturnType<typeof createElement> {
  const [panel, setPanel] = useState<GitPanelChunk | null>(() => cachedPanel)
  useEffect(() => {
    if (panel) return undefined
    let cancelled = false
    void loadGitPanelChunk().then((loaded) => {
      if (!cancelled && loaded) setPanel(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [panel])
  if (!panel) {
    return createElement(
      'div',
      { style: { padding: '14px', opacity: 0.7, fontSize: '12px' } },
      typeof props.t === 'function' ? props.t('title') : 'Source Control',
    )
  }
  return createElement(panel.GitScmPanel, props)
}

function GitScmTitle(props: { t?: (k: string) => string }): ReturnType<typeof createElement> {
  return createElement(
    'span',
    { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
    createElement(IconBranch, { size: 14 }),
    createElement('span', null, typeof props.t === 'function' ? props.t('title') : 'Source Control'),
  )
}

/**
 * The page kind this type owns in the sidebar tab system.
 *
 * Re-exported from the wire contract rather than restated, so the Host half, the
 * type registration, and the client bundle cannot drift apart.
 */
export { GIT_SCM_TAB_KIND }

/**
 * Client services this plugin requires before its body runs. The sidebar registry
 * provides both `sidebarRightTabs` (stage one) and `sidebarRight` (navigation);
 * `slots` provides the two keyed seats; `locale` owns the copy.
 *
 * `betterSidebar` belongs to the optional `dsh-better-sidebar` plugin. It is
 * listed as an injection because that is the only way a Cordis context will hand
 * the service over at all, but it is *not* a requirement: a deployment without
 * that plugin simply never provides it, and every registration below is
 * unaffected. Nothing in this file may treat its absence as an error.
 */
export const inject: readonly string[] = [
  'slots',
  'locale',
  'sidebarRight',
  'sidebarRightTabs',
  'remote',
  'betterSidebar',
]

/** The panel body, under the name this plugin's surface has always used. */
export { GitScmPanel }

/**
 * The panel body under the name the earlier skeleton published.
 *
 * A second binding rather than a rename, because the bundle's export list is part
 * of what a consumer sees and dropping a published name is a breaking change for
 * no gain.
 */
export const GitScmBody = GitScmPanel

export { GitScmTitle }
export type { GitScmPanelProps }

/**
 * The registration descriptor this plugin hands to `ctx.slots.register`.
 *
 * `inject` is the field that carries the Session id into the component, and it is
 * declared here rather than widened into the ambient `SlotRegistration` in
 * `src/dsh-ambient.d.ts`: that file is a field-for-field copy of the shipped
 * registry surface, and `inject` belongs to the *registration options* the real
 * `SlotCore.register` accepts, not to the four fields the ambient shape models.
 *
 * Declaring the wider shape locally keeps the call site honest — the value is
 * structurally a `SlotRegistration`, so it typechecks against the ambient signature
 * — without editing a declaration the Host half also reads.
 */
interface GitScmKeyedRegistration {
  /** The seat to contribute into. */
  readonly name: string
  /** The keyed cell, which for a tab type is the type's own `id`. */
  readonly key: string
  /** Dictionary namespace, which puts the framework-synthesized `t` seat on props. */
  readonly locale?: string
  /**
   * The registrant's business face. A session-scoped slot is called with the
   * framework-resolved Session id.
   */
  readonly inject?: (sessionId: string) => Record<string, unknown>
}

/**
 * Read one service off a Cordis context without ever throwing.
 *
 * A proxied Cordis context throws when a service it was not injected with is
 * read, and this plugin must survive a deployment that lacks the Remote
 * carrier. The direct property read is tried first (a plain object context in
 * tests), then the reflective `get`, then the value is simply absent.
 * @param ctx - the Client root context.
 * @param name - the Cordis service name.
 * @returns the service value, or `undefined` when it is not provided.
 */
function readService(ctx: Context, name: string): unknown {
  const view = ctx as unknown as Record<string, unknown>
  try {
    const direct = view[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {
    // Not injected: the reflective read below can still answer without throwing.
  }
  try {
    const reflective = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get
    if (typeof reflective === 'function') return reflective.call(ctx, name, false)
  } catch {
    // No reflective surface either: the service is simply unavailable.
  }
  return undefined
}

/**
 * Client plugin body: register copy, then the tab type, then its body and chip.
 * @param ctx - the client root context carrying the four required services.
 */
export function apply(ctx: Context): void {
  ctx.effect(
    () =>
      ctx.locale.register(GIT_SCM_LOCALE_NS, {
        en: dictionaries.en,
        zh: dictionaries.zh,
      }),
    'git-scm: dictionaries',
  )

  const t = ctx.locale.bind(GIT_SCM_LOCALE_NS)

  // The platform Remote carrier, passed through untouched and narrowed later.
  //
  // Read defensively: a Cordis context *throws* on a read of a service that was
  // not injected, so a deployment whose Client assembly lacks the carrier would
  // otherwise abort this whole body and take the tab with it.
  //
  // The value is deliberately **not** narrowed here. Narrowing means reading
  // `$stream` and `workspaceFiles`, and those live on a Cordis service: the
  // `workspaceFiles` namespace is mounted by another client plugin
  // (`dsh-api-workspace-files`), so a probe that runs while this body activates
  // can raise `cannot get property "remote.workspaceFiles" without inject` —
  // which, escaping `apply()`, fails this plugin's fiber and takes the whole
  // page's boot down with it. Narrowing is therefore left to the store, which
  // runs `asRemoteFace()` when a panel actually mounts — long after every
  // namespace exists. A missing or not-yet-mounted carrier costs only the live
  // refresh: the manual refresh button always works.
  const remoteService = readService(ctx, 'remote')
  const sidebarRightService = readService(ctx, 'sidebarRight')
  const hostUseTabInfo: GitScmUseTabInfo | undefined =
    typeof sidebarRightService === 'object' &&
    sidebarRightService !== null &&
    typeof (sidebarRightService as { useTabInfo?: unknown }).useTabInfo === 'function'
      ? ((sidebarRightService as { useTabInfo: GitScmUseTabInfo }).useTabInfo)
      : undefined

  ctx.effect(() => () => resetSessionStores(), 'git-scm: session-stores')

  const renderBranchIcon = (arg?: unknown) =>
    createElement(IconBranch, {
      size:
        typeof arg === 'number'
          ? arg
          : typeof arg === 'object' && arg !== null && typeof (arg as { size?: unknown }).size === 'number'
            ? (arg as { size: number }).size
            : 16,
    })

  const bodyRegistration: GitScmKeyedRegistration = {
    name: 'sidebar.right.pane.tab',
    key: GIT_SCM_TAB_ID,
    locale: GIT_SCM_LOCALE_NS,
    inject: (sessionId) => ({
      sessionId,
      ...(remoteService === undefined ? {} : { remote: remoteService }),
      ...(hostUseTabInfo === undefined ? {} : { useTabInfo: hostUseTabInfo }),
    }),
  }

  const titleRegistration: GitScmKeyedRegistration = {
    name: 'sidebar.right.pane.tab.title',
    key: GIT_SCM_TAB_ID,
    locale: GIT_SCM_LOCALE_NS,
  }

  let disposed = false
  let nativeRelease: (() => void) | null = null

  const releaseNative = (): void => {
    const fn = nativeRelease
    nativeRelease = null
    if (fn !== null) fn()
  }

  const mountNativeFallback = (): (() => void) => {
    if (nativeRelease !== null) return releaseNative
    let offType: (() => void) | undefined
    let offBody: (() => void) | undefined
    let offTitle: (() => void) | undefined
    try {
      offType = ctx.sidebarRightTabs.register({
        id: GIT_SCM_TAB_ID,
        kind: GIT_SCM_TAB_KIND,
        priority: 'builtin',
        title: () => t('title'),
        guide: [
          {
            id: 'new',
            order: 40,
            title: () => t('guide.new'),
            description: () => t('guide.description'),
            icon: renderBranchIcon,
          },
        ],
      })
      offBody = ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(bodyRegistration, GitScmPanel),
      )
      offTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register(titleRegistration, GitScmTitle),
      )
    } catch (error) {
      offTitle?.()
      offBody?.()
      offType?.()
      throw error
    }
    nativeRelease = () => {
      offTitle?.()
      offBody?.()
      offType?.()
    }
    return releaseNative
  }

  const registerOnBetterSidebar = (
    betterSidebar: NonNullable<ReturnType<typeof asBetterSidebarService>>,
  ): (() => void) =>
    betterSidebar.registerTab({
      id: GIT_SCM_BETTER_SIDEBAR_TAB_ID,
      order: GIT_SCM_BETTER_SIDEBAR_ORDER,
      title: () => t('title'),
      description: () => t('guide.description'),
      icon: (arg?: unknown) =>
        createElement(IconBranch, {
          size:
            typeof arg === 'number'
              ? arg
              : typeof arg === 'object' && arg !== null && typeof (arg as { size?: unknown }).size === 'number'
                ? (arg as { size: number }).size
                : 14,
        }),
      single: true,
      ...(hasFeature(betterSidebar, 'badge')
        ? {
            badge: (_ctx: unknown, scope: { readonly sessionId: string }) =>
              sessionChangeCount(scope.sessionId),
          }
        : {}),
      component: (props) => {
        const candidateUseTabInfo = (props as unknown as { useTabInfo?: unknown }).useTabInfo
        const propUseTabInfo =
          typeof candidateUseTabInfo === 'function'
            ? (candidateUseTabInfo as GitScmUseTabInfo)
            : hostUseTabInfo
        return createElement(GitScmPanel, {
          sessionId: props.scope.sessionId,
          t,
          ...(remoteService === undefined ? {} : { remote: remoteService }),
          ...(propUseTabInfo === undefined ? {} : { useTabInfo: propUseTabInfo }),
        })
      },
    })

  // Mutually exclusive surface selection:
  // When `dsh-better-sidebar` is active, it bridges every registered tab into
  // `sidebarRightTabs` and the start-page guide grid itself. Keeping our own
  // `sidebarRightTabs` fallback mounted at the same time would produce a second
  // duplicate "源代码管理" card whenever better-sidebar's built-in `git` tab is
  // disabled (un-shadowing `priority: 'builtin'`).
  let betterSidebarSync: ReturnType<typeof asBetterSidebarService>
  try {
    betterSidebarSync = asBetterSidebarService(readService(ctx, 'betterSidebar'))
  } catch {
    betterSidebarSync = undefined
  }

  if (betterSidebarSync !== undefined) {
    const activeService = betterSidebarSync
    ctx.effect(
      () => registerOnBetterSidebar(activeService),
      'git-scm: better-sidebar tab',
    )
    return
  }

  // Fallback path when better-sidebar is absent at activation time: mount the
  // three native registrations, and listen via optional `ctx.inject` in case
  // `dsh-better-sidebar` activates later in the boot sequence.
  ctx.effect(() => {
    const release = mountNativeFallback()
    return () => {
      disposed = true
      release()
    }
  }, 'git-scm: sidebar type')

  try {
    const injectable = ctx as unknown as {
      inject?: (deps: readonly string[], callback: (child: Context) => void) => void
    }
    if (typeof injectable.inject === 'function') {
      injectable.inject(['betterSidebar'], (childCtx) => {
        const lateService = asBetterSidebarService(readService(childCtx, 'betterSidebar'))
        if (lateService === undefined) return
        childCtx.effect(() => {
          releaseNative()
          const offBetter = registerOnBetterSidebar(lateService)
          return () => {
            offBetter()
            if (!disposed) {
              try {
                mountNativeFallback()
              } catch {
                // Ignore fallback remount errors during full page teardown.
              }
            }
          }
        }, 'git-scm: better-sidebar tab')
      })
    }
  } catch {
    // Optional late-binding listener is best-effort; native registrations above stand on their own.
  }
}

