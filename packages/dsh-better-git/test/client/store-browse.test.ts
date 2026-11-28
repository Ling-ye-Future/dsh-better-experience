/**
 * Tests for the store's browse reads: history, refs, and the Git output.
 *
 * The rules under test are the ones that only show up when the user acts faster
 * than the Host answers: a filter changed while a read is in flight, a selection
 * moved between two responses, and a page appended onto a list the Host has since
 * shifted. Each is driven with a stand-in `fetch` whose responses the test
 * resolves by hand, which is the only way the interleavings are reachable.
 * @module @local/dsh-git-scm/test/client/store-browse
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { GitScmFetch } from '#lib/client/http.js'
import { GIT_SCM_VIEW_ORDER, createGitScmStore, outputEntryKey, showFileKey, type GitScmStore } from '#lib/client/store.js'
import type {
  GitChangeEntry,
  GitCommitFileEntry,
  GitLogCommit,
  GitRefsValue,
  GitRepositorySnapshot,
} from '#lib/shared/index.js'

/** One recorded request, with the resolver its test will call. */
interface Recorded {
  readonly path: string
  readonly body: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal
  readonly respond: (value: unknown) => void
  readonly fail: (status: number) => void
}

/** A recording `fetch` stand-in whose responses the test resolves by hand. */
interface Recorder {
  readonly fetcher: GitScmFetch
  readonly requests: Recorded[]
  readonly at: (index: number) => Recorded
  readonly count: () => number
  /** The request indices whose path is one route. */
  readonly indicesOf: (path: string) => number[]
}

/** Build a recording fetcher. */
function recorder(): Recorder {
  const requests: Recorded[] = []
  const fetcher: GitScmFetch = (input, init) => {
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
    const signal = init.signal ?? new AbortController().signal
    return new Promise<Response>((resolve, reject) => {
      const entry: Recorded = {
        path: input,
        body,
        signal,
        respond(value) {
          resolve({ ok: true, status: 200, json: () => Promise.resolve(value) } as unknown as Response)
        },
        fail(status) {
          resolve({ ok: false, status, json: () => Promise.resolve({}) } as unknown as Response)
        },
      }
      requests.push(entry)
      signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    })
  }
  return {
    fetcher,
    requests,
    at: (index) => {
      const found = requests[index]
      if (found === undefined) throw new Error(`no request at index ${String(index)}`)
      return found
    },
    count: () => requests.length,
    indicesOf: (path) =>
      requests.reduce<number[]>((out, request, index) => {
        if (request.path === path) out.push(index)
        return out
      }, []),
  }
}

/** Let every pending microtask and macrotask turn run. */
async function tick(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/** Build a repository snapshot. */
function repo(repoId: string): GitRepositorySnapshot {
  const changes: GitChangeEntry[] = []
  return {
    repoId,
    name: repoId,
    changes,
    counts: { staged: 0, worktree: 0, untracked: 0, conflicted: 0 },
    hasStagedChanges: false,
  }
}

/** Build one commit with only the fields under test spelled out. */
function commit(hash: string, overrides: Partial<GitLogCommit> = {}): GitLogCommit {
  return {
    hash,
    abbreviatedHash: hash.slice(0, 7),
    parents: [],
    author: 'Ada Lovelace',
    authorEmail: 'ada@example.com',
    date: 1_700_000_000_000,
    subject: `subject ${hash}`,
    refs: [],
    ...overrides,
  }
}

/** A history envelope body. */
function history(commits: readonly GitLogCommit[], truncated = false, nextSkip?: number | null): unknown {
  return { ok: true, value: { commits, truncated, nextSkip } }
}

/** A refs envelope body. */
function refs(value: Partial<GitRefsValue> = {}): unknown {
  return {
    ok: true,
    value: {
      branches: value.branches ?? [],
      remoteBranches: value.remoteBranches ?? [],
      tags: value.tags ?? [],
      remotes: value.remotes ?? [],
    },
  }
}

/** An output envelope body. */
function output(entries: readonly unknown[]): unknown {
  return { ok: true, value: { entries } }
}

/** Create a store, drive discovery to completion, and return the recorder. */
async function discovered(
  repositories: readonly GitRepositorySnapshot[] = [repo('a')],
): Promise<{ store: GitScmStore; net: Recorder }> {
  const net = recorder()
  const store = createGitScmStore({ sessionId: 'session-1', fetcher: net.fetcher })
  store.start()
  await tick()
  net.at(0).respond({ ok: true, value: { repositories, scanTruncated: false, workspaceRoot: '/w' } })
  await tick()
  return { store, net }
}

test('remote config posts exactly one change, reports failures, and immediately reloads refs on success', async (t) => {
  const { store, net } = await discovered()
  t.after(() => store.abort())
  store.setView('refs')
  await tick()
  const refsPath = 'api/git.refs'
  const configPath = 'api/git.remote-config'
  const getLast = (path: string) => {
    const index = net.indicesOf(path).at(-1)
    assert.ok(index !== undefined, path)
    return net.at(index)
  }
  const before = { name: 'origin', fetchUrl: 'https://example.invalid/fetch.git', pushUrl: 'https://example.invalid/push.git' }
  getLast(refsPath).respond(refs({ remotes: [before] }))
  await tick()

  let saved = 0
  const failures: unknown[] = []
  const clear = () => store.remoteConfig('a', 'origin', { action: 'set-push-url', url: null },
    () => { saved += 1 }, (error) => failures.push(error.code),
  )
  clear()
  clear()
  await tick()
  assert.equal(store.getSnapshot().busy['a'], true)
  assert.equal(net.indicesOf(configPath).length, 1, 'refuse duplicate save while busy')
  assert.deepEqual(getLast(configPath).body, {
    sessionId: 'session-1', repoId: 'a', name: 'origin', action: 'set-push-url', url: null,
  })
  getLast(configPath).respond({ ok: false, code: 'git-scm/remote-config-failed', message: 'config locked' })
  await tick()
  assert.equal(saved, 0, 'a failure must not close the editor')
  assert.deepEqual(failures, ['git-scm/remote-config-failed'])
  assert.equal(net.indicesOf(refsPath).length, 1, 'failure must not invalidate the list')
  assert.deepEqual(store.getSnapshot().browse.refs?.remotes, [before])
  assert.notEqual(store.getSnapshot().busy['a'], true)

  clear()
  await tick()
  assert.equal(net.indicesOf(configPath).length, 2, 'failure leaves a retry available')
  getLast(configPath).respond({ ok: true, value: { applied: true } })
  await tick()
  assert.equal(saved, 1)
  assert.equal(net.indicesOf(refsPath).length, 2)
  assert.deepEqual(getLast(refsPath).body, { sessionId: 'session-1', repoId: 'a' })
  const after = { ...before, pushUrl: before.fetchUrl }
  getLast(refsPath).respond(refs({ remotes: [after] }))
  await tick()
  assert.deepEqual(store.getSnapshot().browse.refs?.remotes, [after])
})

test('a saved remote cannot refresh the wrong repository; a refs read error stays separate', async (t) => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  t.after(() => store.abort())
  store.setView('refs')
  await tick()
  const configPath = 'api/git.remote-config'
  const refsPath = 'api/git.refs'
  const edit = { action: 'set-fetch-url', url: 'git@example.invalid:new.git' } as const
  const onFailed = () => assert.fail('list errors must not be reported as failed saves')
  store.remoteConfig('a', 'origin', edit, () => {}, onFailed)
  await tick()
  const oldConfig = net.indicesOf(configPath)[0]
  assert.ok(oldConfig !== undefined)
  store.selectRepository('b')
  await tick()
  const bRefs = net.indicesOf(refsPath).at(-1)
  assert.ok(bRefs !== undefined)
  assert.equal(net.at(bRefs).body['repoId'], 'b')
  const before = net.indicesOf(refsPath).length
  net.at(oldConfig).respond({ ok: true, value: { applied: true } })
  await tick()
  assert.equal(net.indicesOf(refsPath).length, before)
  assert.equal(net.at(bRefs).signal.aborted, false)
  assert.equal(store.getSnapshot().browse.repoId, 'b')
  net.at(bRefs).respond(refs())

  store.remoteConfig('a', 'origin', edit, () => {}, onFailed)
  await tick()
  assert.equal(net.indicesOf(configPath).length, 1, 'ignore submission from a stale selection')
  let saved = false
  store.remoteConfig('b', 'origin', edit, () => { saved = true }, onFailed)
  await tick()
  const currentConfig = net.indicesOf(configPath).at(-1)
  assert.ok(currentConfig !== undefined)
  assert.equal(net.at(currentConfig).body['repoId'], 'b')
  net.at(currentConfig).respond({ ok: true, value: { applied: false } })
  await tick()
  const freshRefs = net.indicesOf(refsPath).at(-1)
  assert.ok(freshRefs !== undefined && freshRefs !== bRefs)
  net.at(freshRefs).respond({ ok: false, code: 'git-scm/git-failed', message: 'refs read failed' })
  await tick()
  assert.equal(saved, true)
  assert.equal(store.getSnapshot().browse.refsError?.code, 'git-scm/git-failed')
})

