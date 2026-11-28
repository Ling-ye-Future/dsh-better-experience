/**
 * Tests for the timed-refresh vocabulary: the interval table, the label keys,
 * normalization, the storage, and the timer's state machine.
 *
 * The timer is exercised with a 10ms interval and real `setTimeout`, because
 * the thing under test *is* the platform timer: a fake clock would verify the
 * arithmetic and none of the scheduling.
 * @module @local/dsh-git-scm/test/client/interval
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  GIT_SCM_REFRESH_INTERVALS,
  createIntervalStorage,
  createIntervalTimer,
  intervalKey,
  normalizeInterval,
  type GitScmIntervalStorage,
} from '#lib/client/interval.js'

/** Wait for real time to pass. */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Wait until a condition holds, or give up.
 *
 * A test run shares the process with the rest of the suite, so a fixed sleep
 * measures the runner's load as much as the timer: a 10ms chain can be starved
 * past any deadline that is short enough to keep the suite quick. Waiting for
 * the *effect* instead keeps the assertion about the timer.
 * @param check - the condition to wait for.
 * @param timeoutMs - how long to keep waiting.
 * @returns whether the condition held.
 */
async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!check() && Date.now() < deadline) await sleep(5)
  return check()
}

test('the offered intervals are off, 30s, 1m, and 5m, in display order', () => {
  assert.deepEqual([...GIT_SCM_REFRESH_INTERVALS], [0, 30_000, 60_000, 300_000])
})

test('every offered interval has its own label key', () => {
  assert.equal(intervalKey(0), 'interval.off')
  assert.equal(intervalKey(30_000), 'interval.30s')
  assert.equal(intervalKey(60_000), 'interval.1m')
  assert.equal(intervalKey(300_000), 'interval.5m')
  // A value that was never offered still renders as something rather than
  // handing the translate a maybe.
  assert.equal(intervalKey(1234), 'interval.off', 'an unoffered interval reads as off')
})

test('normalizeInterval keeps only the offered intervals', () => {
  for (const ms of GIT_SCM_REFRESH_INTERVALS) {
    assert.equal(normalizeInterval(ms), ms, `${String(ms)} is offered and survives`)
  }
  assert.equal(normalizeInterval(1234), 0, 'an interval nobody offered is not run')
  assert.equal(normalizeInterval(-1), 0)
  assert.equal(normalizeInterval(Number.NaN), 0)
  assert.equal(normalizeInterval(Number.POSITIVE_INFINITY), 0)
  assert.equal(normalizeInterval('30000'), 0, 'a string from storage is not coerced into a timer')
  assert.equal(normalizeInterval(null), 0)
  assert.equal(normalizeInterval(undefined), 0)
  assert.equal(normalizeInterval({}), 0)
})

test('the storage round-trips a choice and refuses anything else', () => {
  const memory = new Map<string, string>()
  const original = (globalThis as { localStorage?: unknown }).localStorage
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value)
      },
    },
  })
  try {
    const storage: GitScmIntervalStorage = createIntervalStorage()
    assert.equal(storage.read(), 0, 'nothing stored means off')
    storage.write(60_000)
    assert.equal(storage.read(), 60_000, 'the choice is remembered')
    assert.equal(memory.size, 1, 'exactly one key is written')
    storage.write(1234)
    assert.equal(storage.read(), 0, 'a value that is not offered is stored as off')
  } finally {
    if (original === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: original,
      })
  }
})

test('the storage degrades to memory when the platform store throws', () => {
  const original = (globalThis as { localStorage?: unknown }).localStorage
  // Safari's private mode hands back an object whose *writes* raise, and a
  // blocked third-party frame raises on the property itself; both must leave the
  // picker working for this mount rather than failing the panel.
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: () => {
        throw new Error('storage is not available')
      },
      setItem: () => {
        throw new Error('storage is not available')
      },
    },
  })
  try {
    const storage = createIntervalStorage()
    assert.equal(storage.read(), 0)
    storage.write(30_000)
    assert.equal(storage.read(), 30_000, 'the choice survives in memory for this mount')
  } finally {
    if (original === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: original,
      })
  }
})

