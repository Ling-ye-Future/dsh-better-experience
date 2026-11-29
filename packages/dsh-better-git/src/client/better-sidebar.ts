/**
 * The `dsh-better-sidebar` adaptation: the tab this plugin contributes when
 * that plugin is installed alongside it.
 *
 * ## Why this file declares shapes instead of importing the package
 *
 * `dsh-better-sidebar` is a *separate* plugin. It is not a dependency of this
 * package and is not resolvable from this package's `node_modules`, so an
 * `import type { TabDescriptor } from 'dsh-better-sidebar'` would make the
 * client half compile only on a machine that happens to have it installed —
 * `tsc` would fail on every other deployment, and the failure would land on a
 * file that is entirely optional at runtime. It would also turn an optional
 * co-installation into a build-time hard dependency, which is exactly the
 * coupling the plugin is trying to avoid.
 *
 * This is the same trade `src/dsh-ambient.d.ts` already makes for the DSH
 * packages themselves: declare the few fields actually touched, copied
 * field-for-field from the real declarations, so the compiler checks the shape
 * without the build resolving a module. The declarations below are verified
 * against `dsh-better-sidebar` 0.24.1
 * (`lib/types/client/service.d.ts`, `TabDescriptor` and `TabComponentProps`).
 *
 * ## Why the tab id is not `git`
 *
 * `dsh-better-sidebar` registers its *own* built-in git tab as
 * `kind: 'git'` at the `extension` band of the native right sidebar. This
 * plugin claims the same `kind: 'git'`, and the ambient declaration is explicit
 * that a kind carries at most one `builtin` and one `extension` registration
 * and that "`builtin` takes the kind unless an `extension` registration
 * overrides it". Co-installed, the built-in wins and this panel disappears.
 *
 * The native sidebar is therefore left to this plugin, while better-sidebar
 * gets a *separate* tab in its own registry, under an id that cannot collide
 * with its built-in `'git'`. See {@link GIT_SCM_BETTER_SIDEBAR_TAB_ID}.
 * @module @local/dsh-git-scm/client/better-sidebar
 */

/**
 * The id this plugin registers its better-sidebar tab under.
 *
 * Deliberately **not** `'git'`: that is already better-sidebar's own built-in
 * tab id, and registering it again would replace the host's git page with this
 * one — or be rejected — rather than adding a tab. A namespaced id keeps the
 * two side by side, which is the whole point of the adaptation.
 */
export const GIT_SCM_BETTER_SIDEBAR_TAB_ID = 'dsh-git-scm'

/** Standard Source Control slot order in `dsh-better-sidebar` (between Files=10 and Subagent=30). */
export const GIT_SCM_BETTER_SIDEBAR_ORDER = 20

/** One tab descriptor as better-sidebar consumes it (the subset we fill). */
export interface BetterSidebarTabDescriptor {
  readonly id: string
  readonly title: string | (() => string)
  readonly description?: string | (() => string)
  readonly icon?: unknown
  readonly order?: number
  readonly single?: boolean
  readonly badge?: (ctx: unknown, scope: { readonly sessionId: string }) => number | string | null
  readonly component: (props: BetterSidebarTabProps) => unknown
}

/**
 * Props the host hands our component (the subset we read).
 *
 * `scope` is where the Session id comes from. The native sidebar hands this
 * panel the same value through a session-scoped slot `inject`; better-sidebar
 * passes it as a prop instead, so the panel's own `sessionId` prop is filled
 * from here and stays the single thing the browser ever names.
 */
export interface BetterSidebarTabProps {
  readonly scope: { readonly sessionId: string }
  readonly visible?: boolean
}

/** The subset of the service this plugin uses. */
export interface BetterSidebarServiceView {
  readonly version: string
  readonly features: readonly string[]
  registerTab(descriptor: BetterSidebarTabDescriptor): () => void
}

/**
 * Read one property off an unknown value without ever throwing.
 *
 * Every read in {@link asBetterSidebarService} goes through this: the value
 * arrives from a Cordis context and from another plugin's service object, so any
 * of its properties may be an accessor that throws (a proxied or lazily-mounted
 * service is the ordinary case). A probe that throws here would escape
 * `apply()` and fail this plugin's fiber, which takes the whole page's boot
 * down with it — the exact failure an earlier Remote probe caused.
 * @param target - the value to read from.
 * @param key - the property name.
 * @returns the property's value, or `undefined` when reading it threw.
 */
function safeGet(target: object, key: string): unknown {
  try {
    return (target as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

/**
 * Structural narrowing; `undefined` when the service is absent or unusable.
 *
 * The *service lookup* is the caller's job (a Cordis context throws on a service
 * read it was not injected with, so that read needs its own guard); this
 * function only validates a value that was already obtained. It answers
 * "can I call `registerTab` on this?" rather than "is this the real
 * better-sidebar?", because a plugin cannot import the real class to ask.
 *
 * Every property read is guarded, so an object that throws on inspection is
 * reported as unusable instead of propagating: the caller treats "unusable" and
 * "absent" identically, and neither may abort plugin activation.
 * @param value - a candidate service, e.g. from `ctx.betterSidebar`.
 * @returns a usable view, or `undefined`.
 */
export function asBetterSidebarService(value: unknown): BetterSidebarServiceView | undefined {
  if (typeof value !== 'object' || value === null) return undefined

  // Read once and reuse: a getter may be expensive, or may throw on a second
  // read even when the first succeeded.
  const registerTab = safeGet(value, 'registerTab')
  if (typeof registerTab !== 'function') return undefined

  const features = safeGet(value, 'features')
  if (!Array.isArray(features)) return undefined

  const version = safeGet(value, 'version')
  if (typeof version !== 'string') return undefined

  return {
    version,
    features: features as readonly string[],
    registerTab: (registerTab as (descriptor: BetterSidebarTabDescriptor) => () => void).bind(value),
  }
}

/**
 * Whether the service advertises a capability.
 *
 * better-sidebar's `features` list is monotonic — capabilities are added and
 * never removed — so membership is the supported way to gate an API that older
 * service instances do not have. A service that predates the list, or an empty
 * one, answers `false` rather than throwing: a consumer that cannot prove a
 * capability available must not use it.
 * @param service - a narrowed service view.
 * @param feature - the capability name, e.g. `'tabLifecycle'`.
 * @returns whether the capability is advertised.
 */
export function hasFeature(service: BetterSidebarServiceView, feature: string): boolean {
  const features = safeGet(service, 'features')
  if (!Array.isArray(features)) return false
  return features.includes(feature)
}