test('pull sends the explicit target when one is named and nothing extra when it is not', async (t) => {
  const { store, net } = await discovered()
  t.after(() => store.abort())
  store.pull('a')
  await tick()
  const implicit = net.indicesOf('api/git.pull').at(-1)
  assert.ok(implicit !== undefined)
  assert.deepEqual(net.at(implicit).body, { sessionId: 'session-1', repoId: 'a' })
  net.at(implicit).respond({ ok: true, value: { applied: true } })
  await tick()

  store.pull('a', { remote: 'origin', branch: 'main', setUpstream: true })
  await tick()
  const explicit = net.indicesOf('api/git.pull').at(-1)
  assert.ok(explicit !== undefined && explicit !== implicit)
  assert.deepEqual(net.at(explicit).body, {
    sessionId: 'session-1', repoId: 'a', remote: 'origin', branch: 'main', setUpstream: true,
  })
  net.at(explicit).respond({ ok: true, value: { applied: true } })
  await tick()

  store.pull('a', { remote: 'origin', branch: 'main' })
  await tick()
  const plainTarget = net.indicesOf('api/git.pull').at(-1)
  assert.ok(plainTarget !== undefined)
  assert.deepEqual(net.at(plainTarget).body, { sessionId: 'session-1', repoId: 'a', remote: 'origin', branch: 'main' })
  net.at(plainTarget).respond({ ok: true, value: { applied: true } })
})

test('branch toolbar remote operations track the accepted request per repository', async (t) => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  t.after(() => store.dispose())
  const operation = (id: string) => store.getSnapshot().remoteOperations[id]
  const cases = [
    ['fetch', () => store.fetch('a')],
    ['pull', () => store.pull('a')],
    ['pull', () => store.pull('a', { remote: 'origin', branch: 'main' })],
    ['push', () => store.push('a')],
    ['push', () => store.push('a', { setUpstream: true })],
    ['sync', () => store.sync('a')],
  ] as const
  for (const [verb, start] of cases) {
    const route = 'api/git.' + verb
    const count = net.indicesOf(route).length
    start()
    start()
    await tick()
    const indices = net.indicesOf(route)
    assert.equal(indices.length, count + 1)
    assert.equal(operation('a')?.phase, 'running')
    assert.equal(operation('b'), undefined)
    const last = indices.at(-1)
    assert.ok(last !== undefined)
    net.at(last).respond({ ok: true, value: { applied: true, repository: repo('a') } })
    await tick()
    assert.equal(operation('a'), undefined)
  }

  store.pull('a', { remote: 'origin', branch: 'main' })
  const waiting = net.indicesOf('api/git.pull').at(-1)
  assert.ok(waiting !== undefined)
  store.selectRepository('b')
  assert.equal(operation('b'), undefined)
  assert.equal(operation('a')?.phase, 'running')
  store.selectRepository('a')
  net.at(waiting).respond({ ok: false, code: 'git-scm/timeout', message: 'request timed out' })
  await tick()
  const failed = operation('a')
  assert.equal(failed?.phase, 'failed')
  if (failed?.phase === 'failed') assert.equal(failed.error.code, 'git-scm/timeout')
  assert.equal(store.getSnapshot().busy['a'], undefined)

  store.pull('a', { remote: 'origin', branch: 'main' })
  assert.equal(operation('a')?.phase, 'running', 'a retry replaces the last error with progress')
  const retry = net.indicesOf('api/git.pull').at(-1)
  assert.ok(retry !== undefined && retry !== waiting)
  net.at(retry).respond({ ok: false, code: 'git-scm/git-failed', message: 'pull failed' })
  await tick()
  assert.equal(operation('a')?.phase, 'failed')
  store.stage('a', ['file.txt'])
  assert.equal(operation('a'), undefined, 'local writes clear the old remote failure without showing remote progress')
  const stage = net.indicesOf('api/git.stage').at(-1)
  assert.ok(stage !== undefined)
  net.at(stage).respond({ ok: true, value: { applied: true, repository: repo('a') } })
  await tick()
  store.fetch('a')
  assert.equal(operation('a')?.phase, 'running')
  store.dispose()
  assert.equal(operation('a'), undefined)
})

test('discovery selects the first repository and reads nothing until a view asks', async () => {
  const { store, net } = await discovered()
  assert.equal(store.getSnapshot().browse.view, 'changes', 'the change list is the opening view')
  assert.equal(store.getSnapshot().browse.repoId, 'a', 'a repository is selected so a view has a scope')
  assert.deepEqual(
    net.indicesOf('api/git.log'),
    [],
    'no history is read until the history view is opened',
  )
  assert.deepEqual(net.indicesOf('api/git.refs'), [])
  assert.deepEqual(net.indicesOf('api/git.output'), [])
})

test('opening the history view reads the first page with the default filters', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  const index = net.indicesOf('api/git.log')[0]
  assert.notEqual(index, undefined, 'the history view issued a read')
  const body = net.at(index ?? 0).body
  assert.deepEqual(body, {
    sessionId: 'session-1',
    repoId: 'a',
    limit: 100,
    skip: 0,
    sort: 'date',
    direction: 'desc',
    search: '',
    author: '',
    branch: '',
  })
  net.at(index ?? 0).respond(history([commit('c1'), commit('c2')]))
  await tick()
  assert.equal(store.getSnapshot().browse.historyPhase, 'ready')
  assert.deepEqual(
    store.getSnapshot().browse.commits.map((row) => row.hash),
    ['c1', 'c2'],
  )
})

test('opening the history view also reads the refs, for the branch filter', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  assert.equal(
    net.indicesOf('api/git.refs').length,
    1,
    'the branch filter offers the ref list, so it is read with the history',
  )
})

test('switching back to a view already loaded does not re-read it', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  const index = net.indicesOf('api/git.log')[0] ?? 0
  net.at(index).respond(history([commit('c1')]))
  await tick()
  store.setView('changes')
  store.setView('history')
  await tick()
  assert.equal(net.indicesOf('api/git.log').length, 1, 'a satisfied view is not re-read')
})

test('a changed filter cancels the read in flight and issues a new one', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  const first = net.indicesOf('api/git.log')[0] ?? 0
  store.setFilters({ sort: 'author' })
  await tick()
  const indices = net.indicesOf('api/git.log')
  assert.equal(indices.length, 2, 'the new filter set is a new question')
  assert.equal(net.at(first).signal.aborted, true, 'the superseded read was cancelled')
  const second = indices[1] ?? 0
  assert.equal(net.at(second).body['sort'], 'author')

  // The cancelled read answering late must not overwrite the newer one.
  net.at(second).respond(history([commit('new')]))
  await tick()
  assert.deepEqual(
    store.getSnapshot().browse.commits.map((row) => row.hash),
    ['new'],
  )
})

