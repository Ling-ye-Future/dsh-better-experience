/**
 * Contract tests for the browser half.
 *
 * The browser half ships as a DSH client bundle: `lib/client.js` calls
 * `window.__ModuleLoader__.load({ id, factory })` and nothing else. Those tests
 * therefore drive the artifact exactly as the DSH client module system does —
 * they install a stand-in `window.__ModuleLoader__`, materialize the registered
 * factory with a stand-in `require`, and then call the exported `apply` against
 * a recording Cordis context. Loading the real bundle rather than a plain ESM
 * build is the point: it is the only way to prove the wrapper, the id, the
 * external `react` request, and the exports all survive the build.
 * @module @local/dsh-git-scm/test/client
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const bundlePath = fileURLToPath(new URL('../../lib/client.js', import.meta.url))

/** The package's own identity values, read from the Host-side shared module. */
const { GIT_SCM_LOCALE_NS, GIT_SCM_TAB_ID } = await import('#lib/shared/index.js')

/** One recorded registration, with the disposer its owner returned. */
interface Recorded {
  readonly label: string
  readonly value: unknown
}

/** One element the bundle built through its external `react`. */
interface BuiltElement {
  readonly type: unknown
  readonly props: Record<string, unknown>
  readonly children: readonly unknown[]
}

/** What the bundle registered and what it asked for. */
interface Loaded {
  readonly id: string
  readonly exports: Record<string, unknown>
  readonly required: string[]
  /** Every `createElement` call the factory's modules made, in order. */
  readonly elements: BuiltElement[]
}

/**
 * Execute the real bundle the way the client module system does.
 *
 * `react` is served from a stand-in module table; any other request is recorded
 * and answered with an empty object, which is what makes an accidental runtime
 * dependency observable rather than a crash.
 * @returns the registration id, the factory's exports, and every require made.
 */
function loadBundle(): Loaded {
  const source = readFileSync(bundlePath, 'utf8')
  const registrations: Array<{ id: string; factory: (require: (specifier: string) => unknown) => Record<string, unknown> }> = []

  const window = {
    __ModuleLoader__: {
      mode: 'live' as const,
      pendingQueue: [],
      load(registration: (typeof registrations)[number]) {
        registrations.push(registration)
      },
      create() {
        throw new Error('the bundle must not create the module system')
      },
    },
  }

  // The bundle is a classic script, not a module: evaluate it with `window` in
  // scope, exactly as a parser-blocking `<script>` would.
  const evaluate = new Function('window', `${source}\n`)
  evaluate(window)

  assert.equal(registrations.length, 1, 'the bundle must register exactly one module')
  const registration = registrations[0]!
  assert.equal(registration.id, '@local/dsh-better-git', 'the registration id must be the package name')

  const required: string[] = []
  const elements: BuiltElement[] = []
  const table: Record<string, unknown> = {
    react: {
      // The bundle builds every element through `createElement` (it ships no
      // JSX), so recording the calls is what lets a test read the props a
      // component was handed without a real React renderer in this harness.
      createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => {
        elements.push({ type, props: props ?? {}, children })
        return null
      },
      Fragment: Symbol('Fragment'),
      // The error boundary extends React.Component at module-load time; a stub
      // without it would fail the whole factory, not just the boundary.
      Component: class {
        constructor(...args: unknown[]) {
          for (const arg of args) void arg
        }
      },
    },
  }
  const exports = registration.factory((specifier: string) => {
    required.push(specifier)
    return table[specifier] ?? {}
  })

  return { id: registration.id, exports, required, elements }
}

/**
 * How the stand-in context exposes the platform `remote` service.
 *
 * - `valid`: present and shaped like the real face.
 * - `absent`: not provided at all (a deployment whose Client assembly has no
 *   Remote carrier).
 * - `throwing`: a Cordis-style proxy that *throws* on a read of a service it
 *   was not injected with — the behavior a bare property read must survive.
 * - `unmounted`: a `remote` service that reads fine itself but whose Remote
 *   *namespaces* are not mounted yet, so a read of one throws. This is the
 *   shape that failed the desktop boot: `ctx.remote.workspaceFiles` belongs to
 *   `dsh-api-workspace-files`, which may mount after this plugin activates.
 */