test('the storage works when there is no localStorage at all', () => {
  const original = (globalThis as { localStorage?: unknown }).localStorage
  delete (globalThis as { localStorage?: unknown }).localStorage
  try {
    const storage = createIntervalStorage()
    assert.equal(storage.read(), 0)
    storage.write(300_000)
    assert.equal(storage.read(), 300_000)
  } finally {
    if (original !== undefined) {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: original,
      })
    }
  }
})

test('the timer fires repeatedly while it is armed', async () => {
  let ticks = 0
  const timer = createIntervalTimer({ intervalMs: 10, onTick: () => (ticks += 1) })
  const repeated = await waitFor(() => ticks >= 3)
  timer.stop()
  assert.ok(repeated, `a 10ms interval must fire repeatedly, saw ${String(ticks)}`)
})

test('an interval of zero never fires', async () => {
  let ticks = 0
  const timer = createIntervalTimer({ intervalMs: 0, onTick: () => (ticks += 1) })
  await sleep(30)
  assert.equal(ticks, 0, 'off means off')
  assert.equal(timer.resume(), false, 'an unarmed timer cannot be resumed')
  timer.stop()
})

test('arming a positive interval starts the chain and arming zero stops it', async () => {
  let ticks = 0
  const timer = createIntervalTimer({ intervalMs: 0, onTick: () => (ticks += 1) })
  timer.arm(10)
  const started = await waitFor(() => ticks >= 2)
  assert.ok(started, `arming starts firing, saw ${String(ticks)}`)
  timer.arm(0)
  const afterArm = ticks
  await sleep(35)
  assert.equal(ticks, afterArm, 'disarming stops the chain for good, not just once')
  timer.stop()
})

test('a pause is silent and a resume continues the chain', async () => {
  let ticks = 0
  const timer = createIntervalTimer({ intervalMs: 10, onTick: () => (ticks += 1) })
  timer.pause()
  const held = ticks
  await sleep(40)
  assert.equal(ticks, held, 'a paused timer issues nothing')
  assert.equal(timer.resume(), true, 'a resume reports that it is armed')
  const continued = await waitFor(() => ticks > held)
  timer.stop()
  assert.ok(continued, 'the chain continues after the resume')
})

test('a resume whose pause outlasted the interval fires at once', async () => {
  let ticks = 0
  const timer = createIntervalTimer({ intervalMs: 10, onTick: () => (ticks += 1) })
  timer.pause()
  await sleep(40)
  const held = ticks
  // The tick runs synchronously inside the resume, so no sleep is needed: the
  // deadline was already earned while the page was hidden.
  timer.resume()
  assert.equal(ticks, held + 1, 'a pause longer than the interval refreshes immediately on return')
  timer.stop()
})

test('a resume before the interval elapsed waits out the remainder', async () => {
  let ticks = 0
  const timer = createIntervalTimer({ intervalMs: 40, onTick: () => (ticks += 1) })
  timer.pause()
  await sleep(5)
  timer.resume()
  assert.equal(ticks, 0, 'the interval had not elapsed, so nothing fires at once')
  await sleep(15)
  assert.equal(ticks, 0, 'and the remainder is still being waited out')
  const fired = await waitFor(() => ticks >= 1)
  timer.stop()
  assert.ok(fired, 'the resumed chain fires once the interval elapses')
})

test('stop is terminal: nothing fires and nothing can be re-armed', async () => {
  let ticks = 0
  const timer = createIntervalTimer({ intervalMs: 10, onTick: () => (ticks += 1) })
  timer.stop()
  timer.arm(10)
  timer.resume()
  await sleep(35)
  assert.equal(ticks, 0, 'a stopped timer is gone, not merely off')
})
