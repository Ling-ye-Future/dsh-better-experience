/**
 * Client-half tests.
 *
 * `lib/client.js` is a loader wrapper that self-registers, so it is loaded by
 * evaluating its source against a stub `window`. The registered factory is
 * EXECUTED and its exports are asserted directly: the real cordis loader
 * requires `typeof exports.apply === 'function'` (`isApplicable`), so a module
 * that exported only `{ dispose }` would fail to mount.
 *
 * This verifies the three things that matter: the module face is a real plugin,
 * only the desktop client connects, and `document.hasFocus()` suppresses a
 * notification that raced the Host's own foreground check.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_SOURCE = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

/** A real desktop shell location, as the preload sees it. */
const DESKTOP_LOCATION = { protocol: 'dsh-app:', hostname: 'app', origin: 'dsh-app://app' }
/** A plain browser Web GUI location. */
const BROWSER_LOCATION = { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:19387' }

/**
 * Load the client bundle against a stub browser environment and run its factory.
 * @param options - location, focus state, bridge, Notification, and effect ctx.
 * @returns the harness: the module exports, warnings, captured streams.
 */
function loadClient(options = {}) {
  const warnings = []
  const streams = []
  const notifications = []
  const effects = []
  const windowListeners = new Map()
  const documentListeners = new Map()
  const addListener = (registry, name, fn) => {
    const listeners = registry.get(name) ?? new Set()
    listeners.add(fn)
    registry.set(name, listeners)
  }
  const removeListener = (registry, name, fn) => { registry.get(name)?.delete(fn) }
  const emitListeners = (registry, name) => {
    for (const fn of [...(registry.get(name) ?? [])]) fn()
  }

  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.closed = false
      streams.push(this)
    }
    addEventListener(name, fn) { this.listeners.set(name, fn) }
    close() { this.closed = true }
    /** Simulate the Host pushing one frame. */
    emit(name, data) { this.listeners.get(name)?.({ data }) }
  }

  class FakeNotification {
    constructor(title, opts) {
      this.title = title
      this.body = opts?.body
      this.onclick = undefined
      this.onclose = undefined
      this.closed = false
      this.closeCalls = 0
      notifications.push(this)
    }
    close() {
      this.closeCalls++
      if (this.closed) return
      this.closed = true
      this.onclose?.()
    }
  }

  let factory
  let registrationId
  let focused = options.hasFocus === true
  let visibility = options.visibilityState ?? 'visible'
  const window = {
    location: options.location ?? DESKTOP_LOCATION,
    __ModuleLoader__: {
      load(registration) { factory = registration.factory; registrationId = registration.id },
    },
    focus() { this.focused = true },
    addEventListener(name, fn) { addListener(windowListeners, name, fn) },
    removeEventListener(name, fn) { removeListener(windowListeners, name, fn) },
  }

  const document = {
    hasFocus: () => focused,
    get visibilityState() { return visibility },
    addEventListener(name, fn) { addListener(documentListeners, name, fn) },
    removeEventListener(name, fn) { removeListener(documentListeners, name, fn) },
  }

  const sandbox = {
    window,
    document,
    EventSource: FakeEventSource,
    console: { warn: (...args) => warnings.push(args.join(' ')) },
  }
  if (options.withNotification !== false) sandbox.Notification = FakeNotification
  // The real preload exposes `dshDesktop`; the stub written into every other
  // frame is exactly `{ protocolVersion: 1 }`.
  if (options.desktop !== 'absent') {
    sandbox.dshDesktop = options.desktop ?? { protocolVersion: 1, deviceInfo: () => {} }
  }
  sandbox.globalThis = sandbox

  vm.createContext(sandbox)
  vm.runInContext(CLIENT_SOURCE, sandbox)

  assert.equal(typeof factory, 'function', 'the loader registered a factory')
  const api = factory()

  const ctx = {
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ cleanup, label })
      return cleanup
    },
  }

  return {
    api, registrationId, warnings, streams, notifications, effects, window, document, sandbox, ctx,
    emitWindow: name => emitListeners(windowListeners, name),
    emitDocument: name => emitListeners(documentListeners, name),
    windowListenerCount: name => windowListeners.get(name)?.size ?? 0,
    documentListenerCount: name => documentListeners.get(name)?.size ?? 0,
    setFocus: value => { focused = value },
    setVisibility: value => { visibility = value },
  }
}

