/**
 * Host plugin entry: the module the Cordis loader imports for the `git-scm`
 * row.
 *
 * The transport is HTTP, not a Typert Remote namespace. The Host registers
 * exact Fetch routes on Connection's shared `/api` channel
 * (`ctx.connection.fetch.register`), and the browser calls them with a
 * same-origin `fetch`. Connection's `/api` prefix route applies the Host/Origin
 * fence and browser authentication before dispatch, so a route handler only
 * ever sees an already-authenticated request.
 *
 * ## Why an object plugin rather than the retired service class
 *
 * The previous revision exported a `TypertRemoteService` subclass, because it
 * expected the browser to call a generated Remote namespace. That generator is
 * not part of the installed DSH runtime, so the class could never have been
 * reachable from the client — and a service class is a poor fit for HTTP routes
 * anyway. The loader accepts an object plugin carrying `apply` (and reads
 * `inject` and `Config` off the same object), which is exactly the shape this
 * half needs: one `apply` that registers all Git routes.
 *
 * ## Why the routes are registered inside `ctx.effect`
 *
 * `ctx.connection.fetch.register` returns an asynchronous disposer that deletes
 * the route from Connection's own map. Nothing calls that disposer unless the
 * registration is bound to this plugin's fiber, and a leaked route would make
 * the *next* load of this plugin throw — registering the same path twice is an
 * error. `registerGitScmRoutes` wraps each registration, so unloading releases
 * the routes together.
 * @module @local/dsh-git-scm
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

import { DEFAULT_DEADLINE_MS } from './host/git.js'
import { DEFAULT_MAX_DIFF_BYTES, registerGitScmRoutes, type Config as GitScmConfig } from './host/service.js'
import { GIT_IDENTITY_LIMIT } from './shared/index.js'

export type Config = GitScmConfig

/** The identity list is read through a stable reference and does not restart routes on edit. */
export const Config = z.object({
  maxDiffBytes: z.number().default(DEFAULT_MAX_DIFF_BYTES),
  deadlineMs: z.number().default(DEFAULT_DEADLINE_MS),
  privacyCheckBeforeCommit: z.boolean().default(true).volatile()
    .description('Scan staged additions for embedded credentials or local machine paths before committing.'),
  commitIdentities: z.array(z.object({
    id: z.string().required(),
    name: z.string().required(),
    email: z.string().required(),
  })).max(GIT_IDENTITY_LIMIT).default([]).volatile(),
})
export { registerGitScmRoutes }

/** Stable plugin name, for the loader's diagnostics. */
export const name = 'git-scm'

/**
 * Services this plugin requires before it activates.
 *
 * - `connection` provides the `/api` Fetch-route registry every request arrives
 *   through. Without it there is no transport at all, so it is a hard
 *   dependency rather than a runtime check.
 * - `subprocess` resolves the git executable and spawns every git process.
 * - `sessions` is the live Session store: it resolves a Session identity to its
 *   working directory through `get(sessionId).header.cwd`, which is the fence
 *   that keeps a request inside a real workspace.
 *
 * `sessionPersistence` is deliberately **not** listed. A Cordis `inject` entry
 * is a hard activation dependency, so requiring persistence would stop this
 * plugin from loading at all on a deployment with no persistence backend. It is
 * instead read leniently through `services.sessionPersistence()` and used only
 * as the cold-Session fallback: without it the plugin still resolves live
 * Sessions and degrades to "live sessions only".
 */
export const inject: readonly string[] = ['connection', 'subprocess', 'sessions']

interface SettingsDescriptorView {
  readonly ns: string
  readonly revision?: number
  readonly user?: Readonly<Record<string, unknown>>
  readonly value?: Readonly<Record<string, unknown>>
}

interface SettingsServiceView {
  describe?: (options?: { readonly redactSecrets?: boolean }) => readonly SettingsDescriptorView[]
  update?: (ns: string, patch: Readonly<Record<string, unknown>>, expectedRevision?: number) => Promise<unknown>
}

