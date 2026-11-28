/**
 * Tests for the panel store: the state machine and its concurrency rules.
 *
 * The store imports no React and no DOM, so these drive it directly with a
 * stand-in `fetch` whose responses are resolved by hand. That is what makes the
 * ordering rules observable: a test can hold a response back, let a newer request
 * land, and then assert that the older one is refused.
 * @module @local/dsh-git-scm/test/client/store
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  createGitScmStore,
  groupKey,
  mergeDiscovery,
  replaceRepository,
  type GitScmStore,
  type GitScmStoreState,
} from '#lib/client/store.js'
import type { GitScmFetch } from '#lib/client/http.js'
import type {
  GitChangeEntry,
  GitDiscoverValue,
  GitMutationValue,
  GitRepositorySnapshot,
} from '#lib/shared/index.js'

/** One recorded request, with the resolver its test will call. */
interface Recorded {
  readonly path: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal
  /** Answer the request with a decoded JSON body. */
  readonly respond: (value: unknown) => void
  /** Fail the request at the transport layer. */
  readonly fail: (status: number) => void
  /** Reject as an abort would. */
  readonly abort: () => void
}

/** A recording `fetch` stand-in whose responses the test resolves by hand. */
interface Recorder {
  readonly fetcher: GitScmFetch
  readonly requests: Recorded[]
  /** The requests seen so far for one route path. */
  readonly at: (index: number) => Recorded
  readonly count: () => number
}

