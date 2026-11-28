/**
 * Integration tests for discovery and status against **real git**.
 *
 * Every test here creates a real temporary repository and runs the real `git`
 * binary through the plugin's own code path. The only substituted piece is the
 * transport to the process (see `helpers.ts`), which cannot exist outside the
 * DSH runtime.
 * @module @local/dsh-git-scm/test/host/discovery
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, tempDir, write } from './helpers.js'

after(cleanup)

/** A context wired to real git, a real workspace, and the plugin's routes. */
async function host(workspaceRoot: string): Promise<{
  call: ReturnType<typeof makeContext>['call']
  routes: ReturnType<typeof makeContext>['routes']
  effects: string[]
  commands: ReturnType<typeof makeSubprocess>['commands']
}> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider, commands } = makeSubprocess()
  const context = makeContext({ cwd: workspaceRoot, subprocess: provider })
  registerGitScmRoutes(context.ctx, {})
  return { call: context.call, routes: context.routes, effects: context.effects, commands }
}

test('discover finds the repository containing the workspace', async () => {
  const repo = makeRepo('discover-self')
  write(repo, 'a.txt', 'hello\n')
  const { call } = await host(repo)

  const result = await envelope<{
    repositories: Array<{ repoId: string; name: string; branch?: string }>
    scanTruncated: boolean
    workspaceRoot: string
  }>(await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }))

  assert.equal(result.ok, true)
  if (!result.ok) return
  const self = result.value.repositories.find((entry) => entry.repoId === '.')
  assert.ok(self, `the workspace's own repository must be reported: ${JSON.stringify(result.value.repositories)}`)
  assert.equal(self.name, repo.split(/[\\/]/).pop())
  assert.equal(self.branch, 'main')
  assert.equal(result.value.scanTruncated, false)
  assert.equal(result.value.workspaceRoot, repo)
  // Identities must be unique, or the client could not address one repository.
  const ids = result.value.repositories.map((entry) => entry.repoId)
  assert.equal(new Set(ids).size, ids.length, 'repoId must be unique within a Session')
})

