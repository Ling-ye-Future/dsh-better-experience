/**
 * Tests for the live workspace watch: when it starts, how bursts collapse,
 * and how it degrades.
 *
 * The platform `remote` face is stood in by a scriptable fake: `$stream` hands
 * back a queue the test pushes frames into, so a checkout's event burst, a
 * stream failure, and a missing service are all reproducible without a Host.
 * @module @local/dsh-git-scm/test/client/store-live
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { GitScmFetch } from '#lib/client/http.js'
import {
  createGitScmStore,
  DEBOUNCE_REARM_CAP,
  WATCH_REBUILD_DELAYS_MS,
  type GitScmStore,
} from '#lib/client/store.js'
import { asRemoteFace, createDebouncer, watchPathsOf } from '#lib/client/watch.js'
import type { GitRepositorySnapshot } from '#lib/shared/index.js'

/** Let every pending microtask and macrotask turn run. */
async function tick(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/** One fake platform stream: the test pushes frames, the store consumes. */
interface FakeStream {
  readonly frames: Array<{ kind: string }>
  readonly disposed: boolean
  push(kind: string): void
  end(): void
  error(error: unknown): void
}

/** A scriptable `remote` face recording every watch it was asked to open. */
interface FakeRemote {
  readonly face: unknown
  readonly opened: Array<{ readonly name: string }>
  readonly streams: FakeStream[]
}

function fakeRemote(autoEnd = false): FakeRemote {
  /** A pushable async iterable standing in for the supervised stream. */
  function makeStream(name: string, opened: FakeRemote['opened'], streams: FakeStream[]): FakeStream & AsyncIterableIterator<{ value: unknown; accept(): void }> {
    const frames: Array<{ kind: string }> = []
    let pendingResolve: (() => void) | undefined
    let pendingReject: ((error: unknown) => void) | undefined
    let done = autoEnd
    const state = { disposed: false }
    const stream = {
      get disposed() {
        return state.disposed
      },
      frames,
      push(kind: string) {
        frames.push({ kind })
        const w = pendingResolve
        pendingResolve = undefined
        w?.()
      },
      end() {
        done = true
        const w = pendingResolve
        pendingResolve = undefined
        w?.()
      },
      error(error: unknown) {
        done = true
        const w = pendingReject
        pendingReject = undefined
        w?.(error)
      },
      next: async () => {
        for (;;) {
          const frame = frames.shift()
          if (frame !== undefined) {
            // IteratorResult.value is the platform stream item; that item's
            // own `value` is the workspace frame.
            return { value: { value: frame, accept: () => {} }, done: false }
          }
          if (done) return { value: undefined, done: true } as IteratorResult<{ value: unknown; accept(): void }>
          await new Promise<void>((resolve, reject) => {
            pendingResolve = resolve
            pendingReject = reject
          })
        }
      },
      [Symbol.asyncIterator]() {
        return stream
      },
      dispose: async () => {
        state.disposed = true
        done = true
        const w = pendingResolve
        pendingResolve = undefined
        w?.()
      },
    }
    opened.push({ name })
    streams.push(stream as unknown as FakeStream)
    return stream as unknown as FakeStream & AsyncIterableIterator<{ value: unknown; accept(): void }>
  }

  const opened: FakeRemote['opened'] = []
  const streams: FakeStream[] = []
  const face = {
    $stream(options: { name: string }) {
      return makeStream(options.name, opened, streams)
    },
    workspaceFiles: {
      async *changes(_sessionId: string, _path: string, signal: AbortSignal) {
        // The supervised stream's opener; the fake never ends on its own.
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    },
  }
  return { face, opened, streams }
}

/** A recording fetcher answering discovery only. */
function discoveryFetcher(repositories: readonly GitRepositorySnapshot[]): { fetcher: GitScmFetch; calls: () => number } {
  let calls = 0
  const fetcher: GitScmFetch = async (input, init) => {
    void init
    calls += 1
    const body = { ok: true, value: { repositories, scanTruncated: false, workspaceRoot: '/w' } }
    void input
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as unknown as Response
  }
  return { fetcher, calls: () => calls }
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

test('watchPathsOf watches .git and the workspace-relative repository root', () => {
  assert.deepEqual(watchPathsOf('project'), ['project/.git', 'project'])
  assert.deepEqual(watchPathsOf('nested/project/'), ['nested/project/.git', 'nested/project'])
  assert.deepEqual(watchPathsOf('.'), ['.git', '.'], 'the workspace-root repository stays relative')
})

test('asRemoteFace accepts the real shape and rejects the broken ones', () => {
  const good = fakeRemote()
  assert.notEqual(asRemoteFace(good.face), undefined)
  assert.equal(asRemoteFace(undefined), undefined)
  assert.equal(asRemoteFace(null), undefined)
  assert.equal(asRemoteFace(42), undefined)
  assert.equal(asRemoteFace({}), undefined)
  assert.equal(asRemoteFace({ $stream: () => {} }), undefined, '$stream without workspaceFiles is not enough')
  assert.equal(
    asRemoteFace({ workspaceFiles: {} }),
    undefined,
    'workspaceFiles without changes is not enough',
  )
})

test('asRemoteFace degrades instead of throwing when the service refuses a read', () => {
  // A Cordis service *throws* for a member it does not hold instead of
  // answering `undefined`, and `workspaceFiles` is mounted by another client
  // plugin. Letting that raise would fail the calling fiber — from `apply()`
  // that is a page that cannot boot — so narrowing must swallow it.
  const refused = new Proxy(
    {},
    {
      get(_target, key) {
        if (key === '$stream') {
          return () => ({
            async *[Symbol.asyncIterator]() {},
            dispose: async () => {},
          })
        }
        throw new Error(`cannot get property "remote.${String(key)}" without inject`)
      },
    },
  )
  assert.equal(asRemoteFace(refused), undefined)

  // The same shape one level down: `workspaceFiles` exists but `changes` is not
  // readable (a provider that has not published its methods yet).
  const nested = {
    $stream: () => ({
      async *[Symbol.asyncIterator]() {},
      dispose: async () => {},
    }),
    get workspaceFiles() {
      throw new Error('cannot get property "remote.workspaceFiles" without inject')
    },
  }
  assert.equal(asRemoteFace(nested), undefined)
})

test('live watch starts after discovery, one stream per watched path', async () => {
  const remote = fakeRemote()
  const { fetcher } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  assert.equal(store.isLive(), false, 'nothing is live before discovery')
  store.start()
  await tick()
  assert.equal(store.isLive(), true, 'the watch is live once discovery applied a root')
  // Two watched paths per repository.
  assert.equal(remote.opened.length, 2)
  assert.ok(remote.opened.some((row) => row.name.includes('a/.git')))
  assert.ok(remote.opened.some((row) => row.name.endsWith('a') && !row.name.includes('.git')))
  store.dispose()
})

test('a change burst collapses into one refresh', async () => {
  const remote = fakeRemote()
  const { fetcher, calls } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  const before = calls()

  // A checkout's burst: many frames inside the debounce window.
  for (const stream of remote.streams) {
    for (let index = 0; index < 5; index += 1) stream.push('change')
  }
  // The debounce window is 250 ms; the first refresh lands after it.
  await new Promise((resolve) => {
    setTimeout(resolve, 400)
  })
  await tick()
  const afterBurst = calls()
  assert.ok(afterBurst > before, 'the burst triggered at least one refresh')
  const firstDelta = afterBurst - before

  // Within the same window no further refresh may have stacked; over a longer
  // horizon the total stays bounded (a second pass at most, from the trailing
  // re-entrancy guard).
  await new Promise((resolve) => {
    setTimeout(resolve, 400)
  })
  await tick()
  const settleDelta = calls() - afterBurst
  assert.ok(settleDelta <= firstDelta, 'no request storm: trailing refreshes are bounded')
  store.dispose()
})

test('disposing the store closes every platform stream', async () => {
  const remote = fakeRemote()
  const { fetcher } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  assert.equal(remote.streams.length, 2)
  store.dispose()
  await tick()
  for (const stream of remote.streams) {
    assert.equal(stream.disposed, true, 'dispose must close the platform stream')
  }
})

test('abort (panel unmount) closes the watches; they are not restarted until a refresh', async () => {
  const remote = fakeRemote()
  const { fetcher } = discoveryFetcher([repo('a')])
  const store: GitScmStore = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  assert.equal(remote.streams.every((s) => s.disposed), false)
  store.abort()
  await tick()
  assert.equal(remote.streams.every((s) => s.disposed), true, 'unmount closes the watches')
  assert.equal(store.isLive(), false)
  store.dispose()
})

test('a missing or broken remote face degrades to manual refresh', async () => {
  const { fetcher, calls } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher })
  store.start()
  await tick()
  assert.equal(store.isLive(), false, 'no remote means no live watch')
  assert.equal(calls(), 1, 'discovery still ran')
  assert.equal(store.getSnapshot().loaded, true, 'the panel is fully functional')
  store.dispose()
})

test('a stream error does not crash the store', async () => {
  const remote = fakeRemote()
  const { fetcher } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  assert.equal(store.isLive(), true)
  // Kill one of the two streams with a throw; the panel must stay up.
  remote.streams[0]?.error(new Error('watch died'))
  await tick()
  assert.equal(store.getSnapshot().error, null, 'no error state was surfaced')
  store.dispose()
})

test('the debouncer fires once for a burst and not at all after dispose', async () => {
  let fired = 0
  const debouncer = createDebouncer(30)
  debouncer.onFire(() => {
    fired += 1
  })
  debouncer.notify()
  debouncer.notify()
  debouncer.notify()
  await new Promise((resolve) => {
    setTimeout(resolve, 80)
  })
  assert.equal(fired, 1, 'a burst fires once')
  debouncer.notify()
  debouncer.cancel()
  await new Promise((resolve) => {
    setTimeout(resolve, 80)
  })
  assert.equal(fired, 1, 'cancel stops the pending fire but keeps the callback')
  debouncer.notify()
  await new Promise((resolve) => {
    setTimeout(resolve, 80)
  })
  assert.equal(fired, 2, 'the same debouncer works after a remount')
  debouncer.notify()
  debouncer.dispose()
  await new Promise((resolve) => {
    setTimeout(resolve, 80)
  })
  assert.equal(fired, 2, 'dispose cancels and forgets the callback')
})

/** A recording fetcher answering discovery and every browse route. */
function browseFetcher(
  repositories: readonly GitRepositorySnapshot[],
): { fetcher: GitScmFetch; calls: (path: string) => number } {
  const counts = new Map<string, number>()
  const fetcher: GitScmFetch = async (input, init) => {
    void init
    counts.set(input, (counts.get(input) ?? 0) + 1)
    const value =
      input === 'api/git.discover'
        ? { repositories, scanTruncated: false, workspaceRoot: '/w' }
        : input === 'api/git.log'
          ? { commits: [], truncated: false }
          : input === 'api/git.refs'
            ? { branches: [], remoteBranches: [], tags: [], remotes: [] }
            : input === 'api/git.output'
              ? { entries: [] }
              : { entries: [] }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, value }),
    } as unknown as Response
  }
  return { fetcher, calls: (path) => counts.get(path) ?? 0 }
}

