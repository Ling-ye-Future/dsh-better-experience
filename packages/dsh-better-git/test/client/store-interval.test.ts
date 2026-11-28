/**
 * Tests for the store's timed refresh: what a tick reads, when it is skipped,
 * and how the page-visibility pause and the remembered interval behave.
 *
 * The interval runs on a 10ms timer with real `setTimeout`, because the wiring
 * under test *is* the scheduling: a mock would verify the arithmetic and none of
 * the plumbing. The fetcher answers the routes a test is not inspecting, so a
 * tick's read settles and the next tick is not skipped behind it.
 * @module @local/dsh-git-scm/test/client/store-interval
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { GitScmIntervalStorage } from '#lib/client/interval.js'
import type { GitScmFetch } from '#lib/client/http.js'
import { createGitScmStore, type GitScmStore } from '#lib/client/store.js'
import type { GitRepositorySnapshot } from '#lib/shared/index.js'

/**
 * Let every pending microtask and macrotask turn run.
 *
 * Two turns, not one: the store's request body is an async function, so a
 * response needs a turn to be read and a second one for the state it publishes
 * to be observable.
 */
async function tick(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/** Wait for real time to pass. */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** One request the store issued. */
interface Recorded {
  readonly path: string
  readonly body: Readonly<Record<string, unknown>>
}

/** A fetcher that answers the routes it was given and holds the rest. */
interface Recorder {
  readonly fetcher: GitScmFetch
  readonly requests: Recorded[]
  /** How many requests have been issued, of any route. */
  readonly count: () => number
  /** The indices of the requests seen for one route path. */
  readonly indicesOf: (path: string) => number[]
}

/**
 * Build a recording fetcher.
 *
 * A path present in `auto` is answered as soon as it arrives; a path absent
 * from it is left pending forever, which is how a test keeps one read in flight.
 * @param auto - route path to the success envelope to answer it with.
 * @returns the fetcher and its log.
 */
function recorder(auto: Readonly<Record<string, unknown>> = {}): Recorder {
  const requests: Recorded[] = []
  const fetcher: GitScmFetch = (input, init) => {
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
    const signal = init.signal ?? new AbortController().signal
    return new Promise<Response>((resolve, reject) => {
      const entry: Recorded = { path: input, body }
      requests.push(entry)
      signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
      const canned = auto[input]
      if (canned !== undefined) {
        resolve({ ok: true, status: 200, json: () => Promise.resolve(canned) } as unknown as Response)
      }
    })
  }
  return {
    fetcher,
    requests,
    count: () => requests.length,
    indicesOf: (path) =>
      requests.reduce<number[]>((found, row, index) => {
        if (row.path === path) found.push(index)
        return found
      }, []),
  }
}

/** An in-memory interval storage, which is also the production fallback. */
function memoryStorage(initial = 0): GitScmIntervalStorage & { readonly writes: number[] } {
  let value = initial
  const writes: number[] = []
  return {
    writes,
    read: () => value,
    write: (ms) => {
      writes.push(ms)
      value = ms
    },
  }
}

function repo(repoId: string): GitRepositorySnapshot {
  return {
    repoId,
    name: repoId,
    changes: [],
    counts: { staged: 0, worktree: 0, untracked: 0, conflicted: 0 },
    hasStagedChanges: false,
  }
}

/** A discovery success envelope for one repository list. */
function discovery(repositories: readonly GitRepositorySnapshot[]): unknown {
  return { ok: true, value: { repositories, scanTruncated: false, workspaceRoot: '/w' } }
}

/** The answers for a repository list that is already known. */
function autoWithRepository(): Record<string, unknown> {
  return { 'api/git.discover': discovery([repo('a')]) }
}

/**
 * Create a store on a recording fetcher with an in-memory interval storage.
 *
 * The interval is seeded through the storage rather than through
 * `setRefreshInterval`, because the setter only accepts the four offered
 * intervals: this is the seam that lets a 10ms timer be observed in real time.
 * @param auto - the routes the fetcher answers by itself.
 * @param initialInterval - the interval the storage already holds.
 * @param now - an injectable clock, for the cases that need a *long* interval to
 * look elapsed without waiting five minutes for it.
 */
function harness(
  auto: Readonly<Record<string, unknown>> = {},
  initialInterval = 0,
  now?: () => number,
): {
  store: GitScmStore
  net: Recorder
  storage: GitScmIntervalStorage & { readonly writes: number[] }
} {
  const net = recorder(auto)
  const storage = memoryStorage(initialInterval)
  const store = createGitScmStore({
    sessionId: 's',
    fetcher: net.fetcher,
    intervalStorage: storage,
    ...(now === undefined ? {} : { now }),
  })
  return { store, net, storage }
}

/**
 * Wait until a condition holds, or give up.
 *
 * The same helper the interval tests use: a test run shares the process with the
 * rest of the suite, so a fixed sleep measures the runner's load as much as the
 * timer. Waiting for the *effect* keeps the assertion about the wiring.
 * @param check - the condition to wait for.
 * @param timeoutMs - how long to keep waiting.
 * @returns whether the condition held.
 */
async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!check() && Date.now() < deadline) await sleep(5)
  return check()
}