/** Build a recording fetcher. */
function recorder(): Recorder {
  const requests: Recorded[] = []
  const fetcher: GitScmFetch = (input, init) => {
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
    const signal = init.signal ?? new AbortController().signal
    return new Promise<Response>((resolve, reject) => {
      const answer = (ok: boolean, status: number, value: unknown): void => {
        resolve({
          ok,
          status,
          json: () => Promise.resolve(value),
        } as unknown as Response)
      }
      const entry: Recorded = {
        path: input,
        method: init.method ?? 'GET',
        headers: (init.headers ?? {}) as Readonly<Record<string, string>>,
        body,
        signal,
        respond(value) {
          answer(true, 200, value)
        },
        fail(status) {
          answer(false, status, {})
        },
        abort() {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        },
      }
      requests.push(entry)
      signal.addEventListener('abort', () => {
        entry.abort()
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

/** Build one change entry. */
function change(path: string, area: GitChangeEntry['area'], status: GitChangeEntry['status']): GitChangeEntry {
  return { path, area, status }
}

/** Extra snapshot fields a test may set, as explicit options. */
interface RepoExtra {
  readonly branch?: string
  readonly detached?: boolean
  readonly unborn?: boolean
}

/**
 * Build a repository snapshot.
 *
 * The optional fields are assigned one at a time rather than spread from a
 * `Partial<GitRepositorySnapshot>`: under `exactOptionalPropertyTypes` a spread of
 * an all-optional object widens each property to `T | undefined`, which is not
 * assignable to the contract's `readonly branch?: string`.
 * @param repoId - the repository identity.
 * @param changes - its change list.
 * @param extra - the branch fields to set.
 * @returns the snapshot.
 */
function repo(
  repoId: string,
  changes: readonly GitChangeEntry[] = [],
  extra: RepoExtra = {},
): GitRepositorySnapshot {
  const staged = changes.filter((row) => row.area === 'staged').length
  const worktree = changes.filter((row) => row.area === 'worktree' && row.status !== 'untracked').length
  const untracked = changes.filter((row) => row.status === 'untracked').length
  const conflicted = changes.filter((row) => row.status === 'conflicted').length
  const snapshot: {
    repoId: string
    name: string
    changes: readonly GitChangeEntry[]
    counts: { staged: number; worktree: number; untracked: number; conflicted: number }
    hasStagedChanges: boolean
    branch?: string
    detached?: boolean
    unborn?: boolean
  } = {
    repoId,
    name: repoId.split('/').pop() ?? repoId,
    changes,
    counts: { staged, worktree, untracked, conflicted },
    hasStagedChanges: staged > 0,
  }
  if (extra.branch !== undefined) snapshot.branch = extra.branch
  if (extra.detached !== undefined) snapshot.detached = extra.detached
  if (extra.unborn !== undefined) snapshot.unborn = extra.unborn
  return snapshot
}

/** A discovery envelope body. */
function discovery(repositories: readonly GitRepositorySnapshot[], scanTruncated = false): unknown {
  const value: GitDiscoverValue = { repositories, scanTruncated, workspaceRoot: '/w' }
  return { ok: true, value }
}

/** A mutation envelope body. */
function mutation(repository: GitRepositorySnapshot | undefined, applied = true): unknown {
  const value: GitMutationValue = repository === undefined ? { applied } : { applied, repository }
  return { ok: true, value }
}

/** A failure envelope body. */
function failure(code: string, message: string, detail?: string): unknown {
  return detail === undefined ? { ok: false, code, message } : { ok: false, code, message, detail }
}

/** Create a store plus its recorder, with discovery left unresolved. */
function harness(): { store: GitScmStore; net: Recorder; state: () => GitScmStoreState } {
  const net = recorder()
  const store = createGitScmStore({ sessionId: 'session-1', fetcher: net.fetcher })
  return { store, net, state: () => store.getSnapshot() }
}

test('start discovers once and publishes the repositories', async () => {
  const { store, net, state } = harness()
  store.start()
  store.start()
  await tick()
  assert.equal(net.count(), 1, 'start is idempotent while a pass is in flight')
  assert.equal(net.at(0).path, 'api/git.discover', 'the route path is document-relative')
  assert.deepEqual(net.at(0).body, { sessionId: 'session-1' }, 'discovery names the Session and nothing else')
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  assert.equal(state().loaded, true)
  assert.equal(state().discovering, false)
  assert.deepEqual(state().repositories.map((row) => row.repoId), ['a'])
  assert.equal(state().workspaceRoot, '/w')
})

test('the request body never carries a filesystem path or a working directory', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  const body = net.at(1).body
  assert.deepEqual(Object.keys(body).sort(), ['paths', 'repoId', 'sessionId'])
  assert.equal(body['repoId'], 'a', 'the Host-resolved repository identity, not a path')
  assert.equal('cwd' in body, false)
  assert.equal('root' in body, false)
})

test('every route is a POST carrying JSON and no credential of its own', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  for (const index of [0, 1]) {
    const request = net.at(index)
    assert.equal(request.method, 'POST', `${request.path} must be a POST`)
    assert.equal(request.headers['content-type'], 'application/json', `${request.path} must declare JSON`)
    assert.equal('authorization' in request.headers, false, 'authentication is the browser\'s ambient cookie')
    assert.equal('credentials' in request, false)
  }
})

test('a mutation applies the snapshot the response carried, without a second request', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  assert.equal(net.count(), 2, 'one mutation request and no refresh')
  net.at(1).respond(mutation(repo('a', [change('x.txt', 'staged', 'modified')])))
  await tick()
  assert.equal(net.count(), 2, 'the response was applied instead of triggering a refresh')
  assert.deepEqual(state().repositories[0]?.changes.map((row) => row.area), ['staged'])
  assert.equal(state().repositories[0]?.hasStagedChanges, true)
})

test('no optimistic edit: the list is untouched while a mutation is in flight', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  assert.equal(store.isBusy('a'), true)
  assert.deepEqual(state().repositories[0]?.changes.map((row) => row.area), ['worktree'], 'nothing moved yet')
  net.at(1).respond(mutation(repo('a', [change('x.txt', 'staged', 'modified')])))
  await tick()
  assert.equal(store.isBusy('a'), false)
})

test('a failed mutation leaves the list exactly as it was and reports the failure', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  net.at(1).respond(failure('git-scm/git-failed', 'git add failed', 'fatal: bad path'))
  await tick()
  assert.deepEqual(state().repositories[0]?.changes.map((row) => row.area), ['worktree'], 'the list is unchanged')
  const display = store.errorDisplayOf('a')
  assert.ok(display)
  assert.equal(display.key, 'error.gitFailed')
  assert.equal(display.detail, 'git add failed\n\nfatal: bad path')
})

test('one mutation per repository: a second call while busy is refused', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'staged', 'modified')])]))
  await tick()
  store.setDraft('a', 'a message')
  store.commit('a')
  await tick()
  assert.equal(net.count(), 2, 'the first mutation was admitted')
  assert.equal(net.at(1).path, 'api/git.commit')
  assert.equal(store.isBusy('a'), true)
  // Every one of these is refused while the commit is in flight.
  store.stage('a', ['x.txt'])
  store.unstage('a', ['x.txt'])
  store.discard('a', ['x.txt'])
  store.commit('a')
  await tick()
  assert.equal(net.count(), 2, 'no further mutation was admitted')
  net.at(1).respond(mutation(repo('a')))
  await tick()
  assert.equal(store.isBusy('a'), false)
  store.stage('a', ['x.txt'])
  await tick()
  assert.equal(net.count(), 3, 'and admitted again once it settled')
})

