/**
 * Degradation contract: a host whose win32 half is unusable must still deliver
 * system notifications. This is the load-bearing resilience requirement — the
 * taskbar flash is a nicety, the notification is the feature.
 *
 * The win32 half is stubbed to fail at every stage while the real policy,
 * transport, and route run unchanged.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../lib/index.js'
import { NOTICE_PATH } from '../lib/bus.js'

class FakeResponse extends EventEmitter {
  chunks = []
  status = undefined
  writeHead(status) { this.status = status; return this }
  write(chunk) { this.chunks.push(String(chunk)); return true }
  end() { this.ended = true; this.emit('close'); return this }
  get text() { return this.chunks.join('') }
}

const noticesOf = res => res.text
  .split('\n\n')
  .map(b => b.split('\n').find(l => l.startsWith('data: ')))
  .filter(Boolean)
  .map(l => JSON.parse(l.slice(6)))

function makeContext() {
  const listeners = new Map()
  const routes = new Map()
  const warnings = []
  return {
    listeners,
    routes,
    warnings,
    ctx: {
      logger: { warn: (message, ...rest) => { warnings.push([message, ...rest]) } },
      on(name, listener) { listeners.set(name, listener); return () => { listeners.delete(name) } },
      get: () => undefined,
      connection: { admit: () => ({ peer: {} }) },
      webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
      effect(fn) { const c = fn(); return () => c?.() },
    },
  }
}

const session = (id, title) => ({ header: { id, title } })

test('notifications are delivered even on a host where flashing cannot work', () => {
  // This process is not the DSH desktop client, so the real flasher resolves no
  // window and the plugin must degrade to notification-only behaviour.
  const h = makeContext()
  apply(h.ctx)
  const res = new FakeResponse()
  h.routes.get(NOTICE_PATH).handler({ method: 'GET', headers: {}, url: NOTICE_PATH }, res)

  h.listeners.get('session/event')(session('s1', '会话'), {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })

  const notices = noticesOf(res)
  assert.equal(notices.length, 1, 'the notification is delivered regardless of flashing')
  assert.equal(notices[0].kind, 'turn')
  assert.equal(notices[0].title, '会话')
})

test('the mount never throws when no transport service is served', () => {
  const warnings = []
  const ctx = {
    logger: { warn: (m, ...r) => warnings.push([m, ...r]) },
    on: () => () => {},
    get: () => undefined,
    // A deployment with no webServer at all.
    effect(fn) { const c = fn(); return () => c?.() },
  }
  assert.doesNotThrow(() => apply(ctx))
  assert.ok(warnings.some(w => String(w[0]).includes('通知端点')), 'the missing transport is reported once')
})

test('a route registration failure does not prevent session event handling', () => {
  const listeners = new Map()
  const warnings = []
  const ctx = {
    logger: { warn: (m, ...r) => warnings.push([m, ...r]) },
    on(name, listener) { listeners.set(name, listener); return () => {} },
    get: () => undefined,
    connection: { admit: () => ({ peer: {} }) },
    webServer: { register() { throw new Error('duplicate route') } },
    effect(fn) { const c = fn(); return () => c?.() },
  }
  assert.doesNotThrow(() => apply(ctx))
  assert.ok(warnings.some(w => String(w[0]).includes('注册通知端点失败')))
  // The listener is still live and contained.
  assert.doesNotThrow(() => {
    listeners.get('session/event')(session('s1', 'T'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  })
})
