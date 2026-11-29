/**
 * Tests for the `dsh-better-sidebar` adaptation's pure layer.
 *
 * The whole point of `src/client/better-sidebar.ts` is that it reads a service
 * belonging to *another plugin*, which this package cannot import and cannot
 * trust: the value arrives off a Cordis context, so it may be absent, may be an
 * unrelated object, or may throw the moment a property is touched. These tests
 * pin that every one of those outcomes narrows to `undefined` instead of
 * propagating, because the caller treats "unusable" and "absent" identically and
 * neither may abort plugin activation.
 * @module @local/dsh-git-scm/test/client/better-sidebar
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  GIT_SCM_BETTER_SIDEBAR_ORDER,
  GIT_SCM_BETTER_SIDEBAR_TAB_ID,
  asBetterSidebarService,
  hasFeature,
  type BetterSidebarServiceView,
} from '#lib/client/better-sidebar.js'
import { syncBetterSidebarBuiltinGitDefault } from '#lib/index.js'

/** A service shaped like the real one, recording what it was asked. */
function service(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '0.24.1',
    features: ['badge', 'tabLifecycle'],
    registerTab: () => () => {},
    ...overrides,
  }
}

test('the tab id is namespaced, not the colliding built-in git id', () => {
  // better-sidebar's own built-in tab is `id: 'git'`. Registering that id again
  // would replace or be rejected by the host's git page instead of adding a tab,
  // so this asserts the one value the adaptation depends on.
  assert.notEqual(GIT_SCM_BETTER_SIDEBAR_TAB_ID, 'git')
  assert.equal(typeof GIT_SCM_BETTER_SIDEBAR_TAB_ID, 'string')
  assert.ok(GIT_SCM_BETTER_SIDEBAR_TAB_ID.length > 0, 'the id must be a non-empty string')
})

test('a non-object candidate is not a service', () => {
  for (const value of [undefined, null, 0, 42, 'betterSidebar', true]) {
    assert.equal(asBetterSidebarService(value), undefined, `${String(value)} must not narrow to a service`)
  }
})

test('an object without a callable registerTab is not a service', () => {
  assert.equal(asBetterSidebarService({}), undefined, 'registerTab is required')
  assert.equal(asBetterSidebarService({ registerTab: 'nope' }), undefined, 'registerTab must be a function')
  assert.equal(
    asBetterSidebarService({ registerTab: undefined, features: [], version: '0.24.1' }),
    undefined,
    'a present-but-undefined registerTab is still missing',
  )
})

test('an object whose features is not an array is not a service', () => {
  assert.equal(asBetterSidebarService(service({ features: undefined })), undefined)
  assert.equal(asBetterSidebarService(service({ features: 'badge,tabLifecycle' })), undefined)
  assert.equal(asBetterSidebarService(service({ features: null })), undefined)
})

test('an object whose version is not a string is not a service', () => {
  assert.equal(asBetterSidebarService(service({ version: undefined })), undefined)
  assert.equal(asBetterSidebarService(service({ version: 24 })), undefined)
})

test('a candidate that throws when read narrows to undefined without throwing', () => {
  // A Cordis service may be a proxy that throws for a member it does not hold,
  // and a lazily-mounted one may throw from any property. The narrowing must
  // report "unusable" rather than let the throw escape into `apply()`.
  const thrower = new Proxy(
    {},
    {
      get() {
        throw new Error('cannot get property "betterSidebar.registerTab" without inject')
      },
    },
  )
  let result: BetterSidebarServiceView | undefined
  assert.doesNotThrow(() => {
    result = asBetterSidebarService(thrower)
  })
  assert.equal(result, undefined)
})

test('a candidate whose features getter throws narrows to undefined without throwing', () => {
  // The awkward case: `registerTab` reads fine and the failure is one property
  // later, so a narrowing that guarded only the first read would still throw.
  const candidate = service()
  Object.defineProperty(candidate, 'features', {
    enumerable: true,
    get() {
      throw new Error('features are not mounted yet')
    },
  })
  let result: BetterSidebarServiceView | undefined
  assert.doesNotThrow(() => {
    result = asBetterSidebarService(candidate)
  })
  assert.equal(result, undefined)
})