test('a mutation for one repository does not block another', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a'), repo('b')]))
  await tick()
  store.stage('a', ['x.txt'])
  store.stage('b', ['y.txt'])
  await tick()
  assert.equal(net.count(), 3, 'both mutations were admitted')
  assert.equal(store.isBusy('a'), true)
  assert.equal(store.isBusy('b'), true)
  net.at(1).respond(mutation(repo('a')))
  await tick()
  assert.equal(store.isBusy('a'), false)
  assert.equal(store.isBusy('b'), true, 'the other repository is still busy')
})

test('a commit with a blank draft is refused locally and sends nothing', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'staged', 'modified')])]))
  await tick()
  store.commit('a')
  await tick()
  assert.equal(net.count(), 1, 'no request was sent')
  assert.equal(store.errorDisplayOf('a')?.key, 'error.emptyMessage')

  store.setDraft('a', '   \n  ')
  store.commit('a')
  await tick()
  assert.equal(net.count(), 1, 'a whitespace-only draft is refused too')
})

test('a successful commit clears the draft and sends the message verbatim', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'staged', 'modified')])]))
  await tick()
  // Trimming is the Host's rule to apply, not this client's to pre-empt: the
  // client only refuses a message that is empty *after* trimming.
  store.setDraft('a', '  fix the thing  ')
  store.commit('a')
  await tick()
  assert.equal(net.at(1).path, 'api/git.commit')
  assert.deepEqual(net.at(1).body, { sessionId: 'session-1', repoId: 'a', message: '  fix the thing  ' })
  net.at(1).respond(mutation(repo('a')))
  await tick()
  assert.equal(store.draftOf('a'), '', 'the draft is cleared on success')
})

test('a failed commit keeps the draft', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'staged', 'modified')])]))
  await tick()
  store.setDraft('a', 'important message')
  store.commit('a')
  await tick()
  net.at(1).respond(failure('git-scm/nothing-staged', 'nothing staged'))
  await tick()
  assert.equal(store.draftOf('a'), 'important message', 'retyping the message is the one thing the user cannot recover')
})

test('a mutation whose response carries no snapshot falls back to a refresh', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  net.at(1).respond(mutation(undefined))
  await tick()
  assert.equal(net.count(), 3, 'the fallback refresh was issued')
  assert.equal(net.at(2).path, 'api/git.refresh')
  assert.deepEqual(net.at(2).body, { sessionId: 'session-1', repoId: 'a' })
  net.at(2).respond({ ok: true, value: repo('a', [change('x.txt', 'staged', 'modified')]) })
  await tick()
  assert.equal(state().repositories[0]?.hasStagedChanges, true)
})

test('a discovery pass that started before a mutation does not revert it', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')]), repo('b')]))
  await tick()

  // A refresh starts, then a mutation starts and lands first.
  store.refresh()
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  net.at(2).respond(mutation(repo('a', [change('x.txt', 'staged', 'modified')])))
  await tick()
  assert.equal(state().repositories[0]?.hasStagedChanges, true)

  // Now the slow refresh answers with the pre-mutation world for "a", plus news
  // about "b".
  net.at(1).respond(
    discovery([repo('a', [change('x.txt', 'worktree', 'modified')]), repo('b', [change('new', 'worktree', 'untracked')])]),
  )
  await tick()
  assert.equal(
    state().repositories[0]?.hasStagedChanges,
    true,
    'the stale discovery did not revert the repository the mutation touched',
  )
  assert.equal(
    state().repositories[1]?.changes.length,
    1,
    'but it did refresh the repository the mutation never touched',
  )
})

test('a refresh that started before a mutation cannot undo it', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()

  store.refresh()
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  net.at(2).respond(mutation(repo('a', [change('x.txt', 'staged', 'modified')])))
  await tick()
  net.at(1).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  assert.equal(state().repositories[0]?.hasStagedChanges, true, 'the mutation still stands')
})