test('a watch that ends without an abort is rebuilt with no user action', async () => {
  const remote = fakeRemote()
  const { fetcher } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  assert.equal(store.isLive(), true)
  const openedBefore = remote.opened.length

  // End both streams (no abort): the generator returns, the store rebuilds.
  for (const stream of remote.streams) stream.end()
  // The first rebuild is scheduled after 250 ms; wait past it.
  await new Promise((resolve) => {
    setTimeout(resolve, 350)
  })
  await tick()
  assert.ok(
    remote.opened.length > openedBefore,
    'a dead watch must be re-opened without any user action',
  )
  assert.equal(store.isLive(), true, 'the rebuilt pair is live again')
  // The rebuilt streams are fresh, not the ended ones.
  const rebuilt = remote.streams.slice(openedBefore)
  assert.equal(rebuilt.some((stream) => stream.disposed), false, 'the rebuilt streams are alive')
  store.dispose()
})

test('a half-dead watch tears down and rebuilds the pair, so .git does not stay dead', async () => {
  const remote = fakeRemote()
  const { fetcher } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  assert.equal(store.isLive(), true)
  const openedBefore = remote.opened.length

  // End only ONE of the two streams: the generator must return (the pair is
  // torn down), and the store must rebuild both paths — the `.git` half cannot
  // be left dead behind a surviving root stream.
  remote.streams[0]?.end()
  await new Promise((resolve) => {
    setTimeout(resolve, 350)
  })
  await tick()
  const rebuilt = remote.opened.slice(openedBefore)
  assert.equal(rebuilt.length, 2, 'both paths are re-opened')
  assert.ok(rebuilt.some((row) => row.name.includes('.git')), 'the .git path is watched again')
  assert.ok(rebuilt.some((row) => !row.name.includes('.git')), 'the root path is watched again')
  assert.equal(store.isLive(), true, 'the rebuilt pair is live again')
  store.dispose()
})

