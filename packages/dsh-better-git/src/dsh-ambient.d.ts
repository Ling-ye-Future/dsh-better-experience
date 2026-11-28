/**
 * Minimal structural declarations for the DSH services this plugin consumes.
 *
 * DSH 0.2.0-rc.1 ships its packages as an installed runtime payload under the
 * DSH installation, not as npm dependencies a plugin resolves from its own
 * `node_modules`. Rather than depend on those packages (which would pin an
 * unpublished tarball path), this project declares the few surfaces it actually
 * touches, copied field-for-field from the real declarations noted per block.
 *
 * These declarations describe shapes only. They install nothing, provide no
 * runtime, and are erased by the compiler: the emitted JavaScript contains no
 * DSH import, which is what lets the Host half run inside DSH and the browser
 * half run inside the client module loader.
 *
 * Verified against DSH 0.2.0-rc.1 at:
 * - host/node_modules/@deepseek-ai/cordis/lib/types/service.d.ts
 * - host/node_modules/@deepseek-ai/cordis/lib/types/fiber.d.ts
 * - host/node_modules/@deepseek-ai/dsh-client-ui-slots
 * - host/node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/lib/types/client/index.d.ts
 * - host/node_modules/@deepseek-ai/dsh-client-locale/lib/types/client/index.d.ts
 *
 * The Host half's own DSH surfaces (subprocess, connection, sessions, and the
 * session persistence store) are declared structurally in
 * `src/host/services.ts` instead, because that half reads them off the live
 * Context rather than importing their packages.
 * @module @local/dsh-git-scm/dsh-ambient
 */

declare module '@deepseek-ai/cordis' {
  /** Cordis context: the plugin's handle on services, effects, and disposal. */
  export interface Context {
    /**
     * Run a registration and bind its disposer to this fiber. The returned
     * value is ignored; the callback's own cleanup (or the service's returned
     * disposer) is invoked when the plugin unloads.
     */
    effect(callback: () => unknown, label?: string): void
    /**
     * Wait for the named services, then run the callback with a scoped context
     * that carries them. Registration inside runs only once they exist.
     */
    inject(services: readonly string[] | Record<string, unknown>, callback: (scope: Context) => void): void
    /** Subscribe to an event; returns the unsubscribe function. */
    on(event: string, listener: (...args: readonly unknown[]) => void): () => void
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  /**
   * A component a slot accepts. React components satisfy this structurally: a
   * function taking a props object and returning renderable output. Declared
   * loosely on purpose, so this project's components typecheck against `react`'s
   * own `FunctionComponent` without either library depending on the other.
   */
  export type SlotComponent<Props = Record<string, unknown>> = (
    props: Props,
  ) => unknown

  /** One slot registration descriptor. */
  export interface SlotRegistration {
    /** The seat's public name, e.g. `sidebar.right.pane.tab`. */
    readonly name: string
    /** Keyed seats use `key` to address one cell; list seats use `id`. */
    readonly key?: string
    readonly id?: string
    /** Owning locale namespace for the seat's copy. */
    readonly locale?: string
    /** Ordering within the seat. */
    readonly order?: number
  }

  /**
   * One synchronous disposer, or an iterable of them, returned by an `inject`
   * callback. Mirrors the shipped
   * `type SlotInjectionEffect = (() => void) | Iterable<() => void, void, void>`
   * (`dsh-client-ui-renderer/lib/types/client/registry.d.ts`).
   */
  export type SlotInjectionEffect = (() => void) | Iterable<() => void>