test('a filter change that only adds whitespace issues no request', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  const before = net.indicesOf('api/git.log').length
  store.setFilters({ search: 'fix' })
  await tick()
  const after = net.indicesOf('api/git.log').length
  store.setFilters({ search: '  fix  ' })
  await tick()
  assert.equal(
    net.indicesOf('api/git.log').length,
    after,
    'a keystroke that does not change the query must not cancel the read in flight',
  )
  assert.ok(after > before)
})

test('a search term reaches the wire trimmed', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  store.setFilters({ search: '  parser  ' })
  await tick()
  const index = net.indicesOf('api/git.log').slice(-1)[0] ?? 0
  assert.equal(net.at(index).body['search'], 'parser')
})

test('clearing filters restores the unfiltered read', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  store.setFilters({ search: 'x', author: 'y', branch: 'main' })
  await tick()
  store.setFilters({ search: '', author: '', branch: '' })
  await tick()
  const index = net.indicesOf('api/git.log').slice(-1)[0] ?? 0
  assert.deepEqual(net.at(index).body['search'], '')
  assert.deepEqual(net.at(index).body['author'], '')
  assert.deepEqual(net.at(index).body['branch'], '')
})

test('load more appends a page and pages forward by the rows already held', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  net.at(net.indicesOf('api/git.log')[0] ?? 0).respond(history([commit('a'), commit('b')], true))
  await tick()
  assert.equal(store.getSnapshot().browse.historyTruncated, true)
  store.loadMoreCommits()
  await tick()
  const index = net.indicesOf('api/git.log').slice(-1)[0] ?? 0
  assert.equal(net.at(index).body['skip'], 2, 'the next page starts after the rows already held')
  net.at(index).respond(history([commit('c')], false))
  await tick()
  assert.deepEqual(
    store.getSnapshot().browse.commits.map((row) => row.hash),
    ['a', 'b', 'c'],
    'the page extends the list rather than replacing it',
  )
  assert.equal(store.getSnapshot().browse.historyTruncated, false)
})

test('load more follows Host offsets even for empty or duplicate pages', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  const latest = () => net.at(net.indicesOf('api/git.log').at(-1) ?? 0)
  latest().respond(history([], true, 5))
  await tick()
  for (const [offset, next] of [[5, 7], [7, 9], [9, null]] as const) {
    store.loadMoreCommits()
    await tick()
    assert.equal(latest().body['skip'], offset)
    latest().respond(history([commit('duplicate')], true, next))
    await tick()
  }
  const count = net.indicesOf('api/git.log').length
  store.loadMoreCommits()
  await tick()
  assert.equal(net.indicesOf('api/git.log').length, count)
  assert.deepEqual(store.getSnapshot().browse.commits.map((row) => row.hash), ['duplicate'])
  assert.equal(store.getSnapshot().browse.historyTruncated, true)
  assert.equal(store.getSnapshot().browse.historyNextSkip, null)
})

test('load more advances by a full batch on an empty legacy page', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  net.at(net.indicesOf('api/git.log').at(-1) ?? 0).respond(history([], true))
  await tick()
  store.loadMoreCommits()
  await tick()
  assert.equal(net.at(net.indicesOf('api/git.log').at(-1) ?? 0).body['skip'], 100)
})

test('load more is refused while a history read is in flight', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  net.at(net.indicesOf('api/git.log')[0] ?? 0).respond(history([commit('a')], true))
  await tick()
  store.loadMoreCommits()
  await tick()
  const after = net.indicesOf('api/git.log').length
  store.loadMoreCommits()
  store.loadMoreCommits()
  await tick()
  assert.equal(net.indicesOf('api/git.log').length, after, 'a page already in flight is not restacked')
})

test('load more is refused when the Host said the list is complete', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  net.at(net.indicesOf('api/git.log')[0] ?? 0).respond(history([commit('a')], false))
  await tick()
  store.loadMoreCommits()
  await tick()
  assert.equal(net.indicesOf('api/git.log').length, 1, 'a complete list has nothing more to load')
})

test('load more is refused at the contract ceiling on one read', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  const full = Array.from({ length: 2000 }, (_unused, index) => commit(`c${String(index)}`))
  net.at(net.indicesOf('api/git.log')[0] ?? 0).respond(history(full, true))
  await tick()
  assert.equal(store.getSnapshot().browse.commits.length, 2000)
  store.loadMoreCommits()
  await tick()
  assert.equal(
    net.indicesOf('api/git.log').length,
    1,
    'a page starting at the ceiling could never return a row',
  )
})

test('a repeated commit across two pages is dropped rather than drawn twice', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  net.at(net.indicesOf('api/git.log')[0] ?? 0).respond(history([commit('a'), commit('b')], true))
  await tick()
  store.loadMoreCommits()
  await tick()
  const index = net.indicesOf('api/git.log').slice(-1)[0] ?? 0
  net.at(index).respond(history([commit('b'), commit('c')], false))
  await tick()
  assert.deepEqual(
    store.getSnapshot().browse.commits.map((row) => row.hash),
    ['a', 'b', 'c'],
    'the repeat is dropped, so no two rows share a key',
  )
})

test('a failed history read reports itself and keeps the rows already held', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  net.at(net.indicesOf('api/git.log')[0] ?? 0).respond(history([commit('a')], true))
  await tick()
  store.loadMoreCommits()
  await tick()
  net.at(net.indicesOf('api/git.log').slice(-1)[0] ?? 0).fail(500)
  await tick()
  const browse = store.getSnapshot().browse
  assert.equal(browse.historyPhase, 'failed')
  assert.notEqual(browse.historyError, null)
  assert.deepEqual(
    browse.commits.map((row) => row.hash),
    ['a'],
    'a failed page leaves what was already read alone',
  )
})

test('moving the selection retires the reads in flight for the old repository', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  store.setView('history')
  await tick()
  const staleIndex = net.indicesOf('api/git.log')[0] ?? 0
  store.selectRepository('b')
  await tick()
  assert.equal(net.at(staleIndex).signal.aborted, true, 'the read for the old repository was cancelled')
  const freshIndex = net.indicesOf('api/git.log').slice(-1)[0] ?? 0
  assert.equal(net.at(freshIndex).body['repoId'], 'b')
  // The cancelled read answering late must not be applied under the new selection.
  net.at(staleIndex).respond(history([commit('stale')]))
  await tick()
  assert.deepEqual(store.getSnapshot().browse.commits, [], 'the stale response was refused')
})

test('opening the refs view reads them and reports readiness', async () => {
  const { store, net } = await discovered()
  store.setView('refs')
  await tick()
  const index = net.indicesOf('api/git.refs')[0] ?? 0
  assert.deepEqual(net.at(index).body, { sessionId: 'session-1', repoId: 'a' })
  net.at(index).respond(
    refs({ branches: [{ name: 'main', kind: 'branch', hash: 'a'.repeat(40), isHead: true }] }),
  )
  await tick()
  const browse = store.getSnapshot().browse
  assert.equal(browse.refsPhase, 'ready')
  assert.equal(browse.refs?.branches.length, 1)
})

test('ref group expansion is independent per group', async () => {
  const { store } = await discovered()
  assert.equal(store.getSnapshot().browse.collapsedRefGroups['branches'], undefined, 'groups open expanded')
  store.toggleRefGroup('branches')
  assert.equal(store.getSnapshot().browse.collapsedRefGroups['branches'], true)
  assert.equal(store.getSnapshot().browse.collapsedRefGroups['tags'], undefined, 'the other groups are untouched')
  store.toggleRefGroup('branches')
  assert.equal(store.getSnapshot().browse.collapsedRefGroups['branches'], undefined)
})

test('opening the output view reads it and refresh re-reads it', async () => {
  const { store, net } = await discovered()
  store.setView('output')
  await tick()
  assert.equal(net.indicesOf('api/git.output').length, 1)
  net
    .at(net.indicesOf('api/git.output')[0] ?? 0)
    .respond(
      output([
        { at: 2, args: ['status'], exitCode: 0, stdout: 'ok', stderr: '', durationMs: 3, timedOut: false },
      ]),
    )
  await tick()
  assert.equal(store.getSnapshot().browse.output.length, 1)
  store.refreshOutput()
  await tick()
  assert.equal(net.indicesOf('api/git.output').length, 2, 'the output view has its own refresh')
})