test('a refresh that started after a mutation wins, so an external change shows up', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  net.at(1).respond(mutation(repo('a', [change('x.txt', 'staged', 'modified')])))
  await tick()

  store.refresh()
  await tick()
  net.at(2).respond(discovery([repo('a', [change('x.txt', 'staged', 'modified'), change('y.txt', 'worktree', 'modified')])]))
  await tick()
  assert.equal(state().repositories[0]?.changes.length, 2, 'the newer read is authoritative')
})

test('a second discovery pass replaces the first rather than stacking', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  store.refresh()
  await tick()
  assert.equal(net.count(), 2)
  assert.equal(net.at(0).signal.aborted, true, 'the superseded pass was cancelled')
  net.at(0).respond(discovery([repo('stale')]))
  await tick()
  assert.equal(state().repositories.length, 0, 'the superseded pass contributed nothing')
  net.at(1).respond(discovery([repo('fresh')]))
  await tick()
  assert.deepEqual(state().repositories.map((row) => row.repoId), ['fresh'])
})

test('a discovery failure with nothing loaded is reported, and a retry recovers', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(failure('git-scm/git-unavailable', 'no git'))
  await tick()
  assert.equal(state().loaded, false)
  assert.equal(store.getSnapshot().error?.code, 'git-scm/git-unavailable')
  store.refresh()
  await tick()
  net.at(1).respond(discovery([repo('a')]))
  await tick()
  assert.equal(state().loaded, true)
  assert.equal(state().error, null)
})

test('a transport failure is classified by HTTP status, not read as an envelope', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).fail(401)
  await tick()
  assert.equal(state().error?.kind, 'transport')
  assert.equal(state().error?.status, 401)
})

test('a response body that is not an envelope is reported as unrecognized', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond('<html>nope</html>')
  await tick()
  assert.equal(state().error?.kind, 'unrecognized')
})

test('openDiff shows a loading panel and applies only the newest read', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified'), change('y.txt', 'worktree', 'modified')])]))
  await tick()

  store.openDiff('a', 'x.txt', 'worktree')
  await tick()
  assert.equal(state().diff?.path, 'x.txt')
  assert.equal(state().diff?.phase, 'loading')
  assert.deepEqual(net.at(1).body, { sessionId: 'session-1', repoId: 'a', path: 'x.txt', area: 'worktree' })

  // Opening another file supersedes the first read.
  store.openDiff('a', 'y.txt', 'worktree')
  await tick()
  assert.equal(net.at(1).signal.aborted, true, 'the superseded diff read was cancelled')
  net.at(1).respond({ ok: true, value: { path: 'x.txt', area: 'worktree', text: 'OLD', truncated: false, binary: false } })
  await tick()
  assert.equal(state().diff?.path, 'y.txt', 'the stale diff did not replace the newer selection')
  assert.equal(state().diff?.value, null)

  net.at(2).respond({ ok: true, value: { path: 'y.txt', area: 'worktree', text: 'NEW', truncated: true, binary: false } })
  await tick()
  assert.equal(state().diff?.phase, 'ready')
  assert.equal(state().diff?.value?.text, 'NEW')
  assert.equal(state().diff?.value?.truncated, true)
})

test('closeDiff clears the panel and cancels the read', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  store.openDiff('a', 'x.txt', 'worktree')
  await tick()
  store.closeDiff()
  assert.equal(state().diff, null)
  assert.equal(net.at(1).signal.aborted, true)
})

test('a failed diff read is reported in the panel', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  store.openDiff('a', 'x.txt', 'worktree')
  await tick()
  net.at(1).respond(failure('git-scm/timeout', 'took too long'))
  await tick()
  assert.equal(state().diff?.phase, 'failed')
  assert.equal(state().diff?.error?.code, 'git-scm/timeout')
})

test('unmounting cancels reads but leaves a mutation running', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  store.refresh()
  await tick()
  const mutationSignal = net.at(1).signal
  const readSignal = net.at(2).signal
  store.abort()
  assert.equal(readSignal.aborted, true, 'the read had nowhere to put its result')
  assert.equal(mutationSignal.aborted, false, 'the Host may already have staged; the result must be observable')
  assert.equal(state().discovering, false)
  net.at(1).respond(mutation(repo('a', [change('x.txt', 'staged', 'modified')])))
  await tick()
  assert.equal(state().repositories[0]?.hasStagedChanges, true, 'the mutation result was kept')
})