test('the interval restored from storage is published and armed at creation', async () => {
  const { store, storage } = harness({}, 60_000)
  assert.equal(store.getSnapshot().refreshIntervalMs, 60_000, 'the remembered choice is the state')
  store.setRefreshInterval(30_000)
  assert.equal(store.getSnapshot().refreshIntervalMs, 30_000)
  assert.deepEqual(storage.writes, [30_000], 'the choice is written back for the next mount')
  store.setRefreshInterval(1234)
  assert.equal(store.getSnapshot().refreshIntervalMs, 0, 'a value that was never offered is off')
  assert.deepEqual(storage.writes, [30_000, 0], 'and it is stored as off rather than as 1234')
  store.dispose()
})

test('a tick on the change list runs discovery', async () => {
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  const before = net.count()
  await sleep(150)
  store.dispose()
  const after = net.count()
  assert.ok(after > before, `a tick on the change list must issue a request, saw ${String(after)} total`)
  assert.equal(
    net.indicesOf('api/git.discover').length,
    after,
    'the change list refreshes through discovery and nothing else',
  )
})

test('a tick on a browse view re-reads that view', async () => {
  const { store, net } = harness(
    {
      ...autoWithRepository(),
      'api/git.log': { ok: true, value: { commits: [], truncated: false } },
      'api/git.refs': {
        ok: true,
        value: { branches: [], remoteBranches: [], tags: [], remotes: [] },
      },
    },
    10,
  )
  store.start()
  await tick()
  store.setView('history')
  await tick()
  const logs = net.indicesOf('api/git.log').length
  const discovers = net.indicesOf('api/git.discover').length

  await sleep(150)
  store.dispose()
  assert.ok(net.indicesOf('api/git.log').length > logs, 'the history view is re-read by a tick')
  assert.equal(
    net.indicesOf('api/git.discover').length,
    discovers,
    'a tick while a browse view is showing does not re-scan the repository list',
  )
})

test('a tick is skipped while a read is already in flight', async () => {
  // The history and refs reads are never answered, so the store is permanently
  // busy: a tick that stacked another read on top would cancel this one or be
  // dropped, and either way would be a wasted round trip.
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  store.setView('history')
  await tick()
  const before = net.count()
  await sleep(150)
  const after = net.count()
  store.dispose()
  assert.equal(after, before, 'nothing is issued while a read is still in flight')
})

test('turning auto refresh off stops the chain', async () => {
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  await sleep(150)
  store.setRefreshInterval(0)
  await sleep(5)
  const before = net.count()
  assert.ok(before > 1, `the interval was firing before it was turned off, saw ${String(before)}`)
  await sleep(150)
  const after = net.count()
  store.dispose()
  assert.equal(after, before, 'off is off')
})

test('dispose stops the chain', async () => {
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  await sleep(150)
  store.dispose()
  const before = net.count()
  await sleep(150)
  assert.equal(net.count(), before, 'a disposed store issues nothing')
})

test('a hidden page pauses the timer and a visible one refreshes at once', async () => {
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  store.setPageVisible(false)
  const before = net.count()
  await sleep(150)
  assert.equal(net.count(), before, 'a hidden page must not keep refreshing itself')
  // The pause outlasted the interval, so the deadline was already earned: the
  // panel refreshes on return rather than showing stale content for another
  // interval.
  store.setPageVisible(true)
  await tick()
  assert.ok(
    net.count() > before,
    'returning to a page that was away past its interval refreshes immediately',
  )
  store.dispose()
})