interface LoaderEntryView {
  readonly disabled?: boolean
  readonly options?: {
    readonly id?: string
    readonly name?: string
    readonly disabled?: boolean
  }
}

/**
 * Default-hide `dsh-better-sidebar`'s duplicate built-in `git` tab when both
 * plugins are active and the user has never explicitly toggled `tabsEnabled.git`
 * in Side Card settings (`user.tabsEnabled.git === undefined`).
 *
 * Uses optional `ctx.inject(['settings'], ...)` rather than adding `settings` to
 * hard `inject`, so deployments without the settings service still activate.
 * @param ctx - the plugin's Host context.
 */
interface LoaderView {
  entries?: () => Iterable<LoaderEntryView>
  await?: () => Promise<unknown>
}

function readHostLoader(ctx: Context): LoaderView | undefined {
  try {
    const reflective = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get
    if (typeof reflective === 'function') {
      const got = reflective.call(ctx, 'loader', false)
      if (got !== undefined && got !== null && typeof got === 'object') {
        return got as LoaderView
      }
    }
  } catch {
    // Fall back to direct property read on plain-object unit test mocks.
  }
  try {
    const direct = (ctx as unknown as Record<string, unknown>)['loader']
    if (direct !== undefined && direct !== null && typeof direct === 'object') {
      return direct as LoaderView
    }
  } catch {
    // Cordis proxy throws on uninjected direct property read; ignore safely.
  }
  return undefined
}

export function syncBetterSidebarBuiltinGitDefault(ctx: Context): void {
  const hostCtx = ctx as unknown as {
    inject?: (deps: readonly string[], callback: (child: Readonly<Record<string, unknown>>) => void) => void
  }
  if (typeof hostCtx.inject !== 'function') return
  try {
    hostCtx.inject(['settings'], (sctx) => {
      const loader = readHostLoader(ctx)
      void Promise.resolve(loader?.await?.())
        .then(async () => {
          const settings = sctx['settings'] as SettingsServiceView | undefined
          if (typeof settings?.describe !== 'function' || typeof settings.update !== 'function') return

          const activeLoader = readHostLoader(ctx) ?? loader
          let sidebarId: string | undefined
          for (const entry of activeLoader?.entries?.() ?? []) {
            const opts = entry.options
            if (
              opts?.name === 'dsh-better-sidebar' &&
              entry.disabled !== true &&
              opts.disabled !== true &&
              typeof opts.id === 'string' &&
              opts.id.length > 0
            ) {
              sidebarId = opts.id
              break
            }
          }
          if (sidebarId === undefined) return

          const row = settings.describe({ redactSecrets: true }).find((item) => item.ns === sidebarId)
          if (row === undefined) return

          const userTabs = row.user?.['tabsEnabled']
          if (
            typeof userTabs === 'object' &&
            userTabs !== null &&
            typeof (userTabs as Readonly<Record<string, unknown>>)['git'] === 'boolean'
          ) {
            // Respect explicit user choice in Side Card settings.
            return
          }

          const currentValueTabs = row.value?.['tabsEnabled']
          const existingTabs =
            typeof currentValueTabs === 'object' && currentValueTabs !== null && !Array.isArray(currentValueTabs)
              ? (currentValueTabs as Readonly<Record<string, unknown>>)
              : {}
          if (existingTabs['git'] === false) return

          await settings.update(sidebarId, { tabsEnabled: { ...existingTabs, git: false } }, row.revision)
        })
        .catch(() => {
          // Optional preference sync must never affect git route availability.
        })
    })
  } catch {
    // Non-fatal if context mock or stripped runtime rejects optional inject.
  }
}

/**
 * Host plugin body: register the Git routes on Connection's API channel.
 * @param ctx - the plugin's own Host context.
 * @param config - deployment policy from the `git-scm` row.
 */
export function apply(ctx: Context, config: Config = {}): void {
  registerGitScmRoutes(ctx, config)
  syncBetterSidebarBuiltinGitDefault(ctx)
}