test('the registered exports are a real cordis plugin: apply is a function', () => {
  const h = loadClient()
  assert.equal(h.registrationId, '@local/dsh-better-notice')
  assert.equal(typeof h.api, 'object')
  assert.notEqual(h.api, null)
  // This is the exact check cordis performs (`isApplicable`).
  assert.equal(typeof h.api.apply, 'function', 'cordis resolves a plugin through exports.apply')
  assert.equal(typeof h.api.dispose, 'function')
})

test('apply(ctx) runs inside a cordis context and registers its effect', () => {
  const h = loadClient()
  const release = h.api.apply(h.ctx)
  assert.equal(typeof release, 'function', 'apply returns a disposer')
  assert.equal(h.effects.length, 1, 'the stream is registered as an effect')
  assert.match(String(h.effects[0].label), /dsh-notice/)
})

test('applying through ctx.effect opens exactly one stream on the desktop client', () => {
  const h = loadClient()
  h.api.apply(h.ctx)
  assert.equal(h.streams.length, 1)
  assert.equal(h.streams[0].url, '/dsh-notice/events')
})

test('apply without an effect registry still activates and returns the disposer', () => {
  const h = loadClient()
  // A capture-only context: no `effect` method at all.
  const release = h.api.apply({})
  assert.equal(h.streams.length, 1, 'the stream still opens')
  assert.equal(typeof release, 'function')
  release()
  assert.equal(h.streams[0].closed, true)
})

test('a plain browser Web GUI never connects', () => {
  const h = loadClient({ location: BROWSER_LOCATION })
  h.api.apply(h.ctx)
  assert.equal(h.streams.length, 0, 'a browser tab must not subscribe')
  assert.equal(h.warnings.length, 0, 'and is not treated as an error')
})

test('an http page carrying a protocolVersion bridge is still not the desktop app', () => {
  // The origin is the primary signal; the stub bridge must not be enough.
  const h = loadClient({ location: BROWSER_LOCATION, desktop: { protocolVersion: 1 } })
  h.api.apply(h.ctx)
  assert.equal(h.streams.length, 0)
})

test('the shell origin without the desktop bridge does not notify', () => {
  // A page that merely mimics the scheme (an HMR frame, an embedded preview)
  // must not start raising system notifications.
  const h = loadClient({ desktop: 'absent' })
  h.api.apply(h.ctx)
  assert.equal(h.streams.length, 0)
})

test('a notice raises a system notification when unfocused', () => {
  const h = loadClient({ hasFocus: false })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '1', kind: 'ask', title: '会话标题', body: '模型正在等待你的回答' }))
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, '会话标题')
  assert.equal(h.notifications[0].body, '模型正在等待你的回答')
})

test('a notice racing the focus change is suppressed when visible and focused', () => {
  const h = loadClient({ hasFocus: true, visibilityState: 'visible' })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '1', kind: 'turn', title: 'T', body: 'B' }))
  assert.equal(h.notifications.length, 0, 'the client closes the focus race itself')
})

test('a minimized desktop still notifies even when Electron reports focus', () => {
  const h = loadClient({ hasFocus: true, visibilityState: 'hidden' })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '2', kind: 'turn', title: 'T', body: 'B' }))
  assert.equal(h.notifications.length, 1, 'hidden beats the stale focus value')
})

test('visible focused DSH closes every active plugin notification', () => {
  const h = loadClient({ hasFocus: false, visibilityState: 'hidden' })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '1', kind: 'turn', title: 'A', body: 'B' }))
  h.streams[0].emit('notice', JSON.stringify({ id: '2', kind: 'task', title: 'C', body: 'D' }))
  assert.equal(h.notifications.length, 2)
  assert.ok(h.notifications.every(n => n.closed === false))

  h.setVisibility('visible')
  h.setFocus(true)
  h.emitWindow('focus')
  assert.ok(h.notifications.every(n => n.closed === true))
})

test('focus cleanup requires both visibility and focus', () => {
  const h = loadClient({ hasFocus: false, visibilityState: 'hidden' })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '1', kind: 'turn', title: 'T', body: 'B' }))
  h.setFocus(true)
  h.emitWindow('focus')
  assert.equal(h.notifications[0].closed, false, 'hidden window is not treated as read')
  h.setFocus(false)
  h.setVisibility('visible')
  h.emitDocument('visibilitychange')
  assert.equal(h.notifications[0].closed, false, 'visible but unfocused is not treated as read')
})