test('dispose cancels everything and drops subscribers', async () => {
  const { store, net } = harness()
  let notifications = 0
  store.subscribe(() => {
    notifications += 1
  })
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  const seen = notifications
  store.dispose()
  assert.equal(net.at(0).signal.aborted, false, 'the settled request is not aborted retroactively')
  store.refresh()
  await tick()
  assert.equal(net.count(), 1, 'a disposed store issues no further requests')
  assert.equal(notifications, seen, 'subscribers are released')
})

test('the tab signal disposes the store', async () => {
  const net = recorder()
  const controller = new AbortController()
  const store = createGitScmStore({ sessionId: 's', fetcher: net.fetcher, signal: controller.signal })
  store.start()
  await tick()
  assert.equal(net.count(), 1)
  controller.abort()
  assert.equal(net.at(0).signal.aborted, true, 'the tab lifetime cancelled the read')
  store.refresh()
  await tick()
  assert.equal(net.count(), 1, 'a disposed store issues no further requests')
})

test('an already-aborted tab signal yields a store that never requests', async () => {
  const net = recorder()
  const controller = new AbortController()
  controller.abort()
  const store = createGitScmStore({ sessionId: 's', fetcher: net.fetcher, signal: controller.signal })
  store.start()
  await tick()
  assert.equal(net.count(), 0)
})

test('collapse state is per repository and per group, and survives a refresh', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')]), repo('b')]))
  await tick()
  assert.equal(store.isRepositoryExpanded('a'), true, 'expanded by default')
  assert.equal(store.isGroupExpanded('a', 'worktree'), true, 'expanded by default')

  store.toggleRepository('a')
  store.toggleGroup('a', 'worktree')
  assert.equal(store.isRepositoryExpanded('a'), false)
  assert.equal(store.isRepositoryExpanded('b'), true, 'the other repository is unaffected')
  assert.equal(store.isGroupExpanded('a', 'worktree'), false)

  store.refresh()
  await tick()
  net.at(1).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')]), repo('b')]))
  await tick()
  assert.equal(store.isRepositoryExpanded('a'), false, 'collapse state survives a refresh')
  assert.equal(state().repositories.length, 2)
})

test('setAllExpanded collapses and restores every repository and group', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(
    discovery([
      repo('a', [change('x.txt', 'worktree', 'modified'), change('y.txt', 'staged', 'added')]),
      repo('b', [change('z.txt', 'worktree', 'untracked')]),
    ]),
  )
  await tick()
  store.setAllExpanded(false)
  assert.equal(store.isRepositoryExpanded('a'), false)
  assert.equal(store.isRepositoryExpanded('b'), false)
  assert.equal(store.isGroupExpanded('a', 'worktree'), false)
  assert.equal(store.isGroupExpanded('a', 'staged'), false)
  assert.equal(store.isGroupExpanded('b', 'untracked'), false)
  store.setAllExpanded(true)
  assert.equal(store.isRepositoryExpanded('a'), true)
  assert.equal(store.isGroupExpanded('a', 'worktree'), true)
})

test('drafts are per repository', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a'), repo('b')]))
  await tick()
  store.setDraft('a', 'for a')
  store.setDraft('b', 'for b')
  assert.equal(store.draftOf('a'), 'for a')
  assert.equal(store.draftOf('b'), 'for b')
  store.setDraft('a', '')
  assert.equal(store.draftOf('a'), '')
  assert.equal(store.draftOf('absent'), '')
})

test('a mutation with no paths sends nothing', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  store.stage('a', [])
  store.unstage('a', [])
  store.discard('a', [])
  await tick()
  assert.equal(net.count(), 1, 'an empty path list is a no-op, not a request')
})

test('each mutation route carries its own body shape', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.unstage('a', ['x.txt'])
  await tick()
  assert.equal(net.at(1).path, 'api/git.unstage')
  assert.deepEqual(net.at(1).body, { sessionId: 'session-1', repoId: 'a', paths: ['x.txt'] })
  net.at(1).respond(mutation(repo('a')))
  await tick()
  store.discard('a', ['x.txt'])
  await tick()
  assert.equal(net.at(2).path, 'api/git.discard')
  assert.deepEqual(net.at(2).body, { sessionId: 'session-1', repoId: 'a', paths: ['x.txt'] })
})