test('a refreshed output list drops the expanded entry', async () => {
  const { store, net } = await discovered()
  store.setView('output')
  await tick()
  net
    .at(net.indicesOf('api/git.output')[0] ?? 0)
    .respond(
      output([
        { at: 2, args: ['status'], exitCode: 0, stdout: 'ok', stderr: '', durationMs: 3, timedOut: false },
      ]),
    )
  await tick()
  // The key is derived through the real function rather than spelled out, so
  // a change to the key scheme cannot silently desync this test from it.
  const key = outputEntryKey({
    at: 2,
    args: ['status'],
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    durationMs: 3,
    timedOut: false,
  })
  store.toggleOutputEntry(key)
  assert.equal(store.getSnapshot().browse.openOutputEntry, key)
  store.refreshOutput()
  await tick()
  assert.equal(
    store.getSnapshot().browse.openOutputEntry,
    null,
    'the ring is rewritten on every command, so an old key would name a different entry',
  )
})

test('toggleOutputEntry opens one entry at a time and closes on a second press', async () => {
  const { store } = await discovered()
  store.toggleOutputEntry('one')
  assert.equal(store.getSnapshot().browse.openOutputEntry, 'one')
  store.toggleOutputEntry('two')
  assert.equal(store.getSnapshot().browse.openOutputEntry, 'two')
  store.toggleOutputEntry('two')
  assert.equal(store.getSnapshot().browse.openOutputEntry, null)
})

test('toggleCommit expands a commit and keeps the others expanded', async () => {
  const { store } = await discovered()
  store.toggleCommit('a')
  assert.deepEqual(store.getSnapshot().browse.expandedCommits, { a: true })
  assert.equal(store.getSnapshot().browse.selectedCommit, 'a')
  store.toggleCommit('b')
  assert.deepEqual(
    store.getSnapshot().browse.expandedCommits,
    { a: true, b: true },
    'opening a second commit must not close the first',
  )
  assert.equal(store.getSnapshot().browse.selectedCommit, 'b')
  store.toggleCommit('a')
  assert.deepEqual(store.getSnapshot().browse.expandedCommits, { b: true })
})

test('refreshBrowse re-reads only the view on screen', async () => {
  const { store, net } = await discovered()
  store.setView('refs')
  await tick()
  const refsBefore = net.indicesOf('api/git.refs').length
  store.refreshBrowse()
  await tick()
  assert.equal(net.indicesOf('api/git.refs').length, refsBefore + 1, 'the refs view re-read')
  assert.deepEqual(net.indicesOf('api/git.log'), [], 'a view that is not on screen is not read')
  assert.deepEqual(net.indicesOf('api/git.output'), [])
})

test('resumeBrowse re-issues a read an unmount cancelled', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  assert.equal(store.getSnapshot().browse.historyPhase, 'loading')
  store.abort()
  assert.equal(
    store.getSnapshot().browse.historyPhase,
    'idle',
    'a cancelled read is neither in flight nor finished',
  )
  store.resumeBrowse()
  await tick()
  assert.equal(net.indicesOf('api/git.log').length, 2, 'the read was issued again')
  assert.equal(store.getSnapshot().browse.historyPhase, 'loading')
})

test('abort cancels the refs and output reads too, and leaves the change list alone', async () => {
  const { store, net } = await discovered()
  store.setView('refs')
  await tick()
  const refsIndex = net.indicesOf('api/git.refs')[0] ?? 0
  store.setView('output')
  await tick()
  const outputIndex = net.indicesOf('api/git.output')[0] ?? 0
  store.abort()
  assert.equal(net.at(refsIndex).signal.aborted, true)
  assert.equal(net.at(outputIndex).signal.aborted, true)
  assert.equal(store.getSnapshot().loaded, true, 'cancelling a read does not discard the repository list')
  assert.deepEqual(store.getSnapshot().browse.refs, null)
})

test('malformed browse payloads fail closed instead of reaching renderers', async () => {
  const { store, net } = await discovered()

  store.setView('history')
  await tick()
  const logIndex = net.indicesOf('api/git.log')[0]
  const refsIndex = net.indicesOf('api/git.refs')[0]
  assert.notEqual(logIndex, undefined)
  assert.notEqual(refsIndex, undefined)
  net.at(logIndex ?? 0).respond({ ok: true, value: {} })
  net.at(refsIndex ?? 0).respond({ ok: true, value: { branches: [], tags: [] } })
  await tick()
  assert.equal(store.getSnapshot().browse.historyPhase, 'failed')
  assert.equal(store.getSnapshot().browse.refsPhase, 'failed')
  assert.deepEqual(store.getSnapshot().browse.commits, [])
  assert.equal(store.getSnapshot().browse.refs, null)

  store.setView('output')
  await tick()
  const outputIndex = net.indicesOf('api/git.output')[0]
  assert.notEqual(outputIndex, undefined)
  net.at(outputIndex ?? 0).respond({ ok: true, value: { entries: null } })
  await tick()
  assert.equal(store.getSnapshot().browse.outputPhase, 'failed')
  assert.deepEqual(store.getSnapshot().browse.output, [])
})

test('the view order is the display order the switch uses', () => {
  assert.deepEqual([...GIT_SCM_VIEW_ORDER], ['changes', 'history', 'refs'])
})

test('a discovery pass that drops the selected repository moves the selection', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  assert.equal(store.getSnapshot().browse.repoId, 'a')
  store.refresh()
  await tick()
  net.at(net.indicesOf('api/git.discover').slice(-1)[0] ?? 0).respond({
    ok: true,
    value: { repositories: [repo('b')], scanTruncated: false, workspaceRoot: '/w' },
  })
  await tick()
  assert.equal(
    store.getSnapshot().browse.repoId,
    'b',
    'the selection follows the list when the repository it named is gone',
  )
})

test('a discovery pass that keeps the selected repository leaves the selection alone', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  store.selectRepository('b')
  store.refresh()
  await tick()
  net.at(net.indicesOf('api/git.discover').slice(-1)[0] ?? 0).respond({
    ok: true,
    value: { repositories: [repo('a'), repo('b')], scanTruncated: false, workspaceRoot: '/w' },
  })
  await tick()
  assert.equal(store.getSnapshot().browse.repoId, 'b')
})

test('a discovery pass that removes every repository clears the selection', async () => {
  const { store, net } = await discovered()
  store.refresh()
  await tick()
  net.at(net.indicesOf('api/git.discover').slice(-1)[0] ?? 0).respond({
    ok: true,
    value: { repositories: [], scanTruncated: false, workspaceRoot: '/w' },
  })
  await tick()
  assert.equal(store.getSnapshot().browse.repoId, null)
  // And a browse read is not issued against a repository that is not there.
  store.setView('history')
  await tick()
  assert.deepEqual(net.indicesOf('api/git.log'), [])
})

test('every browse route is a POST and names no filesystem path', async () => {
  const { store, net } = await discovered()
  for (const view of ['history', 'refs', 'output'] as const) {
    store.setView(view)
    await tick()
  }
  const browseIndices = [
    ...net.indicesOf('api/git.log'),
    ...net.indicesOf('api/git.refs'),
    ...net.indicesOf('api/git.output'),
  ]
  assert.equal(browseIndices.length, 3)
  for (const index of browseIndices) {
    const body = net.at(index).body
    assert.equal('cwd' in body, false)
    assert.equal('root' in body, false)
    assert.equal('path' in body, false)
    for (const value of Object.values(body)) {
      assert.ok(
        typeof value !== 'string' || !value.includes(':') && !value.startsWith('/'),
        'no request field may carry a filesystem path',
      )
    }
  }
})

test('setView is a no-op when the view is already showing', async () => {
  const { store, net } = await discovered()
  store.setView('history')
  await tick()
  const count = net.count()
  store.setView('history')
  await tick()
  assert.equal(net.count(), count, 're-selecting the same view issues nothing')
})