test('discover finds repositories nested below the workspace and orders them by repoId', async () => {
  const root = tempDir('discover-nested')
  const zebra = join(root, 'zebra')
  const alpha = join(root, 'alpha')
  mkdirSync(zebra, { recursive: true })
  mkdirSync(alpha, { recursive: true })
  git(zebra, ['init', '--quiet'])
  git(alpha, ['init', '--quiet'])

  const { call } = await host(root)
  const result = await envelope<{ repositories: Array<{ repoId: string }> }>(
    await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  const ids = result.value.repositories.map((entry) => entry.repoId)
  assert.ok(ids.includes('alpha'), `alpha must be discovered: ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('zebra'), `zebra must be discovered: ${JSON.stringify(ids)}`)
  assert.deepEqual([...ids].sort(), ids, 'repositories must be ordered by repoId')
})

test('discover reports an ancestor repository when the workspace is a subdirectory', async () => {
  const repo = makeRepo('discover-ancestor')
  const nested = join(repo, 'packages', 'app')
  mkdirSync(nested, { recursive: true })

  const { call } = await host(nested)
  const result = await envelope<{ repositories: Array<{ repoId: string; name: string }> }>(
    await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  // The identity climbs out of the workspace, which is truthful: repoId is an
  // opaque identity the Host resolves, never a path the client supplies.
  const ancestor = result.value.repositories.find((entry) => entry.repoId === '../..')
  assert.ok(ancestor, `the containing repository must be reported: ${JSON.stringify(result.value.repositories)}`)
  assert.equal(ancestor.name, repo.split(/[\\/]/).pop())
})

test('discover reports no repository for a workspace outside any checkout', async () => {
  const bare = tempDir('discover-none')
  const { call } = await host(bare)
  const result = await envelope<{ repositories: Array<{ repoId: string }> }>(
    await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  // A bare temporary directory holds no repository of its own. An ancestor
  // checkout, if the platform's temp directory happens to sit inside one, is
  // reported rather than suppressed — so the assertion is that nothing at or
  // below the workspace was found.
  for (const entry of result.value.repositories) {
    assert.ok(
      entry.repoId.startsWith('..'),
      `${entry.repoId} is inside the workspace, which holds no repository`,
    )
  }
})

test('discover skips node_modules and never descends into .git', async () => {
  const root = tempDir('discover-skip')
  const nested = join(root, 'node_modules', 'pkg')
  mkdirSync(nested, { recursive: true })
  git(nested, ['init', '--quiet'])

  const { call } = await host(root)
  const result = await envelope<{ repositories: Array<{ repoId: string }> }>(
    await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  for (const entry of result.value.repositories) {
    assert.ok(
      !entry.repoId.includes('node_modules'),
      `a repository under node_modules must not be reported: ${entry.repoId}`,
    )
  }
})

test('a refresh reports staged, worktree, and untracked changes with consistent counts', async () => {
  const repo = makeRepo('status-mixed')
  write(repo, 'staged.txt', 'one\n')
  write(repo, 'modified.txt', 'one\n')
  write(repo, 'both.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])

  write(repo, 'staged.txt', 'two\n')
  git(repo, ['add', 'staged.txt'])
  write(repo, 'modified.txt', 'two\n')
  write(repo, 'both.txt', 'two\n')
  git(repo, ['add', 'both.txt'])
  write(repo, 'both.txt', 'three\n')
  write(repo, 'untracked.txt', 'new\n')

  const { call } = await host(repo)
  const result = await envelope<{
    changes: Array<{ path: string; area: string; status: string }>
    counts: { staged: number; worktree: number; untracked: number; conflicted: number }
    hasStagedChanges: boolean
    branch?: string
  }>(await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }))

  assert.equal(result.ok, true)
  if (!result.ok) return
  const value = result.value

  assert.deepEqual(value.counts, { staged: 2, worktree: 2, untracked: 1, conflicted: 0 })
  assert.equal(value.hasStagedChanges, true)
  assert.equal(value.branch, 'main')

  // The file staged and then modified again must appear on both sides.
  const both = value.changes.filter((entry) => entry.path === 'both.txt')
  assert.deepEqual(
    both.map((entry) => entry.area).sort(),
    ['staged', 'worktree'],
    'a path changed on both sides must produce two entries',
  )
  assert.ok(
    value.changes.some((entry) => entry.path === 'untracked.txt' && entry.status === 'untracked'),
  )
})

test('a refresh reports a rename with its original path', async () => {
  const repo = makeRepo('status-rename')
  write(repo, 'original.txt', 'content that is long enough to be detected as a rename\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])
  git(repo, ['mv', 'original.txt', 'renamed.txt'])

  const { call } = await host(repo)
  const result = await envelope<{
    changes: Array<{ path: string; area: string; status: string; from?: string }>
  }>(await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }))

  assert.equal(result.ok, true)
  if (!result.ok) return
  const rename = result.value.changes.find((entry) => entry.status === 'renamed')
  assert.ok(rename, `expected a rename, got ${JSON.stringify(result.value.changes)}`)
  assert.equal(rename.path, 'renamed.txt')
  assert.equal(rename.from, 'original.txt')
  assert.equal(rename.area, 'staged')
})

test('a refresh handles paths containing spaces and non-ASCII characters', async () => {
  const repo = makeRepo('status-odd-paths')
  write(repo, 'a file with spaces.txt', 'one\n')
  write(repo, '中文/文件.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])
  write(repo, 'a file with spaces.txt', 'two\n')
  write(repo, '中文/文件.txt', 'two\n')

  const { call } = await host(repo)
  const result = await envelope<{ changes: Array<{ path: string; status: string }> }>(
    await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(
    result.value.changes.map((entry) => entry.path).sort(),
    ['a file with spaces.txt', '中文/文件.txt'],
  )
})

test('a refresh on an unborn branch reports it as unborn rather than failing', async () => {
  const repo = makeRepo('status-unborn')
  write(repo, 'first.txt', 'one\n')
  git(repo, ['add', 'first.txt'])

  const { call } = await host(repo)
  const result = await envelope<{
    unborn?: boolean
    branch?: string
    detached?: boolean
    counts: { staged: number }
  }>(await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }))

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.unborn, true)
  // An unborn branch keeps its name: git reports it, and the user who just ran
  // `git init` expects to see the branch they are on. `unborn` is the separate
  // fact that the branch has no commits yet.
  assert.equal(result.value.branch, 'main')
  assert.equal(result.value.detached, undefined)
  assert.equal(result.value.counts.staged, 1)
})

test('a refresh on a detached HEAD reports detached and no branch', async () => {
  const repo = makeRepo('status-detached')
  write(repo, 'a.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])
  git(repo, ['checkout', '--quiet', '--detach', 'HEAD'])

  const { call } = await host(repo)
  const result = await envelope<{ detached?: boolean; branch?: string }>(
    await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.detached, true)
  assert.equal(result.value.branch, undefined, 'a detached HEAD has no branch name')
})

test('a refresh on a branch with no upstream succeeds', async () => {
  const repo = makeRepo('status-no-upstream')
  write(repo, 'a.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])

  const { call } = await host(repo)
  const result = await envelope<{ branch?: string; changes: unknown[] }>(
    await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.branch, 'main')
  assert.deepEqual(result.value.changes, [])
})

test('a refresh reports a merge conflict without counting it as a worktree change', async () => {
  const repo = makeRepo('status-conflict')
  write(repo, 'c.txt', 'base\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'base'])
  git(repo, ['checkout', '--quiet', '-b', 'side'])
  write(repo, 'c.txt', 'side\n')
  git(repo, ['commit', '--quiet', '-am', 'side'])
  git(repo, ['checkout', '--quiet', 'main'])
  write(repo, 'c.txt', 'main\n')
  git(repo, ['commit', '--quiet', '-am', 'main'])
  try {
    git(repo, ['merge', 'side'])
  } catch {
    // The merge is expected to conflict and exit non-zero.
  }

  const { call } = await host(repo)
  const result = await envelope<{
    changes: Array<{ path: string; status: string; area: string }>
    counts: { staged: number; worktree: number; untracked: number; conflicted: number }
  }>(await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }))

  assert.equal(result.ok, true)
  if (!result.ok) return
  const conflict = result.value.changes.find((entry) => entry.status === 'conflicted')
  assert.ok(conflict, `expected a conflict, got ${JSON.stringify(result.value.changes)}`)
  assert.equal(conflict.path, 'c.txt')
  assert.equal(result.value.counts.conflicted, 1)
})

test('every route is registered as a POST on the contract path', async () => {
  const repo = makeRepo('routes')
  const { routes, effects } = await host(repo)
  assert.deepEqual(
    routes.map((route) => route.path).sort(),
    Object.values(GIT_SCM_ROUTES).sort(),
    'exactly the contract routes must be registered',
  )
  for (const route of routes) {
    assert.deepEqual([...route.methods], ['POST'], `${route.path} must be POST-only`)
    assert.equal(route.requestBody, 'buffered', `${route.path} must take a buffered body`)
  }
  assert.equal(effects.length, Object.keys(GIT_SCM_ROUTES).length, 'every registration must be bound to an effect so it is disposable')
})

test('an unknown repository identity is refused rather than treated as a path', async () => {
  const repo = makeRepo('unknown-repo')
  const { call } = await host(repo)
  const result = await envelope(await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '../..' }))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/repository-unavailable')
})

test('a workspace with no repository of its own refuses a repository it does not own', async () => {
  const bare = tempDir('no-repo')
  const { call } = await host(bare)
  const result = await envelope(await call(GIT_SCM_ROUTES.refresh, { sessionId: 's1', repoId: '.' }))
  assert.equal(result.ok, false, 'a bare directory holds no repository to refresh')
  if (result.ok) return
  // Which of the two codes comes back depends on whether the platform's temp
  // directory happens to sit inside some ancestor checkout: with none, there is
  // no repository at all; with one, `.` is simply not an identity it owns.
  // Both are correct, and both are specific — neither is `internal`.
  assert.ok(
    result.code === 'git-scm/no-repository' || result.code === 'git-scm/repository-unavailable',
    `unexpected code ${result.code}`,
  )
})