test('after the rebuild budget is exhausted the watch stays dead and live is false', async () => {
  // Every stream the remote opens ends immediately, so each rebuild attempt
  // dies as soon as it is consumed and the backoff budget drains purely on
  // the timer schedule: 250, 500, 1000, 2000, 4000 ms, then give up.
  const remote = fakeRemote(true)
  const { fetcher } = discoveryFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  // The auto-ending pair already died; the first rebuild attempt is due at
  // 250 ms. Wait past the whole schedule plus a generous catch-up window.
  const total = WATCH_REBUILD_DELAYS_MS.reduce((sum, delay) => sum + delay, 0) + 1000
  await new Promise((resolve) => {
    setTimeout(resolve, total)
  })
  await tick()
  assert.ok(remote.opened.length > 2, 'the schedule did attempt to rebuild')
  assert.equal(
    store.isLive(),
    false,
    'after the budget is spent, live degrades honestly instead of retrying forever',
  )
  const openedAfterGiveUp = remote.opened.length
  // No further attempt may be scheduled: the give-up path deleted the repo's
  // rebuild record, so wait out the longest delay and confirm no new pair.
  const maxDelay = WATCH_REBUILD_DELAYS_MS[WATCH_REBUILD_DELAYS_MS.length - 1]!
  await new Promise((resolve) => {
    setTimeout(resolve, maxDelay + 1000)
  })
  await tick()
  assert.equal(
    remote.opened.length,
    openedAfterGiveUp,
    'no further attempts are made after the budget is exhausted',
  )
  assert.equal(store.isLive(), false, 'live stays false after the give-up')
  store.dispose()
})