// ── one commit's changed files ───────────────────────────────────────────────
// The listing is read per commit hash and cached, because a commit is immutable:
// every rule below follows from that, and each one is a behavior a user would
// notice if it were wrong.

/** A commit-files envelope body. */
function commitFiles(files: readonly GitCommitFileEntry[]): unknown {
  return { ok: true, value: { files } }
}

/** One changed file, with only the fields under test spelled out. */
function changedFile(path: string, overrides: Partial<GitCommitFileEntry> = {}): GitCommitFileEntry {
  return { path, status: 'modified', ...overrides }
}

test('expanding a commit reads its changed files once, naming the commit', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  const indices = net.indicesOf('api/git.commit-files')
  assert.equal(indices.length, 1, 'expanding is what issues the read')
  assert.deepEqual(net.at(indices[0] ?? 0).body, {
    sessionId: 'session-1',
    repoId: 'a',
    commit: 'c1',
  })
  assert.equal(
    store.getSnapshot().browse.commitFiles['c1']?.phase,
    'loading',
    'the listing reports itself as loading until it lands',
  )
  net.at(indices[0] ?? 0).respond(commitFiles([changedFile('src/a.ts')]))
  await tick()
  const held = store.getSnapshot().browse.commitFiles['c1']
  assert.equal(held?.phase, 'ready')
  assert.deepEqual(held?.files.map((entry) => entry.path), ['src/a.ts'])
  assert.equal(held?.error, null)
})

test('collapsing a commit issues no request', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond(commitFiles([changedFile('a.ts')]))
  await tick()
  const before = net.indicesOf('api/git.commit-files').length
  store.toggleCommit('c1')
  await tick()
  assert.equal(store.getSnapshot().browse.expandedCommits['c1'], undefined, 'the commit collapsed')
  assert.equal(
    net.indicesOf('api/git.commit-files').length,
    before,
    'collapsing is not a reason to read anything',
  )
})

test('re-expanding a commit serves the cached listing without a second request', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond(commitFiles([changedFile('a.ts')]))
  await tick()
  store.toggleCommit('c1')
  store.toggleCommit('c1')
  await tick()
  assert.equal(
    net.indicesOf('api/git.commit-files').length,
    1,
    'a commit cannot change, so its listing is read once',
  )
  assert.equal(store.getSnapshot().browse.commitFiles['c1']?.phase, 'ready', 'the cache survived')
})

test('expanding a second commit does not disturb the first listing', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  store.toggleCommit('c2')
  await tick()
  const indices = net.indicesOf('api/git.commit-files')
  assert.equal(indices.length, 2, 'two open commits are two independent reads')
  net.at(indices[0] ?? 0).respond(commitFiles([changedFile('one.ts')]))
  await tick()
  assert.equal(
    store.getSnapshot().browse.commitFiles['c1']?.phase,
    'ready',
    'the first listing landed even though a second read is in flight',
  )
  assert.equal(store.getSnapshot().browse.commitFiles['c2']?.phase, 'loading')
  net.at(indices[1] ?? 0).respond(commitFiles([changedFile('two.ts')]))
  await tick()
  assert.deepEqual(
    store.getSnapshot().browse.commitFiles['c2']?.files.map((entry) => entry.path),
    ['two.ts'],
  )
})

test('a repeated expand while the read is in flight issues nothing further', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  store.toggleCommit('c1')
  store.toggleCommit('c1')
  await tick()
  assert.equal(
    net.indicesOf('api/git.commit-files').length,
    1,
    'a listing already on its way is not asked for again',
  )
})

test('a failed listing is recorded and both the retry and a re-expand re-issue it', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).fail(500)
  await tick()
  const failed = store.getSnapshot().browse.commitFiles['c1']
  assert.equal(failed?.phase, 'failed')
  assert.notEqual(failed?.error, null, 'the failure is carried for the notice to localize')
  assert.deepEqual(failed?.files, [], 'a failure carries no files')

  // Re-expanding retries: `failed` is one of the two phases the expand path
  // re-reads, because a user who collapsed and reopened a commit is asking for it
  // again and there is nothing to serve them.
  store.toggleCommit('c1')
  store.toggleCommit('c1')
  await tick()
  assert.equal(net.indicesOf('api/git.commit-files').length, 2, 're-expanding re-reads a failed listing')
  net.at(net.indicesOf('api/git.commit-files')[1] ?? 0).fail(500)
  await tick()

  store.retryCommitFiles('c1')
  await tick()
  const indices = net.indicesOf('api/git.commit-files')
  assert.equal(indices.length, 3, 'the retry re-issues the read')
  assert.deepEqual(net.at(indices[2] ?? 0).body, { sessionId: 'session-1', repoId: 'a', commit: 'c1' })
  net.at(indices[2] ?? 0).respond(commitFiles([changedFile('fixed.ts')]))
  await tick()
  assert.equal(store.getSnapshot().browse.commitFiles['c1']?.phase, 'ready')
  assert.deepEqual(
    store.getSnapshot().browse.commitFiles['c1']?.files.map((entry) => entry.path),
    ['fixed.ts'],
  )
})

test('a retry drops the failed entry before re-reading, so the notice gives way to the spinner', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).fail(500)
  await tick()
  assert.equal(store.getSnapshot().browse.commitFiles['c1']?.phase, 'failed')
  store.retryCommitFiles('c1')
  await tick()
  const held = store.getSnapshot().browse.commitFiles['c1']
  assert.equal(held?.phase, 'loading', 'the read is in flight')
  assert.equal(held?.error, null, 'the old failure is gone rather than shown beside a new read')
})

test('a retry with no repository selected issues no request', async () => {
  const { store, net } = await discovered()
  store.refresh()
  await tick()
  net.at(net.indicesOf('api/git.discover').slice(-1)[0] ?? 0).respond({
    ok: true,
    value: { repositories: [], scanTruncated: false, workspaceRoot: '/w' },
  })
  await tick()
  store.retryCommitFiles('c1')
  await tick()
  assert.deepEqual(net.indicesOf('api/git.commit-files'), [])
})

test('a malformed commit-files payload fails closed', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond({ ok: true, value: { files: null } })
  await tick()
  const held = store.getSnapshot().browse.commitFiles['c1']
  assert.equal(held?.phase, 'failed', 'a body that is not a listing must not reach the renderer')
  assert.deepEqual(held?.files, [])
})

test('setFileListing changes the presentation and is a no-op when it is already set', async () => {
  const { store } = await discovered()
  assert.equal(store.getSnapshot().browse.fileListing, 'tree', 'the tree is the default presentation')
  store.setFileListing('list')
  assert.equal(store.getSnapshot().browse.fileListing, 'list')
  const before = store.getSnapshot()
  store.setFileListing('list')
  assert.equal(store.getSnapshot(), before, 're-choosing the same presentation publishes nothing')
  store.setFileListing('tree')
  assert.equal(store.getSnapshot().browse.fileListing, 'tree')
})

test('selecting another repository clears the commit-file cache and the presentation', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond(commitFiles([changedFile('a.ts')]))
  await tick()
  store.setFileListing('list')
  assert.notDeepEqual(store.getSnapshot().browse.commitFiles, {})

  store.selectRepository('b')
  await tick()
  const browse = store.getSnapshot().browse
  assert.deepEqual(
    browse.commitFiles,
    {},
    'a commit hash is only meaningful inside the repository that produced it',
  )
  assert.equal(browse.fileListing, 'tree', 'the presentation returns to its default with the selection')
})

test('a listing that lands after the selection moved is refused', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  store.toggleCommit('c1')
  await tick()
  const index = net.indicesOf('api/git.commit-files')[0] ?? 0
  store.selectRepository('b')
  await tick()
  assert.equal(net.at(index).signal.aborted, true, 'the read for the old repository was cancelled')
  net.at(index).respond(commitFiles([changedFile('stale.ts')]))
  await tick()
  assert.deepEqual(store.getSnapshot().browse.commitFiles, {}, 'the stale listing was refused')
})