test('a repository error is cleared when the next mutation succeeds', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  store.stage('a', ['x.txt'])
  await tick()
  net.at(1).respond(failure('git-scm/git-failed', 'boom'))
  await tick()
  assert.notEqual(store.errorOf('a'), null)
  store.stage('a', ['x.txt'])
  await tick()
  net.at(2).respond(mutation(repo('a', [change('x.txt', 'staged', 'modified')])))
  await tick()
  assert.equal(store.errorOf('a'), null)
})

test('subscribers are notified on every applied change and can unsubscribe', async () => {
  const { store, net } = harness()
  let count = 0
  const unsubscribe = store.subscribe(() => {
    count += 1
  })
  store.start()
  await tick()
  const afterStart = count
  assert.ok(afterStart > 0)
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  assert.ok(count > afterStart)
  unsubscribe()
  const settled = count
  store.toggleRepository('a')
  assert.equal(count, settled, 'the unsubscribed listener is not called')
})

test('getSnapshot returns a stable reference until something changes', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  const first = store.getSnapshot()
  assert.equal(store.getSnapshot(), first)
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  assert.notEqual(store.getSnapshot(), first)
})

test('groupKey distinguishes groups and repositories', () => {
  assert.notEqual(groupKey('a', 'worktree'), groupKey('a', 'staged'))
  assert.notEqual(groupKey('a', 'worktree'), groupKey('b', 'worktree'))
  assert.equal(groupKey('a', 'worktree'), groupKey('a', 'worktree'))
})

test('replaceRepository keeps position and appends an unknown repository', () => {
  const list = [repo('a'), repo('b'), repo('c')]
  const replaced = replaceRepository(list, repo('b', [change('x', 'worktree', 'modified')]))
  assert.deepEqual(replaced.map((row) => row.repoId), ['a', 'b', 'c'])
  assert.equal(replaced[1]?.changes.length, 1)
  const appended = replaceRepository(list, repo('d'))
  assert.deepEqual(appended.map((row) => row.repoId), ['a', 'b', 'c', 'd'])
})

test('mergeDiscovery takes membership from the result and snapshots only where allowed', () => {
  const current = [repo('a', [change('old', 'worktree', 'modified')]), repo('gone')]
  const value: GitDiscoverValue = {
    repositories: [repo('a', [change('new', 'worktree', 'modified')]), repo('fresh')],
    scanTruncated: false,
    workspaceRoot: '/w',
  }
  const merged = mergeDiscovery(current, value, [])
  assert.deepEqual(merged.map((row) => row.repoId), ['a', 'fresh'], 'a repository absent from the result is dropped')
  assert.equal(merged[0]?.changes[0]?.path, 'old', 'a refused snapshot keeps the list as it was')
  assert.equal(merged[1]?.changes.length, 0, 'a repository with nothing to protect is taken from the result')

  const accepted = mergeDiscovery(current, value, ['a', 'fresh'])
  assert.equal(accepted[0]?.changes[0]?.path, 'new')
})

test('revert issues POST to git.revert with the repo and hash', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  store.revert('a', '<hash>')
  await tick()
  assert.equal(net.at(1).path, 'api/git.revert')
  assert.deepEqual(net.at(1).body, { sessionId: 'session-1', repoId: 'a', hash: '<hash>' })
})

test('reset issues POST to git.reset with the repo, hash and mode', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()
  store.reset('a', '<hash>', 'hard')
  await tick()
  assert.equal(net.at(1).path, 'api/git.reset')
  assert.deepEqual(net.at(1).body, { sessionId: 'session-1', repoId: 'a', hash: '<hash>', mode: 'hard' })
})

test('a conflicted revert flags the browse state until a mutation clears it', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')])]))
  await tick()
  assert.equal(state().browse.revertConflict, false, 'the flag starts false')

  store.revert('a', '<hash>')
  await tick()
  net.at(1).respond({ ok: true, value: { applied: true, conflicted: true, repository: repo('a', [change('x.txt', 'worktree', 'conflicted')]) } })
  await tick()
  assert.equal(state().browse.revertConflict, true, 'a revert that lands conflicted sets the flag')

  // Resolving the markers and committing is a mutation whose refreshed snapshot
  // shows no conflicts, and the fix in `applyMutation` clears the flag with it.
  store.setDraft('a', 'resolve the conflict')
  store.commit('a')
  await tick()
  net.at(2).respond(mutation(repo('a', [change('x.txt', 'staged', 'added')])))
  await tick()
  assert.equal(state().browse.revertConflict, false, 'a mutation with no conflicts clears the flag')
})