test('a hidden page that returns before its interval waits the remainder out', async () => {
  // A real five-minute interval, so no scheduling jitter can make the pause look
  // longer than it was.
  const { store, net } = harness(autoWithRepository(), 300_000)
  store.start()
  await tick()
  store.setPageVisible(false)
  const before = net.count()
  store.setPageVisible(true)
  await sleep(20)
  assert.equal(net.count(), before, 'the interval had not elapsed, so nothing fires at once')
  assert.equal(store.getSnapshot().refreshIntervalMs, 300_000, 'and the timer is armed all the same')
  store.dispose()
})

test('a page-visibility resume does not stack on a read in flight', async () => {
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  store.setView('history')
  await tick()
  store.setPageVisible(false)
  await sleep(150)
  const before = net.count()
  store.setPageVisible(true)
  await sleep(20)
  assert.equal(net.count(), before, 'the resume is skipped while the history read is still out')
  store.dispose()
})

test('initRepository while the change list is armed is counted as a read in flight', async () => {
  // An empty workspace, so the init is not refused before it is sent, and an init
  // that is never answered: the store stays `initializing` for the rest of the
  // test, which is exactly the window a tick must keep out of.
  const { store, net } = harness({ 'api/git.discover': discovery([]) }, 10)
  store.start()
  await tick()
  store.initRepository()
  await tick()
  const before = net.count()
  await sleep(150)
  store.dispose()
  assert.deepEqual(net.indicesOf('api/git.init'), [before - 1], 'the init was the only request issued')
  assert.equal(net.count(), before, 'a tick must not race the init it is waiting on')
})
test('an unmount pauses the timer without forgetting the chosen interval', async () => {
  const { store, net, storage } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  store.abort()
  const before = net.count()
  await sleep(150)
  assert.equal(net.count(), before, 'an unmounted panel must not keep issuing reads')
  assert.equal(store.getSnapshot().refreshIntervalMs, 10, 'but the interval the user chose is kept')
  assert.deepEqual(storage.writes, [], 'and nothing was written back: the choice was never changed')
  store.dispose()
})

test('a remount resumes the timer the unmount paused', async () => {
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  store.abort()
  const before = net.count()
  // The mount path, in the order the panel runs it.
  store.start()
  store.resumeBrowse()
  const resumed = await waitFor(() => net.count() > before)
  store.dispose()
  assert.ok(resumed, 'a remount must restart the timed refresh the unmount paused')
})

test('re-picking the interval after an unmount takes effect again', async () => {
  const { store, net } = harness({}, 0)
  store.start()
  await tick()
  store.abort()
  store.setRefreshInterval(30_000)
  assert.equal(
    store.getSnapshot().refreshIntervalMs,
    30_000,
    'the picker still works after an unmount: arm must not be swallowed by a terminal stop',
  )
  store.dispose()
})

test('dispose is terminal: no later call revives the timer', async () => {
  // The store was running a 10ms chain, so every path that could revive a
  // merely-paused timer would be visible within the window below.
  const { store, net } = harness(autoWithRepository(), 10)
  store.start()
  await tick()
  store.dispose()
  const before = net.count()
  // Every path that revives a paused timer, in one place: a remount, the picker,
  // and a page becoming visible again.
  store.start()
  store.setRefreshInterval(30_000)
  store.setPageVisible(true)
  await sleep(150)
  assert.equal(net.count(), before, 'a disposed store is gone, not paused')
  assert.equal(
    store.getSnapshot().refreshIntervalMs,
    30_000,
    'the picker still publishes the choice it was handed',
  )
  // The "and `arm` is refused too" half of this is observable only with an
  // interval short enough to fire inside the window, and only the four offered
  // intervals are accepted — so it is proven at the unit level instead, by
  // `interval.test.ts` › "stop is terminal: nothing fires and nothing can be
  // re-armed", which calls `arm` and `resume` after `stop` and waits.
})

test('a remount whose pause outlasted the interval refreshes once, not twice', async () => {
  // A five-minute interval on an injected clock, so "the pause outlasted it" is
  // exact rather than a race. The store's own `Date.now` stays real, because
  // `discover` passes no clock to `run`.
  let fakeNow = 0
  const { store, net } = harness(autoWithRepository(), 300_000, () => fakeNow)
  store.start()
  await tick()
  store.abort()
  const before = net.count()
  // Six minutes pass while the panel is unmounted.
  fakeNow += 360_000
  store.start()
  await tick()
  store.dispose()
  assert.equal(
    net.count() - before,
    1,
    'the resume fires one tick, and start sees discovering already set instead of discovering again',
  )
  assert.equal(net.indicesOf('api/git.discover').length, net.count(), 'and that one read is discovery')
})