test('expanding a commit with no repository selected issues no request', async () => {
  const { store, net } = await discovered()
  store.refresh()
  await tick()
  net.at(net.indicesOf('api/git.discover').slice(-1)[0] ?? 0).respond({
    ok: true,
    value: { repositories: [], scanTruncated: false, workspaceRoot: '/w' },
  })
  await tick()
  assert.equal(store.getSnapshot().browse.repoId, null)
  store.toggleCommit('c1')
  await tick()
  assert.deepEqual(net.indicesOf('api/git.commit-files'), [], 'there is no repository to read from')
})

test('unmounting returns an in-flight commit-file listing to idle', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  assert.equal(store.getSnapshot().browse.commitFiles['c1']?.phase, 'loading')
  const index = net.indicesOf('api/git.commit-files')[0] ?? 0
  store.abort()
  assert.equal(net.at(index).signal.aborted, true, 'the read was cancelled')
  assert.equal(
    store.getSnapshot().browse.commitFiles['c1']?.phase,
    'idle',
    'a cancelled read is neither in flight nor finished, so it can be issued again',
  )
  // And it *is* issued again: `idle` is exactly what the expand path re-reads.
  store.toggleCommit('c1')
  store.toggleCommit('c1')
  await tick()
  assert.equal(net.indicesOf('api/git.commit-files').length, 2, 'the remount reads it again')
})

test('unmounting keeps a listing that had already landed', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond(commitFiles([changedFile('kept.ts')]))
  await tick()
  store.abort()
  assert.equal(
    store.getSnapshot().browse.commitFiles['c1']?.phase,
    'ready',
    'a commit is immutable, so a landed listing needs no re-read',
  )
})

test('the title bar is not made busy by a commit-file read', async () => {
  const { store } = await discovered()
  store.toggleCommit('c1')
  await tick()
  // The read is small and the commit cannot change, so the panel's global busy
  // state deliberately ignores it: spinning the refresh icon for it would say the
  // whole panel is working when only one disclosure is.
  const state = store.getSnapshot()
  const busy =
    state.discovering ||
    state.browse.historyPhase === 'loading' ||
    state.browse.refsPhase === 'loading' ||
    state.browse.outputPhase === 'loading' ||
    state.browse.stashPhase === 'loading'
  assert.equal(busy, false, 'a commit-file read leaves the title bar idle')
})

// ── the changed-file disclosures ─────────────────────────────────────────────
// Both of these are pure UI state: the section's flag and the collapsed directory
// paths describe how the reader is looking at a listing, not what the listing is.
// Every rule below is therefore about what must *not* happen — no request, no
// reset, no effect on the cache — as much as about the value that changes.

test('toggleCommitFiles flips one global flag and issues no request', async () => {
  const { store, net } = await discovered()
  assert.equal(store.getSnapshot().browse.filesCollapsed, false, 'the section starts expanded')
  const before = net.count()
  store.toggleCommitFiles()
  assert.equal(store.getSnapshot().browse.filesCollapsed, true)
  assert.equal(net.count(), before, 'collapsing the section is not a reason to read anything')
  store.toggleCommitFiles()
  assert.equal(store.getSnapshot().browse.filesCollapsed, false, 'and it flips back')
  assert.equal(net.count(), before, 'nor is expanding it')
})

test('toggleCommitDir writes a key when collapsing and deletes it when expanding', async () => {
  const { store, net } = await discovered()
  assert.deepEqual(store.getSnapshot().browse.collapsedCommitDirs, {}, 'every folder starts expanded')
  const before = net.count()
  store.toggleCommitDir('src/client')
  assert.deepEqual(
    store.getSnapshot().browse.collapsedCommitDirs,
    { 'src/client': true },
    'a collapsed folder is *present*',
  )
  store.toggleCommitDir('src/client')
  assert.deepEqual(
    store.getSnapshot().browse.collapsedCommitDirs,
    {},
    'expanding deletes the key rather than writing false, so the map only holds collapsed folders',
  )
  assert.equal(
    Object.keys(store.getSnapshot().browse.collapsedCommitDirs).length,
    0,
    'no key survives an expand',
  )
  assert.equal(net.count(), before, 'neither direction reads anything')
})

test('collapsed directories are independent of one another', async () => {
  const { store } = await discovered()
  store.toggleCommitDir('src')
  store.toggleCommitDir('test')
  assert.deepEqual(store.getSnapshot().browse.collapsedCommitDirs, { src: true, test: true })
  store.toggleCommitDir('src')
  assert.deepEqual(store.getSnapshot().browse.collapsedCommitDirs, { test: true }, 'only src reopened')
})

test('the disclosure state is shared by every commit and survives collapsing one', async () => {
  const { store } = await discovered()
  store.toggleCommitFiles()
  store.toggleCommitDir('src/client')
  store.toggleCommit('c1')
  await tick()
  // Nothing in the expand path touches either field: the state is keyed by path
  // and by the panel, not by the row that happened to be open when it was set.
  const browse = store.getSnapshot().browse
  assert.equal(browse.filesCollapsed, true, 'expanding a commit leaves the section collapsed')
  assert.deepEqual(browse.collapsedCommitDirs, { 'src/client': true }, 'and leaves the folders collapsed')
})

test('the disclosure state survives a repository switch', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  store.toggleCommitFiles()
  store.toggleCommitDir('src/client')
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond(commitFiles([changedFile('src/client/a.ts')]))
  await tick()

  store.selectRepository('b')
  await tick()
  const browse = store.getSnapshot().browse
  // Unlike `fileListing`, which the same switch resets, these two are deliberately
  // kept: a folder the user closed is a folder they want closed in the next
  // repository too, and reopening a section the user closed would be the panel
  // undoing a choice it never asked about.
  assert.equal(browse.filesCollapsed, true, 'the section stays collapsed across the selection')
  assert.deepEqual(
    browse.collapsedCommitDirs,
    { 'src/client': true },
    'and the collapsed folder path means the same thing in the next repository',
  )
})

test('collapsing the section leaves the commit-file cache untouched', async () => {
  const { store, net } = await discovered()
  store.toggleCommit('c1')
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond(commitFiles([changedFile('src/a.ts')]))
  await tick()
  const reads = net.indicesOf('api/git.commit-files').length

  store.toggleCommitFiles()
  store.toggleCommitFiles()
  const held = store.getSnapshot().browse.commitFiles['c1']
  assert.equal(held?.phase, 'ready', 'a hidden section does not invalidate what it was hiding')
  assert.deepEqual(held?.files.map((entry) => entry.path), ['src/a.ts'])
  assert.equal(
    net.indicesOf('api/git.commit-files').length,
    reads,
    'nor does reopening it re-read the listing',
  )
})

// ── the commit diff ──────────────────────────────────────────────────────────

test('openCommitDiff reads one path as of one commit into the same panel', async () => {
  const { store, net } = await discovered()
  store.openCommitDiff('a', 'c1', 'src/a.ts')
  await tick()
  const index = net.indicesOf('api/git.commit-diff')[0]
  assert.notEqual(index, undefined, 'the commit-diff route is what it calls')
  assert.deepEqual(net.at(index ?? 0).body, {
    sessionId: 'session-1',
    repoId: 'a',
    commit: 'c1',
    path: 'src/a.ts',
  })
  const loading = store.getSnapshot().diff
  assert.equal(loading?.commit, 'c1', 'the panel names the commit it is showing')
  assert.equal(loading?.area, null, 'a commit diff has no index side')
  assert.equal(loading?.path, 'src/a.ts')
  assert.equal(loading?.phase, 'loading')

  net.at(index ?? 0).respond({
    ok: true,
    value: { commit: 'c1', path: 'src/a.ts', text: 'DIFF', truncated: false, binary: false },
  })
  await tick()
  const ready = store.getSnapshot().diff
  assert.equal(ready?.phase, 'ready')
  assert.equal(ready?.value?.text, 'DIFF')
  assert.equal(ready?.commit, 'c1')
  assert.equal(ready?.area, null)
})