type RemoteMode = 'valid' | 'absent' | 'throwing' | 'unmounted'

/**
 * How the stand-in context exposes the optional `dsh-better-sidebar` service.
 *
 * - `valid`: present and shaped like the real registry.
 * - `absent`: not provided at all — the ordinary deployment, where that plugin
 *   is simply not installed.
 * - `throwing`: a Cordis-style proxy that throws on any read, the shape a bare
 *   `ctx.betterSidebar` read must survive.
 */
type BetterSidebarMode = 'valid' | 'absent' | 'throwing'

/** A context stand-in that records effects and offers the four required services. */
function harness(
  remoteMode: RemoteMode = 'valid',
  betterSidebarMode: BetterSidebarMode = 'absent',
): {
  ctx: unknown
  records: Recorded[]
  disposeAll: () => void
  live: () => number
} {
  const records: Recorded[] = []
  const disposers: Array<() => void> = []
  let live = 0

  const remote = {
    $stream() {
      return {
        async *[Symbol.asyncIterator]() {},
        dispose: async () => {},
      }
    },
    workspaceFiles: {
      async *changes() {},
    },
  }

  const ctx: Record<string, unknown> = {
    effect(callback: () => unknown, label?: string) {
      const returned = callback()
      records.push({ label: label ?? '<unlabeled>', value: returned })
      if (typeof returned === 'function') {
        const disposer = returned as () => void
        live += 1
        disposers.push(() => {
          live -= 1
          disposer()
        })
      }
    },
    inject(_services: readonly string[], callback: (scope: unknown) => void) {
      callback(ctx)
    },
    on() {
      return () => {}
    },
    locale: {
      register(namespace: string, dicts: Record<string, unknown>) {
        records.push({ label: `locale.register:${namespace}`, value: dicts })
        return () => {}
      },
      bind(namespace: string) {
        records.push({ label: `locale.bind:${namespace}`, value: undefined })
        return (key: string) => key
      },
    },
    sidebarRightTabs: {
      register(definition: unknown) {
        records.push({ label: 'sidebarRightTabs.register', value: definition })
        return () => {}
      },
    },
    sidebarRight: { mounted: false },
    slots: {
      register(registration: unknown, component: unknown) {
        records.push({
          label: `slots.register:${(registration as { name: string }).name}`,
          value: { registration, component },
        })
        return () => {}
      },
      /**
       * The real `slots.inject(name, callback)` callback receives NO arguments:
       * it is not a scoped registry. This stand-in therefore calls it with none,
       * so a registration that dereferences a scope parameter fails here instead
       * of only in the browser.
       */
      inject(_name: string, callback: () => unknown) {
        const returned = callback()
        records.push({ label: `slots.inject:${_name}`, value: callback.length })
        return typeof returned === 'function' ? returned : () => {}
      },
    },
  }

  if (remoteMode === 'valid') {
    ctx['remote'] = remote
  } else if (remoteMode === 'throwing') {
    // The real Cordis proxy throws on a read of a service it was not injected
    // with; a bare `ctx.remote` property read would abort `apply` entirely.
    Object.defineProperty(ctx, 'remote', {
      configurable: true,
      get() {
        throw new Error('service "remote" is not injected')
      },
    })
  } else if (remoteMode === 'unmounted') {
    // The service exists, so `ctx.remote` reads fine — but its namespaces are
    // mounted by other client plugins and a Cordis service throws for a member
    // it does not hold yet instead of answering `undefined`. `$stream` is
    // present (the gateway provides it at activation); `workspaceFiles` is not.
    ctx['remote'] = new Proxy(
      {},
      {
        get(_target, key) {
          if (key === '$stream') return remote.$stream
          throw new Error(`cannot get property "remote.${String(key)}" without inject`)
        },
      },
    )
  }

  if (betterSidebarMode === 'valid') {
    // Shaped like the real service: the host calls the returned disposer on
    // fiber disposal, and the harness records it so a test can prove the
    // registration was bound rather than dropped.
    ctx['betterSidebar'] = {
      version: '0.24.1',
      features: ['badge', 'tabLifecycle', 'stateSubscription'],
      registerTab(descriptor: unknown) {
        records.push({ label: 'betterSidebar.registerTab', value: descriptor })
        return () => {
          records.push({ label: 'betterSidebar.disposeTab', value: undefined })
        }
      },
    }
  } else if (betterSidebarMode === 'throwing') {
    // A Cordis context throws on a read of a service it was not injected with.
    // `betterSidebar` is optional, so this read must be guarded like `remote`'s.
    Object.defineProperty(ctx, 'betterSidebar', {
      configurable: true,
      get() {
        throw new Error('service "betterSidebar" is not injected')
      },
    })
  }

  return {
    ctx,
    records,
    disposeAll: () => {
      for (const dispose of disposers) dispose()
    },
    live: () => live,
  }
}

