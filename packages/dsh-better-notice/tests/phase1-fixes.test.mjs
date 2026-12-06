import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { TaskbarFlasher, FLASHWINFO_SIZE_X64, koffiCandidates } from '../lib/win32-flash.js'
import { isAskToolCall } from '../lib/index.js'
import { NoticeHub } from '../lib/bus.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_SOURCE = readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')

test('TaskbarFlasher retries transient missing window after cooldown instead of permanent lockout', () => {
  let now = 1000
  let resolveCalls = 0
  let hwndToReturn = undefined
  const warnings = []
  const flashed = []

  const seat = {
    flashwInfoSize: FLASHWINFO_SIZE_X64,
    asHandle: v => BigInt(v ?? 0),
    isWindow: hwnd => (hwnd !== undefined ? 1 : 0),
    flash: (hwnd, flags) => { flashed.push({ hwnd: String(hwnd), flags }); return 1 },
    foreground: () => 0n,
    setLastError: () => {},
    lastError: () => 0,
  }

  const flasher = new TaskbarFlasher({
    platform: 'win32',
    now: () => now,
    retryCooldownMs: 2000,
    warn: m => warnings.push(m),
    loadWin32: () => seat,
    resolveWindow: () => { resolveCalls += 1; return hwndToReturn },
  })

  // Cold-start miss (window hidden or process table warming up): returns false, does NOT permanently disable
  assert.equal(flasher.start(), false)
  assert.equal(flasher.available, true, 'transient miss must not latch permanent failure')
  assert.equal(resolveCalls, 1)
  assert.equal(warnings.length, 1)

  // Within cooldown (t = 2500 < 3000): skips expensive re-lookup
  now = 2500
  hwndToReturn = 888n
  assert.equal(flasher.start(), false)
  assert.equal(resolveCalls, 1, 'must respect retry cooldown')

  // After cooldown (t = 3000): retries and recovers cleanly
  now = 3000
  assert.equal(flasher.start(), true, 'recovers once window becomes available after cooldown')
  assert.equal(resolveCalls, 2)
  assert.equal(flasher.hwnd, 888n)
  assert.equal(flashed.length, 1)
  assert.equal(flashed[0].hwnd, '888')
  flasher.dispose()
})

test('koffiCandidates includes koffi-win32-arm64 and prioritizes it on arm64', () => {
  const x64List = koffiCandidates({
    arch: 'x64',
    resourcesPath: 'R:\\res',
    execPath: '',
    moduleDir: 'M:\\lib',
    ancestorDirs: [],
  })
  assert.ok(x64List.some(c => c.includes(path.join('@koromix', 'koffi-win32-arm64', 'win32_arm64', 'koffi.node'))))

  const armList = koffiCandidates({
    arch: 'arm64',
    resourcesPath: 'R:\\res',
    execPath: '',
    moduleDir: 'M:\\lib',
    ancestorDirs: [],
  })
  assert.ok(armList[0].includes(path.join('@koromix', 'koffi-win32-arm64', 'win32_arm64', 'koffi.node')))
})

test('isAskToolCall parses DSH 0.2.x serialized JSON event.data.arguments for PTC run_code', () => {
  const ptcAsk = {
    type: 'tool/call',
    data: {
      turn: 3,
      name: 'run_code',
      arguments: JSON.stringify({ code: 'return await tools.ask_user_question({ questions: [] });' }),
    },
  }
  const ptcOrdinary = {
    type: 'tool/call',
    data: {
      turn: 3,
      name: 'run_code',
      arguments: JSON.stringify({ code: 'return await tools.read_file({ path: "README.md" });' }),
    },
  }
  assert.equal(isAskToolCall(ptcAsk), true)
  assert.equal(isAskToolCall(ptcOrdinary), false)
})

test('NoticeHub cleans up listeners/timers on res.write throw (publish and initial attach) and enforces maxClients', () => {
  class ThrowingResponse extends EventEmitter {
    constructor(throwOnWrite) {
      super()
      this.throwOnWrite = throwOnWrite
      this.ended = false
    }
    writeHead() { return this }
    write() {
      if (this.throwOnWrite()) throw new Error('EPIPE')
      return true
    }
    end() { this.ended = true; this.emit('close'); return this }
  }

  // 1. Throw during initial attach write cleans up close/error listeners immediately
  const hub1 = new NoticeHub({ heartbeatMs: 25 })
  const badInitial = new ThrowingResponse(() => true)
  hub1.attach(badInitial, undefined)
  assert.equal(hub1.clientCount, 0)
  assert.equal(badInitial.listenerCount('close'), 0)
  assert.equal(badInitial.listenerCount('error'), 0)
  hub1.dispose()

  // 2. Throw during publish broadcast invokes unified cleanup (removes listeners & stops timer)
  const hub2 = new NoticeHub({ heartbeatMs: 25 })
  let shouldThrow = false
  const badLater = new ThrowingResponse(() => shouldThrow)
  hub2.attach(badLater, undefined)
  assert.equal(badLater.listenerCount('close'), 1)
  shouldThrow = true
  hub2.publish({ kind: 'turn', title: 'T', body: 'B' })
  assert.equal(hub2.clientCount, 0)
  assert.equal(badLater.listenerCount('close'), 0)
  assert.equal(badLater.listenerCount('error'), 0)
  hub2.dispose()

  // 3. maxClients evicts oldest client cleanly
  const hub3 = new NoticeHub({ maxClients: 2 })
  const r1 = new ThrowingResponse(() => false)
  const r2 = new ThrowingResponse(() => false)
  const r3 = new ThrowingResponse(() => false)
  hub3.attach(r1, undefined)
  hub3.attach(r2, undefined)
  hub3.attach(r3, undefined)
  assert.equal(hub3.clientCount, 2)
  assert.equal(r1.ended, true, 'oldest client must be evicted when maxClients is exceeded')
  assert.equal(r1.listenerCount('close'), 0)
  hub3.dispose()
})

test('client.js resolves dsh-app: EventSource URL cleanly and passes { withCredentials: true }', () => {
  const streams = []
  let factory
  class FakeEventSource {
    constructor(url, opts) {
      this.url = url
      this.opts = opts
      streams.push(this)
    }
    addEventListener() {}
    close() {}
  }

  const sandbox = {
    URL,
    window: {
      location: { protocol: 'dsh-app:', hostname: 'app', origin: 'dsh-app://app', href: 'dsh-app://app/host/local/index.html' },
      __ModuleLoader__: { load(reg) { factory = reg.factory } },
      addEventListener() {},
      removeEventListener() {},
    },
    document: { hasFocus: () => false, visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    EventSource: FakeEventSource,
    Notification: class {},
    dshDesktop: { protocolVersion: 1 },
    console: { warn() {} },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(CLIENT_SOURCE, sandbox)

  const api = factory()
  const release = api.apply({})
  assert.equal(streams.length, 1)
  assert.equal(streams[0].url, 'dsh-app://app/host/local/dsh-notice/events')
  assert.equal(streams[0].opts?.withCredentials, true)
  release()
})