test('a working-tree diff keeps its own body shape and null commit', async () => {
  const { store, net } = await discovered()
  store.openDiff('a', 'x.txt', 'worktree')
  await tick()
  const index = net.indicesOf('api/git.diff')[0] ?? 0
  assert.deepEqual(
    net.at(index).body,
    { sessionId: 'session-1', repoId: 'a', path: 'x.txt', area: 'worktree' },
    'the working-tree request body is unchanged by the commit source',
  )
  const held = store.getSnapshot().diff
  assert.equal(held?.area, 'worktree')
  assert.equal(held?.commit, null, 'a working-tree diff belongs to no commit')
})

test('opening a commit diff cancels a working-tree diff in flight, and vice versa', async () => {
  const { store, net } = await discovered()
  store.openDiff('a', 'x.txt', 'worktree')
  await tick()
  const worktreeIndex = net.indicesOf('api/git.diff')[0] ?? 0
  store.openCommitDiff('a', 'c1', 'x.txt')
  await tick()
  assert.equal(
    net.at(worktreeIndex).signal.aborted,
    true,
    'one panel shows one diff, so the superseded read is cancelled',
  )
  const commitIndex = net.indicesOf('api/git.commit-diff')[0] ?? 0
  store.openDiff('a', 'y.txt', 'staged')
  await tick()
  assert.equal(net.at(commitIndex).signal.aborted, true, 'the reverse direction cancels too')

  // A late response from the cancelled read must not replace the newer selection.
  net.at(commitIndex).respond({
    ok: true,
    value: { commit: 'c1', path: 'x.txt', text: 'STALE', truncated: false, binary: false },
  })
  await tick()
  const held = store.getSnapshot().diff
  assert.equal(held?.path, 'y.txt', 'the stale commit diff did not replace the newer selection')
  assert.equal(held?.commit, null)
  assert.equal(held?.area, 'staged')
})

test('closeDiff closes a commit diff too', async () => {
  const { store, net } = await discovered()
  store.openCommitDiff('a', 'c1', 'x.txt')
  await tick()
  const index = net.indicesOf('api/git.commit-diff')[0] ?? 0
  store.closeDiff()
  assert.equal(store.getSnapshot().diff, null)
  assert.equal(net.at(index).signal.aborted, true, 'closing cancels the read')
})

test('a failed commit diff is reported in the panel', async () => {
  const { store, net } = await discovered()
  store.openCommitDiff('a', 'c1', 'x.txt')
  await tick()
  net.at(net.indicesOf('api/git.commit-diff')[0] ?? 0).respond({
    ok: false,
    code: 'git-scm/commit-not-found',
    message: 'no such commit',
  })
  await tick()
  const held = store.getSnapshot().diff
  assert.equal(held?.phase, 'failed')
  assert.equal(held?.error?.code, 'git-scm/commit-not-found')
  assert.equal(held?.commit, 'c1', 'the failed panel still names what it was asked for')
})

// ── the commit diff's changed-file snapshot ──────────────────────────────────
// The panel's file selector reads `diff.commitFiles`, not the browse cache. These
// tests pin why: the cache is scoped to a repository and is dropped when the
// selection moves, while the diff panel stays open across that switch.

/** Read a commit's file list into the cache, and return the request index. */
async function cacheCommitFiles(
  store: GitScmStore,
  net: Recorder,
  hash: string,
  files: readonly GitCommitFileEntry[],
): Promise<void> {
  store.toggleCommit(hash)
  await tick()
  net.at(net.indicesOf('api/git.commit-files')[0] ?? 0).respond(commitFiles(files))
  await tick()
}

test('a commit diff snapshots the commit file list it was opened from', async () => {
  const { store, net } = await discovered()
  await cacheCommitFiles(store, net, 'c1', [changedFile('src/a.ts'), changedFile('src/b.ts')])

  store.openCommitDiff('a', 'c1', 'src/a.ts')
  await tick()
  // Both the loading state and the settled one carry the snapshot: the selector
  // is drawn from the first render, before the diff body has arrived.
  assert.deepEqual(
    store.getSnapshot().diff?.commitFiles.map((entry) => entry.path),
    ['src/a.ts', 'src/b.ts'],
    'the panel can offer its siblings while the diff is still loading',
  )
  net.at(net.indicesOf('api/git.commit-diff')[0] ?? 0).respond({
    ok: true,
    value: { commit: 'c1', path: 'src/a.ts', text: 'DIFF', truncated: false, binary: false },
  })
  await tick()
  const ready = store.getSnapshot().diff
  assert.equal(ready?.phase, 'ready')
  assert.deepEqual(
    ready?.commitFiles.map((entry) => entry.path),
    ['src/a.ts', 'src/b.ts'],
    'and the settled state still carries it',
  )
})

test('a commit diff with no cached listing carries an empty snapshot', async () => {
  const { store } = await discovered()
  // Nothing has expanded this commit, so the browse cache has no entry for it.
  store.openCommitDiff('a', 'c1', 'src/a.ts')
  await tick()
  assert.deepEqual(store.getSnapshot().diff?.commitFiles, [], 'there is no list to snapshot yet')
})

// ── the diff panel's show-file reads ─────────────────────────────────────────
// The gap reader's cache. Every rule below follows from the read being a pure
// function of `(rev, path)`: a revision's content cannot change, so a second read
// of the same key can only be a duplicate request. The keying is what makes that
// true across two revisions of one path and two paths of one revision at once.

/** A show-file envelope body. */
function showFileValue(text: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    ok: true,
    value: { rev: 'c1', path: 'src/a.ts', text, truncated: false, binary: false, missing: false, ...overrides },
  }
}

test('showFile reads one path at one revision and caches it', async () => {
  const { store, net } = await discovered()
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  const indices = net.indicesOf('api/git.show-file')
  assert.equal(indices.length, 1, 'the show-file route is what it calls')
  assert.deepEqual(
    net.at(indices[0] ?? 0).body,
    { sessionId: 'session-1', repoId: 'a', rev: 'c1', path: 'src/a.ts' },
    'the body names the Session, the repository, the revision and the path',
  )
  assert.equal(
    store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.phase,
    'loading',
    'the entry reports itself as loading until the answer lands',
  )

  net.at(indices[0] ?? 0).respond(showFileValue('alpha\nbeta\n'))
  await tick()
  const held = store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]
  assert.equal(held?.phase, 'ready')
  assert.equal(held?.value?.text, 'alpha\nbeta\n')
  assert.equal(held?.error, null)
})

test('showFile is single-flight for a key that is loading or already ready', async () => {
  const { store, net } = await discovered()
  store.showFile('a', 'c1', 'src/a.ts')
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  assert.equal(
    net.indicesOf('api/git.show-file').length,
    1,
    'a read already on its way is not asked for again',
  )
  assert.equal(store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.phase, 'loading')
  net.at(net.indicesOf('api/git.show-file')[0] ?? 0).respond(showFileValue('alpha\n'))
  await tick()
  assert.equal(store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.phase, 'ready')

  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  assert.equal(
    net.indicesOf('api/git.show-file').length,
    1,
    'a revision cannot change, so a landed answer needs no re-read',
  )
  assert.equal(store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.value?.text, 'alpha\n')
})

test('two revisions of one path are two independent reads', async () => {
  // The gap reader asks for the same stretch from both versions being compared, so
  // the key must separate them: one cache entry keyed by path alone would serve the
  // first revision's text for the second.
  const { store, net } = await discovered()
  store.showFile('a', 'c1', 'src/a.ts')
  store.showFile('a', 'c2', 'src/a.ts')
  await tick()
  const indices = net.indicesOf('api/git.show-file')
  assert.equal(indices.length, 2, 'neither read supersedes the other')
  net.at(indices[0] ?? 0).respond(showFileValue('as of c1\n', { rev: 'c1' }))
  net.at(indices[1] ?? 0).respond(showFileValue('as of c2\n', { rev: 'c2' }))
  await tick()
  const files = store.getSnapshot().showFiles
  assert.equal(files[showFileKey('c1', 'src/a.ts')]?.value?.text, 'as of c1\n')
  assert.equal(files[showFileKey('c2', 'src/a.ts')]?.value?.text, 'as of c2\n')
})