test('the bundle registers itself under the package name and requires only react', () => {
  const loaded = loadBundle()
  assert.equal(loaded.id, '@local/dsh-better-git')
  assert.deepEqual(loaded.required, ['react'], 'react must be the bundle\'s only external request')
})

test('the bundle exports the client plugin surface', () => {
  const { exports } = loadBundle()
  // `GitScmBody` is kept as an alias of the panel: the earlier skeleton published
  // that name, and the bundle's export list is part of what a consumer sees.
  assert.deepEqual(
    Object.keys(exports).sort(),
    ['GIT_SCM_TAB_KIND', 'GitScmBody', 'GitScmPanel', 'GitScmTitle', 'apply', 'inject'],
  )
  assert.equal(exports.GIT_SCM_TAB_KIND, 'git')
  assert.equal(typeof exports.apply, 'function')
  assert.equal(typeof exports.GitScmPanel, 'function')
  assert.equal(exports.GitScmBody, exports.GitScmPanel, 'GitScmBody must alias the panel')
  assert.equal(typeof exports.GitScmTitle, 'function')
})

test('the client requires the sidebar, slot, locale, and remote services', () => {
  const { exports } = loadBundle()
  // `betterSidebar` is listed so a Cordis context will hand the optional
  // service over at all; its absence is a supported deployment, not an error.
  assert.deepEqual([...(exports.inject as readonly string[])], [
    'slots',
    'locale',
    'sidebarRight',
    'sidebarRightTabs',
    'remote',
    'betterSidebar',
  ])
})

test('apply registers both dictionaries for this plugin namespace', () => {
  const { ctx, records } = harness()
  const { exports } = loadBundle()
  ;(exports.apply as (ctx: unknown) => void)(ctx)

  const dictionary = records.find((r) => r.label === `locale.register:${GIT_SCM_LOCALE_NS}`)
  assert.ok(dictionary, 'dictionaries must be registered')
  const dicts = dictionary.value as Record<string, Record<string, string>>
  assert.deepEqual(Object.keys(dicts).sort(), ['en', 'zh'])
  assert.deepEqual(
    Object.keys(dicts.en!).sort(),
    Object.keys(dicts.zh!).sort(),
    'en and zh must carry identical key sets',
  )
})

test('the tab type is claimed at kind git, band builtin, under this plugin id', () => {
  const { ctx, records } = harness()
  const { exports } = loadBundle()
  ;(exports.apply as (ctx: unknown) => void)(ctx)

  const record = records.find((r) => r.label === 'sidebarRightTabs.register')
  assert.ok(record, 'the type must be registered')
  const definition = record.value as {
    id: string
    kind: string
    priority: string
    title: () => string
    guide: readonly { id: string }[]
  }
  assert.equal(definition.id, GIT_SCM_TAB_ID)
  assert.equal(definition.kind, 'git')
  assert.equal(definition.priority, 'builtin')
  assert.equal(definition.title(), 'title')
  assert.equal(definition.guide.length, 1)
  assert.equal(typeof (definition.guide[0] as { icon?: unknown })?.icon, 'function')
})