test('a mutation in another repository does not clear the revert-conflict flag', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a', [change('x.txt', 'worktree', 'modified')]), repo('b')]))
  await tick()

  store.revert('a', '<hash>')
  await tick()
  net.at(1).respond({ ok: true, value: { applied: true, conflicted: true, repository: repo('a', [change('x.txt', 'worktree', 'conflicted')]) } })
  await tick()
  assert.equal(state().browse.revertConflict, true, 'repository "a" is conflicted and browsed')

  // A mutation in the *other* repository has a clean snapshot, but it describes
  // repository "b" — the browsed flag for "a" must survive it.
  store.stage('b', ['y.txt'])
  await tick()
  net.at(2).respond(mutation(repo('b', [change('y.txt', 'staged', 'added')])))
  await tick()
  assert.equal(state().browse.revertConflict, true, 'a clean mutation in another repository must not clear the browsed flag')

  // And once the browsed repository's own snapshot is clean, the flag goes.
  store.setDraft('a', 'resolve the conflict')
  store.commit('a')
  await tick()
  net.at(3).respond(mutation(repo('a', [change('x.txt', 'staged', 'added')])))
  await tick()
  assert.equal(state().browse.revertConflict, false, 'the browsed repository clearing its conflicts clears the flag')
})

test('initRepository names the Session and nothing else, and applies the returned list', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([]))
  await tick()
  assert.deepEqual(state().repositories, [], 'the workspace starts with no repository')

  store.initRepository()
  await tick()
  assert.equal(net.count(), 2, 'init is one request')
  const request = net.at(1)
  assert.equal(request.path, 'api/git.init')
  assert.equal(request.method, 'POST')
  assert.deepEqual(
    Object.keys(request.body).sort(),
    ['sessionId'],
    'init names the Session and no path: the Host resolves the workspace itself',
  )
  assert.equal(request.body['sessionId'], 'session-1')
  assert.equal(state().initializing, true, 'the action is busy while the request is in flight')

  request.respond({
    ok: true,
    value: {
      applied: true,
      path: '/w',
      repositories: [repo('a')],
      scanTruncated: false,
      workspaceRoot: '/w',
    },
  })
  await tick()
  assert.equal(state().initializing, false, 'the flag clears when the request lands')
  assert.equal(state().loaded, true)
  assert.deepEqual(state().repositories.map((row) => row.repoId), ['a'])
  assert.equal(state().browse.repoId, 'a', 'the repository init created becomes the selection')
  assert.equal(state().error, null)
})

test('a refused init publishes the failure and re-enables the action', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([]))
  await tick()

  store.initRepository()
  await tick()
  net.at(1).respond(failure('git-scm/init-refused', 'the workspace already belongs to a repository'))
  await tick()
  assert.equal(state().initializing, false, 'a refusal must not leave the button spinning forever')
  assert.equal(state().error?.code, 'git-scm/init-refused')
  assert.deepEqual(state().repositories, [], 'a refusal changes no list')
})

test('initRepository is a no-op once a repository is known', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([repo('a')]))
  await tick()

  store.initRepository()
  await tick()
  assert.equal(net.count(), 1, 'a workspace that already has a repository is not initialized again')
  assert.equal(state().initializing, false)
})

test('a second init while one is in flight is ignored', async () => {
  const { store, net } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([]))
  await tick()

  store.initRepository()
  store.initRepository()
  await tick()
  assert.equal(net.count(), 2, 'the second click rides the first request instead of starting another')
})

test('an init supersedes a discovery that is still in flight', async () => {
  const { store, net, state } = harness()
  store.start()
  await tick()
  net.at(0).respond(discovery([]))
  await tick()

  // The change list's own refresh is still unresolved when the user initializes.
  store.refresh()
  await tick()
  store.initRepository()
  await tick()
  net.at(2).respond({
    ok: true,
    value: {
      applied: true,
      path: '/w',
      repositories: [repo('a')],
      scanTruncated: false,
      workspaceRoot: '/w',
    },
  })
  await tick()
  // The superseded discovery now answers with an older truth; it must not win.
  net.at(1).respond(discovery([]))
  await tick()
  assert.deepEqual(
    state().repositories.map((row) => row.repoId),
    ['a'],
    'the init that landed after the discovery keeps the list it reported',
  )
})