test('the cache key separates a revision from the path that follows it', async () => {
  // NUL-separated, so no `rev`/`path` pair can be spelled two ways: without a
  // separator `('c1x', 'y')` and `('c1', 'xy')` would join to the same string and
  // one file's content would be served for another's.
  const { store, net } = await discovered()
  store.showFile('a', 'c1x', 'src/y.ts')
  store.showFile('a', 'c1', 'src/xy.ts')
  await tick()
  const indices = net.indicesOf('api/git.show-file')
  assert.equal(indices.length, 2, 'the two keys are distinct')
  net.at(indices[0] ?? 0).respond(showFileValue('first\n'))
  net.at(indices[1] ?? 0).respond(showFileValue('second\n'))
  await tick()
  const files = store.getSnapshot().showFiles
  assert.equal(files[showFileKey('c1x', 'src/y.ts')]?.value?.text, 'first\n')
  assert.equal(files[showFileKey('c1', 'src/xy.ts')]?.value?.text, 'second\n')
  assert.notEqual(showFileKey('c1x', 'src/y.ts'), showFileKey('c1', 'src/xy.ts'), 'the keys do not collide')
})

test('a revision spelled in different cases is one cache entry', async () => {
  // A 40-character object id is case-insensitive hex and `git show` accepts either
  // spelling, so an abbreviated id from one read and a full one from another must
  // not become two entries holding the same answer.
  const { store, net } = await discovered()
  store.showFile('a', 'AB12', 'src/a.ts')
  await tick()
  net.at(0).respond(showFileValue('alpha\n'))
  await tick()
  store.showFile('a', 'ab12', 'src/a.ts')
  await tick()
  assert.equal(net.indicesOf('api/git.show-file').length, 1, 'the two spellings are one key')
  assert.equal(showFileKey('AB12', 'p'), showFileKey('ab12', 'p'))
})

test('a failed show-file read is recorded as a failure', async () => {
  // The failure is recorded rather than retried automatically, and the renderer
  // draws an inert chip for this state — so in the panel nothing would ever ask
  // again. The store itself still admits a fresh request for the key, which is what
  // makes a retry possible if a caller ever grows one; what it must not do is leave
  // the entry on `loading`, which would spin forever.
  const { store, net } = await discovered()
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  net.at(net.indicesOf('api/git.show-file')[0] ?? 0).fail(500)
  await tick()
  const held = store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]
  assert.equal(held?.phase, 'failed')
  assert.notEqual(held?.error, null, 'the failure is carried for a notice to localize')
  assert.equal(held?.value, null, 'a failure carries no content')

  // A fresh request for the key is admitted — `failed` is not a terminal state for
  // the store, only for the chip the renderer draws from it.
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  assert.equal(net.indicesOf('api/git.show-file').length, 2, 'the read can be issued again')
  net.at(net.indicesOf('api/git.show-file')[1] ?? 0).respond(showFileValue('recovered\n'))
  await tick()
  assert.equal(store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.phase, 'ready')
})

test('a malformed show-file payload fails closed', async () => {
  const { store, net } = await discovered()
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  // No `missing` and no `binary`: the renderer branches on both, so a body that
  // does not state them must not reach it.
  net.at(net.indicesOf('api/git.show-file')[0] ?? 0).respond({ ok: true, value: { text: 'x' } })
  await tick()
  assert.equal(
    store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.phase,
    'failed',
    'a body that is not a file must not reach the renderer',
  )
})

test('selecting another repository drops the show-file cache', async () => {
  // A revision is canonical inside one repository's object database, and two
  // repositories can hold different objects under the same id: serving one's
  // content for the other's gap would be a silent lie about the file on screen.
  const { store, net } = await discovered([repo('a'), repo('b')])
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  const index = net.indicesOf('api/git.show-file')[0] ?? 0
  net.at(index).respond(showFileValue('alpha\n'))
  await tick()
  assert.notDeepEqual(store.getSnapshot().showFiles, {}, 'the answer is cached')

  store.selectRepository('b')
  await tick()
  assert.deepEqual(store.getSnapshot().showFiles, {}, 'and the switch drops it')
})

test('a show-file read in flight is cancelled by a repository switch', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  const index = net.indicesOf('api/git.show-file')[0] ?? 0
  store.selectRepository('b')
  await tick()
  assert.equal(net.at(index).signal.aborted, true, 'the read for the old repository was cancelled')
  net.at(index).respond(showFileValue('stale\n'))
  await tick()
  assert.deepEqual(store.getSnapshot().showFiles, {}, 'and its late answer is refused')
})

test('unmounting returns an in-flight show-file read to idle and keeps a landed one', async () => {
  const { store, net } = await discovered()
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  const firstIndex = net.indicesOf('api/git.show-file')[0] ?? 0
  store.abort()
  assert.equal(net.at(firstIndex).signal.aborted, true, 'the read was cancelled')
  assert.equal(
    store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.phase,
    'idle',
    'a cancelled read is neither in flight nor finished, so it can be issued again',
  )
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  assert.equal(net.indicesOf('api/git.show-file').length, 2, 'the remount reads it again')
  net.at(net.indicesOf('api/git.show-file')[1] ?? 0).respond(showFileValue('alpha\n'))
  await tick()

  store.abort()
  assert.equal(
    store.getSnapshot().showFiles[showFileKey('c1', 'src/a.ts')]?.phase,
    'ready',
    'a revision is immutable, so a landed answer needs no re-read',
  )
})

test('the title bar is not made busy by a show-file read', async () => {
  const { store } = await discovered()
  store.showFile('a', 'c1', 'src/a.ts')
  await tick()
  // The read fills one fold, so the panel's global busy state deliberately ignores
  // it: spinning the refresh icon would say the whole panel is working when one
  // gap is.
  const state = store.getSnapshot()
  const busy =
    state.discovering ||
    state.browse.historyPhase === 'loading' ||
    state.browse.refsPhase === 'loading' ||
    state.browse.outputPhase === 'loading' ||
    state.browse.stashPhase === 'loading'
  assert.equal(busy, false, 'a show-file read leaves the title bar idle')
})

test('a working-tree diff carries an empty snapshot', async () => {
  const { store, net } = await discovered()
  // Even with a listing cached under some commit: a working-tree diff belongs to
  // no commit, so there are no siblings for a selector to offer.
  await cacheCommitFiles(store, net, 'c1', [changedFile('src/a.ts')])
  store.openDiff('a', 'x.txt', 'worktree')
  await tick()
  const held = store.getSnapshot().diff
  assert.equal(held?.commit, null)
  assert.deepEqual(held?.commitFiles, [], 'a working-tree diff has no commit file list')
})

test('the snapshot survives the repository switch that drops the browse cache', async () => {
  const { store, net } = await discovered([repo('a'), repo('b')])
  await cacheCommitFiles(store, net, 'c1', [changedFile('src/a.ts'), changedFile('src/b.ts')])
  store.openCommitDiff('a', 'c1', 'src/a.ts')
  await tick()
  net.at(net.indicesOf('api/git.commit-diff')[0] ?? 0).respond({
    ok: true,
    value: { commit: 'c1', path: 'src/a.ts', text: 'DIFF', truncated: false, binary: false },
  })
  await tick()

  store.selectRepository('b')
  await tick()
  assert.deepEqual(
    store.getSnapshot().browse.commitFiles,
    {},
    'the browse cache is dropped: a commit hash is only meaningful inside its own repository',
  )
  const held = store.getSnapshot().diff
  assert.equal(held?.commit, 'c1', 'and the diff panel stays open across the switch')
  assert.deepEqual(
    held?.commitFiles.map((entry) => entry.path),
    ['src/a.ts', 'src/b.ts'],
    'the snapshot is why the selector does not lose its options mid-use',
  )
})