test('the body and chip occupy both keyed seats under the type id', () => {
  const { ctx, records } = harness()
  const { exports } = loadBundle()
  ;(exports.apply as (ctx: unknown) => void)(ctx)

  for (const seat of ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']) {
    const record = records.find((r) => r.label === `slots.register:${seat}`)
    assert.ok(record, `${seat} must be filled`)
    const { registration, component } = record.value as {
      registration: { key?: string; locale?: string }
      component: unknown
    }
    assert.equal(registration.key, GIT_SCM_TAB_ID, `${seat} key`)
    assert.equal(typeof component, 'function', `${seat} must receive a component`)
  }

  const body = records.find((r) => r.label === 'slots.register:sidebar.right.pane.tab')
  assert.equal(
    (body!.value as { registration: { locale?: string } }).registration.locale,
    GIT_SCM_LOCALE_NS,
  )
})

test('the body registration injects the platform remote service with the session id', () => {
  // The entry forwards the service *value*: narrowing belongs to the store,
  // which runs it when a panel mounts. Forwarding is therefore identity — and
  // it must never depend on a namespace being readable at activation time.
  const { ctx, records } = harness()
  const { exports } = loadBundle()
  ;(exports.apply as (ctx: unknown) => void)(ctx)
  const body = records.find((r) => r.label === 'slots.register:sidebar.right.pane.tab')
  assert.ok(body)
  const registration = (body.value as {
    registration: { inject?: (sessionId: string) => Record<string, unknown> }
  }).registration
  assert.equal(typeof registration.inject, 'function')
  const injected = registration.inject?.('session-live')
  assert.equal(injected?.['sessionId'], 'session-live')
  assert.equal(injected?.['remote'], (ctx as { remote: unknown }).remote)
})

test('apply still registers everything when the context has no remote service', () => {
  // The deployment case the inject entries cannot guarantee: the Client
  // assembly carries no Remote carrier. The tab must still appear, with live
  // refresh simply unavailable.
  const { ctx, records } = harness('absent')
  const { exports } = loadBundle()
  assert.doesNotThrow(() => {
    ;(exports.apply as (ctx: unknown) => void)(ctx)
  })
  assert.ok(records.some((r) => r.label === 'sidebarRightTabs.register'), 'the tab type must still register')
  assert.ok(records.some((r) => r.label === 'slots.register:sidebar.right.pane.tab'), 'the body must still register')
  const body = records.find((r) => r.label === 'slots.register:sidebar.right.pane.tab')
  const registration = (body!.value as {
    registration: { inject?: (sessionId: string) => Record<string, unknown> }
  }).registration
  const injected = registration.inject?.('session-no-remote')
  assert.equal(injected?.['sessionId'], 'session-no-remote')
  assert.equal(injected?.['remote'], undefined, 'no face is injected when there is none')
})

test('apply survives a Cordis proxy that throws when a service was not injected', () => {
  // A proxied Cordis context throws on a read of a service it lacks. A bare
  // `ctx.remote` read would abort the whole body and take the tab with it, so
  // this pins the defensive read.
  const { ctx, records } = harness('throwing')
  const { exports } = loadBundle()
  assert.doesNotThrow(() => {
    ;(exports.apply as (ctx: unknown) => void)(ctx)
  })
  assert.ok(records.some((r) => r.label === 'sidebarRightTabs.register'), 'the tab type must still register')
  assert.ok(records.some((r) => r.label === 'slots.register:sidebar.right.pane.tab'), 'the body must still register')
})

test('apply survives a remote service whose namespaces are not mounted yet', () => {
  // The desktop failure this fix answers: `ctx.remote` reads fine and `$stream`
  // is there, but `remote.workspaceFiles` belongs to another client plugin and
  // is mounted later, and Cordis answers that read by throwing. Probing the
  // namespace from `apply()` used to fail the plugin's fiber — which the Web
  // boot audit turns into "web boot: 1 entry did not activate", i.e. a page that
  // never boots. The tab must register regardless, and the service must still be
  // forwarded so live refresh starts once the namespace exists.
  const { ctx, records } = harness('unmounted')
  const { exports } = loadBundle()
  assert.doesNotThrow(() => {
    ;(exports.apply as (ctx: unknown) => void)(ctx)
  })
  assert.ok(records.some((r) => r.label === 'sidebarRightTabs.register'), 'the tab type must still register')
  assert.ok(records.some((r) => r.label === 'slots.register:sidebar.right.pane.tab'), 'the body must still register')
  const body = records.find((r) => r.label === 'slots.register:sidebar.right.pane.tab')
  const registration = (body!.value as {
    registration: { inject?: (sessionId: string) => Record<string, unknown> }
  }).registration
  const injected = registration.inject?.('session-unmounted')
  assert.equal(injected?.['remote'], (ctx as { remote: unknown }).remote, 'the service is still forwarded')
})

