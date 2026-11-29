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

import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'

import {
  GIT_SCM_BETTER_SIDEBAR_TAB_ID,
  asBetterSidebarService,
} from './client/better-sidebar.js'
import { GitScmPanel, GitScmTitle, type GitScmPanelProps } from './client/components.js'
import { IconBranch } from './client/icons.js'
import { dictionaries } from './client/locales.js'
import { GIT_SCM_LOCALE_NS, GIT_SCM_TAB_ID, GIT_SCM_TAB_KIND } from './shared/index.js'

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

  // Stage one: the type. `id` doubles as the key this type's body and chip register
  // under, so it is the one value that must match across all three.
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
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
          },
        ],
      }),
    'git-scm: sidebar type',
  )

  // Stage two: the body and the chip, both keyed by the type's id.
  //
  // `slots.inject(name, callback)` hands the callback NO arguments — it is not a
  // scoped registry, and the registration goes through the same `ctx.slots`. The
  // callback returns the disposer, and the whole wait is wrapped in `ctx.effect` so
  // unloading cancels a pending wait as well as any live contribution. This is the
  // shape the shipped sidebar packages use.
  const bodyRegistration: GitScmKeyedRegistration = {
    name: 'sidebar.right.pane.tab',
    key: GIT_SCM_TAB_ID,
    locale: GIT_SCM_LOCALE_NS,
    // The Session id arrives here and becomes an ordinary prop. It is the only
    // identity the browser ever names: the Host resolves that Session's working
    // directory itself, so no request from this half can point at a path.
    //
    // `remote` carries the platform service value itself; the store narrows it
    // when the panel mounts, so an early activation cannot freeze live refresh
    // out of a deployment that simply mounts the namespace a moment later.
    inject: (sessionId) => ({
      sessionId,
      ...(remoteService === undefined ? {} : { remote: remoteService }),
    }),
  }
  ctx.effect(
    () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(bodyRegistration, GitScmPanel)),
    'git-scm: sidebar body',
  )

  const titleRegistration: GitScmKeyedRegistration = {
    name: 'sidebar.right.pane.tab.title',
    key: GIT_SCM_TAB_ID,
    locale: GIT_SCM_LOCALE_NS,
  }
  ctx.effect(
    () => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(titleRegistration, GitScmTitle)),
    'git-scm: sidebar title',
  )

  // Stage three: the optional `dsh-better-sidebar` tab.
  //
  // Why this exists at all: better-sidebar registers its own built-in git tab as
  // `kind: 'git'` at the `extension` band, and a kind carries at most one
  // `builtin` and one `extension` — the `extension` registration takes the kind,
  // so co-installed it shadows the type registered above and this panel never
  // appears. Contributing a tab to better-sidebar's own registry under a
  // non-colliding id ({@link GIT_SCM_BETTER_SIDEBAR_TAB_ID}) gives the plugin a
  // surface on both assemblies instead of losing one to the other. The native
  // registration above is deliberately untouched: on a deployment *without*
  // better-sidebar it is the only surface there is.
  //
  // The whole block is wrapped in a try/catch, and that is not belt-and-braces.
  // Probing another plugin's namespace from `apply()` has already taken this
  // page's boot down once (see the `remote` comment above): a throw escaping
  // `apply()` fails this plugin's fiber, which the boot audit reports as "web
  // boot: 1 entry did not activate". Every failure mode here — no service, a
  // service that throws when read, a `registerTab` that rejects the descriptor —
  // must therefore cost at most this one extra tab.
  try {
    // Read defensively: a Cordis context throws on a read of a service it was
    // not injected with, so `ctx.betterSidebar` on an assembly that lacks the
    // plugin is an exception, not `undefined`.
    const betterSidebar = asBetterSidebarService(readService(ctx, 'betterSidebar'))
    if (betterSidebar !== undefined) {
      ctx.effect(
        () =>
          betterSidebar.registerTab({
            id: GIT_SCM_BETTER_SIDEBAR_TAB_ID,
            // Both faces are evaluated at render time, so the tab's copy follows
            // the active locale rather than freezing the one at activation.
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
            // The Session id reaches the panel as a prop here rather than through
            // a session-scoped slot `inject`: better-sidebar hands its component
            // the tab's `scope`, and `scope.sessionId` is the same framework
            // value the slot machinery would have passed. It stays the only
            // identity the browser names — the Host resolves that Session's
            // working directory itself.
            component: (props) =>
              createElement(GitScmPanel, {
                sessionId: props.scope.sessionId,
                t,
                ...(remoteService === undefined ? {} : { remote: remoteService }),
              }),
          }),
        'git-scm: better-sidebar tab',
      )
    }
  } catch {
    // The optional surface is unavailable, which is a supported deployment. The
    // native registrations above are already in place and stand on their own.
  }
}