test('a live event re-reads only the browse views the user has opened', async () => {
  const remote = fakeRemote()
  const { fetcher, calls } = browseFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  assert.equal(store.isLive(), true)
  assert.equal(calls('api/git.log'), 0, 'no browse read before any view is opened')
  assert.equal(calls('api/git.refs'), 0)
  assert.equal(calls('api/git.output'), 0)
  assert.equal(calls('api/git.stash-list'), 0)

  // A live event with nothing opened: only discovery may run.
  for (const stream of remote.streams) stream.push('change')
  await new Promise((resolve) => {
    setTimeout(resolve, 350)
  })
  await tick()
  assert.equal(calls('api/git.log'), 0, 'no history read for a view never opened')
  assert.equal(calls('api/git.refs'), 0, 'no refs read for a view never opened')
  assert.equal(calls('api/git.output'), 0, 'no output read for a view never opened')
  assert.equal(calls('api/git.stash-list'), 0, 'no stash read for a view never opened')

  // Open history: the history view is read, and the refs with it (the branch
  // filter); output and stash stay idle.
  store.setView('history')
  await tick()
  assert.equal(calls('api/git.log'), 1, 'opening history read it')
  assert.equal(calls('api/git.refs'), 1, 'the branch filter read the refs with it')
  assert.equal(calls('api/git.output'), 0)
  assert.equal(calls('api/git.stash-list'), 0)
  const afterOpen = calls('api/git.log')

  // A live event now re-reads history only — not output, not stash.
  for (const stream of remote.streams) stream.push('change')
  await new Promise((resolve) => {
    setTimeout(resolve, 350)
  })
  await tick()
  assert.equal(calls('api/git.log'), afterOpen + 1, 'the opened history view was re-read')
  assert.equal(calls('api/git.refs'), afterOpen + 1, 'the opened refs view was re-read')
  assert.equal(calls('api/git.output'), 0, 'the never-opened output view was not re-read')
  assert.equal(calls('api/git.stash-list'), 0, 'the never-opened stash was not re-read')
  store.dispose()
})

/** A fetcher answering discovery only; every browse read never settles. */
function stuckBrowseFetcher(
  repositories: readonly GitRepositorySnapshot[],
): { fetcher: GitScmFetch; calls: (path: string) => number } {
  const counts = new Map<string, number>()
  const fetcher: GitScmFetch = async (input, init) => {
    void init
    counts.set(input, (counts.get(input) ?? 0) + 1)
    if (input === 'api/git.discover') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, value: { repositories, scanTruncated: false, workspaceRoot: '/w' } }),
      } as unknown as Response
    }
    // A browse read that never settles: the phase stays `loading` forever,
    // which is exactly the never-settling request the re-arm cap is about.
    return new Promise<Response>(() => {})
  }
  return { fetcher, calls: (path) => counts.get(path) ?? 0 }
}

test('a never-settling browse read cannot starve live refresh past the re-arm cap', async () => {
  const remote = fakeRemote()
  const { fetcher, calls } = stuckBrowseFetcher([repo('a')])
  const store = createGitScmStore({ sessionId: 's', fetcher, remote: remote.face })
  store.start()
  await tick()
  assert.equal(store.isLive(), true)
  store.setView('history')
  await tick()
  assert.equal(store.getSnapshot().browse.historyPhase, 'loading')
  assert.equal(calls('api/git.discover'), 1, 'only the opening discovery ran so far')

  // Every live event re-arms a trailing pass while the read is stuck. After
  // `DEBOUNCE_REARM_CAP` consecutive re-arms the refresh must run anyway, so
  // a second discovery pass happens without the stuck read ever settling.
  for (let index = 0; index < DEBOUNCE_REARM_CAP; index += 1) {
    for (const stream of remote.streams) stream.push('change')
    await new Promise((resolve) => {
      setTimeout(resolve, 300)
    })
    await tick()
  }
  assert.ok(
    calls('api/git.discover') >= 2,
    'the cap forced a refresh through despite the in-flight read',
  )
  store.dispose()
})