test('slots.inject is called with a zero-argument registration callback', () => {
  const { ctx, records } = harness()
  const { exports } = loadBundle()
  ;(exports.apply as (ctx: unknown) => void)(ctx)

  // The real `slots.inject(name, callback)` hands the callback no arguments.
  // If `apply` were written to dereference a scope parameter, its registrations
  // would never run under this harness and the assertions below would have no
  // records to find — so this test pins the failure cause explicitly.
  for (const seat of ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']) {
    const injection = records.find((r) => r.label === `slots.inject:${seat}`)
    assert.ok(injection, `${seat} must be passed to slots.inject`)
    assert.equal(injection.value, 0, `${seat} callback must declare zero parameters`)
    const record = records.find((r) => r.label === `slots.register:${seat}`)
    assert.ok(record, `${seat} must be filled by the zero-argument callback`)
  }
})

test('unloading releases every registration', () => {
  const { ctx, disposeAll, live } = harness()
  const { exports } = loadBundle()
  ;(exports.apply as (ctx: unknown) => void)(ctx)

  assert.ok(live() > 0, 'apply must install at least one disposal')
  disposeAll()
  assert.equal(live(), 0, 'every registration must be disposable')
})

test('the built bundle source contains no DSH UI primitive request', () => {
  const source = readFileSync(bundlePath, 'utf8')
  assert.ok(
    !/require\(["']@deepseek-ai\//.test(source),
    'the client bundle must not require a DSH package at runtime',
  )
  assert.ok(!/from\s+["']@deepseek-ai\//.test(source), 'the client bundle must ship no bare DSH import')
})

/** The one descriptor the bundle handed to `betterSidebar.registerTab`. */
function betterSidebarDescriptor(records: Recorded[]): {
  id: string
  title: unknown
  description: unknown
  icon?: unknown
  single?: boolean
  component: (props: { scope: { sessionId: string } }) => unknown
} {
  const record = records.find((r) => r.label === 'betterSidebar.registerTab')
  assert.ok(record, 'better-sidebar must be handed a tab descriptor')
  return record.value as ReturnType<typeof betterSidebarDescriptor>
}

test('a better-sidebar tab is registered, and its disposal is bound to the effect', () => {
  // The adaptation's happy path: the service is installed, so the plugin adds a
  // tab to its registry *in addition to* the native registration. The disposer
  // the service returns is what makes this HMR-safe, so the test proves the
  // effect captured it rather than letting it fall on the floor.
  const { ctx, records, disposeAll, live } = harness('valid', 'valid')
  const { exports } = loadBundle()
  assert.doesNotThrow(() => {
    ;(exports.apply as (ctx: unknown) => void)(ctx)
  })

  assert.equal(
    records.filter((r) => r.label === 'betterSidebar.registerTab').length,
    1,
    'exactly one tab must be registered, and only once',
  )
  assert.equal(
    records.filter((r) => r.label === 'sidebarRightTabs.register').length,
    0,
    'native fallback must not double-register when betterSidebar is active',
  )

  assert.ok(live() > 0, 'the adaptation must install a disposal')
  disposeAll()
  assert.equal(live(), 0, 'every registration must be disposable')
  assert.ok(
    records.some((r) => r.label === 'betterSidebar.disposeTab'),
    'unloading must dispose the better-sidebar tab through the disposer the service returned',
  )
})

test('the better-sidebar tab carries a non-colliding id and a session-scoped body', () => {
  // The id is the whole reason this adaptation exists: better-sidebar's own
  // built-in git tab is `id: 'git'`, and re-registering that id would replace
  // the host's page or be rejected instead of adding a tab.
  const { ctx, records } = harness('valid', 'valid')
  const loaded = loadBundle()
  ;(loaded.exports.apply as (ctx: unknown) => void)(ctx)

  const descriptor = betterSidebarDescriptor(records)
  assert.notEqual(descriptor.id, 'git', 'the id must not collide with the built-in git tab')
  assert.equal(descriptor.id, 'dsh-git-scm')
  assert.equal(typeof descriptor.title, 'function')
  assert.equal((descriptor.title as () => string)(), 'title', 'the title is the translated tab title')
  assert.equal(typeof descriptor.description, 'function')
  assert.equal(typeof descriptor.icon, 'function', 'betterSidebar.registerTab receives an icon factory')

  // The panel's Session id comes from better-sidebar's `scope` prop, not from a
  // session-scoped slot inject — so the component must forward it, which is what
  // keeps the browser from ever naming a directory. The harness's React stub
  // records `createElement`, so the props can be read without a renderer.
  const before = loaded.elements.length
  descriptor.component({ scope: { sessionId: 'session-better-sidebar' } })
  assert.equal(loaded.elements.length, before + 1, 'the component must build exactly one element')
  const built = loaded.elements[before]!
  assert.equal(built.props['sessionId'], 'session-better-sidebar')
  assert.equal(typeof built.props['t'], 'function', 'the translate seat must be namespace-bound')
})

test('apply still registers everything when better-sidebar is not installed', () => {
  // The ordinary deployment: this plugin is installed alone. The optional
  // surface is simply absent, and the native registrations are the only ones —
  // they must complete exactly as before.
  const { ctx, records } = harness('valid', 'absent')
  const { exports } = loadBundle()
  assert.doesNotThrow(() => {
    ;(exports.apply as (ctx: unknown) => void)(ctx)
  })

  assert.equal(
    records.filter((r) => r.label === 'betterSidebar.registerTab').length,
    0,
    'no tab may be registered when the service is absent',
  )
  // The effect label is the discriminating signal: a count alone cannot tell
  // "nothing registered" from "registered into something that did not record",
  // so the absence of the adaptation's own effect is asserted directly.
  assert.equal(
    records.filter((r) => r.label === 'git-scm: better-sidebar tab').length,
    0,
    'the adaptation effect must not be installed when the service is absent',
  )
  assert.ok(records.some((r) => r.label === 'sidebarRightTabs.register'), 'the native tab type must still register')
  assert.ok(records.some((r) => r.label === 'slots.register:sidebar.right.pane.tab'), 'the native body must still register')
  assert.ok(
    records.some((r) => r.label === 'slots.register:sidebar.right.pane.tab.title'),
    'the native chip must still register',
  )
})

test('apply survives a Cordis proxy that throws when betterSidebar was not injected', () => {
  // `betterSidebar` belongs to another plugin, so a Cordis context answers the
  // read by *throwing* rather than returning undefined. An unguarded read would
  // abort the whole body — which the boot audit reports as a page that never
  // boots. The native registrations must be unaffected.
  const { ctx, records } = harness('valid', 'throwing')
  const { exports } = loadBundle()
  assert.doesNotThrow(() => {
    ;(exports.apply as (ctx: unknown) => void)(ctx)
  })

  assert.equal(
    records.filter((r) => r.label === 'betterSidebar.registerTab').length,
    0,
    'nothing may be registered when the service cannot be read',
  )
  assert.equal(
    records.filter((r) => r.label === 'git-scm: better-sidebar tab').length,
    0,
    'the adaptation effect must not be installed when the service cannot be read',
  )
  assert.ok(records.some((r) => r.label === 'sidebarRightTabs.register'), 'the native tab type must still register')
  assert.ok(records.some((r) => r.label === 'slots.register:sidebar.right.pane.tab'), 'the native body must still register')
  assert.ok(
    records.some((r) => r.label === 'slots.register:sidebar.right.pane.tab.title'),
    'the native chip must still register',
  )
})