test('a well-formed service narrows to a usable view', () => {
  const real = service()
  const view = asBetterSidebarService(real)
  assert.ok(view, 'a well-formed service must narrow')
  assert.equal(view.version, '0.24.1')
  assert.deepEqual([...view.features], ['badge', 'tabLifecycle'])
  assert.equal(typeof view.registerTab, 'function')
})

test('the narrowed registerTab still reaches its own service', () => {
  // A method lifted off its receiver would lose `this`. The view therefore
  // reports what the service saw, not merely that a function exists.
  const seen: unknown[] = []
  const real = service({
    registerTab(descriptor: unknown) {
      seen.push(descriptor)
      return () => {}
    },
  })
  const view = asBetterSidebarService(real)
  assert.ok(view)
  view.registerTab({ id: 'x' } as never)
  assert.deepEqual(seen, [{ id: 'x' }])
})

test('hasFeature answers membership, not mere presence of the list', () => {
  const view = asBetterSidebarService(service())!
  assert.equal(hasFeature(view, 'badge'), true, 'a listed feature is present')
  assert.equal(hasFeature(view, 'tabLifecycle'), true)
  assert.equal(hasFeature(view, 'fileIcons'), false, 'an unlisted feature is absent')
  assert.equal(hasFeature(view, ''), false)
})

test('hasFeature is false rather than throwing when features is absent or empty', () => {
  const empty = asBetterSidebarService(service({ features: [] }))!
  assert.equal(hasFeature(empty, 'badge'), false, 'an empty capability list advertises nothing')

  // A service instance that predates the capability list fails the narrowing,
  // so the only way `hasFeature` meets a missing list is a view whose list was
  // replaced afterwards. It must answer `false`, never throw.
  const stripped = asBetterSidebarService(service())!
  delete (stripped as { features?: unknown }).features
  let answer: boolean | undefined
  assert.doesNotThrow(() => {
    answer = hasFeature(stripped, 'badge')
  })
  assert.equal(answer, false)
})

test('better-sidebar registration order aligns with standard Source Control slot (20)', () => {
  assert.equal(GIT_SCM_BETTER_SIDEBAR_ORDER, 20)
})

test('syncBetterSidebarBuiltinGitDefault hides built-in git tab only when user has never set tabsEnabled.git', async () => {
  const updates: Array<{ ns: string; patch: Record<string, unknown>; rev?: number }> = []
  const makeCtx = (userTabs?: Record<string, unknown>, valueTabs?: Record<string, unknown>) => ({
    loader: {
      await: () => Promise.resolve(),
      entries: () => [
        {
          disabled: false,
          options: { id: 'exp-better-sidebar', name: 'dsh-better-sidebar', disabled: false },
        },
      ],
    },
    inject(_deps: readonly string[], cb: (sctx: Record<string, unknown>) => void) {
      cb({
        settings: {
          describe: () => [
            {
              ns: 'exp-better-sidebar',
              revision: 11,
              user: userTabs ? { tabsEnabled: userTabs } : {},
              value: { tabsEnabled: valueTabs ?? {} },
            },
          ],
          update: async (ns: string, patch: Record<string, unknown>, rev?: number) => {
            updates.push({ ns, patch, ...(rev === undefined ? {} : { rev }) })
          },
        },
      })
    },
  })

  // 1. Fresh user layer (git === undefined) -> writes tabsEnabled.git = false preserving other tabs
  syncBetterSidebarBuiltinGitDefault(makeCtx(undefined, { subagent: true }) as never)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(updates, [
    {
      ns: 'exp-better-sidebar',
      patch: { tabsEnabled: { subagent: true, git: false } },
      rev: 11,
    },
  ])

  // 2. Explicit user choice (git === true) -> never overwritten
  updates.length = 0
  syncBetterSidebarBuiltinGitDefault(makeCtx({ git: true }, { git: true }) as never)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(updates.length, 0)
})