  /** The client slot registry. */
  export interface SlotRegistry {
    /** Register a component into a seat; returns the disposer. */
    register<Props>(registration: SlotRegistration, component: SlotComponent<Props>): () => void
    /**
     * Install an effect for each declaration lifetime of a seat, and return the
     * disposer cancelling the wait.
     *
     * The callback takes **no** arguments: it is not handed a scoped registry,
     * and it registers through the same `ctx.slots` it was called on. The
     * shipped signature is
     * `inject(key: keyof SlotMap & string, callback: () => SlotInjectionEffect): () => void`
     * (`dsh-client-ui-renderer/lib/types/client/registry.d.ts`). An earlier
     * revision here declared a `(scope) => void` callback, which is a shape the
     * real registry never passes — the callback would dereference `undefined`
     * the moment the seat appeared.
     * @param name - the seat to wait for.
     * @param callback - returns the disposer (or disposers) to install.
     * @returns the idempotent disposer cancelling the wait.
     */
    inject(name: string, callback: () => SlotInjectionEffect): () => void
  }

  declare module '@deepseek-ai/cordis' {
    interface Context {
      slots: SlotRegistry
    }
  }
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right' {
  /**
   * Stage one of a tab type's registration: a static declaration with no
   * runtime hook. `id` is the implementation's identity in the tab system and
   * is also the key its body and title register under. A second registration of
   * the same `id` throws, and a `kind` carries at most one `builtin` and one
   * `extension` registration.
   */
  export interface SidebarRightTabDefinition {
    /** Unique identity, and the key the body and title seats use. */
    readonly id: string
    /** The page kind this type owns, e.g. `git`. */
    readonly kind: string
    /** Globs over `dsh-resource://` addresses; omit for a page opened by kind. */
    readonly patterns?: readonly string[]
    /** `builtin` takes the kind unless an `extension` registration overrides it. */
    readonly priority?: 'builtin' | 'extension' | 'fallback'
    /** Veto one resource-address match. */
    readonly canOpen?: (address: string) => boolean
    /** The tab chip's text, captured when the tab opens. */
    readonly title: (address: string) => string
    /** Guide-page entry boxes that open this type. */
    readonly guide?: readonly SidebarRightGuideEntry[]
    /** Keep the body mounted while another tab is in front. */
    readonly keepMounted?: boolean
    /** Allow more than one tab of this type. */
    readonly multiple?: boolean
  }

  /** One entry box on the guide page. */
  export interface SidebarRightGuideEntry {
    readonly id: string
    readonly order: number
    readonly title: () => string
    readonly description?: () => string
    readonly icon?: unknown
  }

  /** The tab-type registry, provided as `ctx.sidebarRightTabs`. */
  export interface SidebarRightTabRegistry {
    /** Register a type; returns the disposer. Registering an `id` twice throws. */
    register(definition: SidebarRightTabDefinition): () => void
  }

  /** The navigation face, provided as `ctx.sidebarRight`. */
  export interface SidebarRightController {
    /** Open (or focus) a page of the given kind. */
    openTab(kind: string, options?: { readonly params?: Readonly<Record<string, unknown>> }): void
    /** Register a per-kind close hook; returns the disposer. */
    registerCloseHandler(kind: string, handler: (...args: readonly unknown[]) => void): () => void
    /** Whether the sidebar is currently mounted. */
    readonly mounted: boolean
  }

  /** Services this plugin requires before its body runs. */
  export const inject: readonly string[]

  declare module '@deepseek-ai/cordis' {
    interface Context {
      sidebarRightTabs: SidebarRightTabRegistry
      sidebarRight: SidebarRightController
    }
  }
}

declare module '@deepseek-ai/dsh-client-locale' {
  /** Locale dictionary: flat key to template string with `{name}` placeholders. */
  export type LocaleDict = Record<string, string>

  /** The locale registry, provided as `ctx.locale`. */
  export interface LocaleRuntime {
    /**
     * Register every locale for one namespace in a single call; returns the
     * disposer removing them. A duplicate `(ns, locale)` pair throws.
     */
    register(namespace: string, dicts: Readonly<Record<string, LocaleDict>>): () => void
    /** Bind a namespace to a translate function reading the active locale at call time. */
    bind(namespace: string): (key: string, params?: Readonly<Record<string, string | number>>) => string
  }

  declare module '@deepseek-ai/cordis' {
    interface Context {
      locale: LocaleRuntime
    }
  }
}