test('notification onclose removes it from later cleanup', () => {
  const h = loadClient({ hasFocus: false, visibilityState: 'hidden' })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '1', kind: 'turn', title: 'T', body: 'B' }))
  h.notifications[0].close()
  h.setVisibility('visible')
  h.setFocus(true)
  h.emitWindow('focus')
  assert.equal(h.notifications[0].closeCalls, 1, 'an already closed notification is no longer tracked')
})

test('a malformed frame is ignored without raising anything', () => {
  const h = loadClient({ hasFocus: false })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', 'not json')
  assert.equal(h.notifications.length, 0)
  assert.equal(h.warnings.length, 0)
})

test('clicking focuses the window and promises nothing more', () => {
  const h = loadClient({ hasFocus: false })
  h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '1', kind: 'turn', title: 'T', body: 'B' }))
  h.notifications[0].onclick()
  assert.notEqual(h.window.focused, undefined)
})

test('a missing Notification API warns once and never falls back to a toast', () => {
  const h = loadClient({ withNotification: false })
  h.api.apply(h.ctx)
  assert.equal(h.streams.length, 0, 'no stream is opened without the API')
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /Notification API/)
})

test('the client renders only the fields it is given', () => {
  const h = loadClient({ hasFocus: false })
  h.api.apply(h.ctx)
  // A frame that somehow carried extra fields must not surface them.
  h.streams[0].emit('notice', JSON.stringify({
    id: '1', kind: 'ask', title: 'T', body: 'B',
    question: 'SECRET', answer: 'SECRET', error: 'SECRET',
  }))
  const rendered = JSON.stringify(h.notifications.map(n => ({ title: n.title, body: n.body })))
  assert.ok(!rendered.includes('SECRET'))
})

test('the disposer closes stream, notifications, and focus listeners', () => {
  const h = loadClient({ hasFocus: false })
  const release = h.api.apply(h.ctx)
  h.streams[0].emit('notice', JSON.stringify({ id: '1', kind: 'turn', title: 'T', body: 'B' }))
  assert.equal(h.windowListenerCount('focus'), 1)
  assert.equal(h.documentListenerCount('visibilitychange'), 1)
  release()
  assert.equal(h.streams[0].closed, true)
  assert.equal(h.notifications[0].closed, true)
  assert.equal(h.windowListenerCount('focus'), 0)
  assert.equal(h.documentListenerCount('visibilitychange'), 0)
  h.streams[0].emit('notice', JSON.stringify({ id: '2', kind: 'turn', title: 'T', body: 'B' }))
  assert.equal(h.notifications.length, 1, 'a disposed client is inert')
})

test('the effect cleanup performs the same teardown as the returned disposer', () => {
  const h = loadClient({ hasFocus: false })
  h.api.apply(h.ctx)
  // Cordis runs the effect's cleanup on fiber unload.
  h.effects[0].cleanup()
  assert.equal(h.streams[0].closed, true)
  h.streams[0].emit('notice', JSON.stringify({ id: '3', kind: 'turn', title: 'T', body: 'B' }))
  assert.equal(h.notifications.length, 0)
})

test('cleanup followed by reapply creates a fresh notification stream', () => {
  const h = loadClient({ hasFocus: false })
  const first = h.api.apply(h.ctx)
  first()
  assert.equal(h.streams[0].closed, true)

  const second = h.api.apply(h.ctx)
  assert.equal(h.streams.length, 2, 'a new activation creates a new EventSource')
  assert.equal(h.streams[1].closed, false)
  h.streams[1].emit('notice', JSON.stringify({ id: '4', kind: 'turn', title: 'T', body: 'B' }))
  assert.equal(h.notifications.length, 1, 'the reloaded activation remains live')
  second()
  second()
  assert.equal(h.streams[1].closed, true, 'cleanup is idempotent')
})

test('a stream error is reported once and does not throw', () => {
  const h = loadClient({ hasFocus: false })
  h.api.apply(h.ctx)
  h.streams[0].emit('error')
  h.streams[0].emit('error')
  assert.equal(h.warnings.length, 1, 'the reconnect notice is emitted once')
})

test('a throwing effect registry is contained and the stream still opens', () => {
  const h = loadClient({ hasFocus: false })
  const badCtx = { effect() { throw new Error('no fiber') } }
  assert.doesNotThrow(() => h.api.apply(badCtx))
  assert.equal(h.streams.length, 1, 'activation falls through to the direct path')
})
