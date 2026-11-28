/**
 * Integration tests for the init route against **real git**.
 *
 * Init is the one route that acts on a workspace with no repository at all, so
 * the properties worth pinning are the two that distinguish it from clone: it
 * creates the repository *where the workspace already is* (so the new identity
 * is `.`), and it refuses a workspace that already belongs to a repository —
 * including the case where the workspace is a subdirectory of an outer
 * checkout, which a bare `git init` would happily "succeed" at.
 * @module @local/dsh-git-scm/test/host/init
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join, sep } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, tempDir, write } from './helpers.js'

after(cleanup)

/** A context wired to real git and the plugin's routes. */
async function host(workspaceRoot: string): Promise<{
  call: ReturnType<typeof makeContext>['call']
  commands: ReturnType<typeof makeSubprocess>['commands']
}> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider, commands } = makeSubprocess()
  const context = makeContext({ cwd: workspaceRoot, subprocess: provider })
  registerGitScmRoutes(context.ctx, {})
  return { call: context.call, commands }
}

/** The shape the init route answers with. */
interface InitValue {
  applied: boolean
  path: string
  repositories: readonly {
    repoId: string
    branch?: string
    unborn?: boolean
    changes: readonly { path: string; status: string }[]
  }[]
  scanTruncated: boolean
  workspaceRoot: string
}

test('init creates a repository at the workspace root and returns it', async () => {
  const dir = tempDir('init-empty')
  // A file that predates the repository, so the snapshot taken after init has
  // something to report and "nothing was staged or committed" is observable.
  write(dir, 'notes.txt', 'scratch\n')
  const { call } = await host(dir)

  const result = await envelope<InitValue>(await call(GIT_SCM_ROUTES.init, { sessionId: 's1' }))

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  // The repository root IS the workspace, so its identity is '.'.
  assert.equal(result.value.path, dir)
  assert.equal(result.value.workspaceRoot, dir)
  assert.deepEqual(
    result.value.repositories.map((repository) => repository.repoId),
    ['.'],
  )
  // The disk must actually carry a repository, not just a claim in the envelope.
  assert.equal(existsSync(join(dir, '.git')), true, 'git init must have created .git')
  assert.equal(git(dir, ['rev-parse', '--is-inside-work-tree']).trim(), 'true')
  // The pre-existing file is untracked, which is what "initialized, not
  // committed" looks like from the panel's side.
  const repository = result.value.repositories[0]
  assert.ok(repository)
  assert.ok(
    repository.changes.some((change) => change.path === 'notes.txt' && change.status === 'untracked'),
    JSON.stringify(repository.changes),
  )
})

test('init leaves the repository unborn: no commit is created', async () => {
  const dir = tempDir('init-unborn')
  const { call } = await host(dir)

  const result = await envelope<InitValue>(await call(GIT_SCM_ROUTES.init, { sessionId: 's1' }))
  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return

  // HEAD names a branch that has no commit, which is git's own definition of
  // an unborn branch, and the snapshot must say so rather than reporting a
  // branch as if it held history.
  assert.equal(result.value.repositories[0]?.unborn, true)
  assert.throws(
    () => git(dir, ['log', '--oneline']),
    /does not have any commits|unknown revision|bad default revision/i,
    'git log must fail on an unborn branch',
  )
  assert.throws(
    () => git(dir, ['rev-parse', '--verify', 'HEAD']),
    /Needed a single revision|unknown revision/i,
    'HEAD must not resolve to a commit',
  )
})

test('init refuses a workspace that is already a repository root', async () => {
  const repo = makeRepo('init-existing')
  const { call } = await host(repo)

  const result = await envelope(await call(GIT_SCM_ROUTES.init, { sessionId: 's1' }))

  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/init-refused')
  assert.match(result.message, /already belongs to a git repository/)
})

test('init refuses a workspace that is a subdirectory of an outer repository', async () => {
  // The case a bare `git init` would get wrong: it succeeds inside an existing
  // repository and re-initializes it. The Session workspace is the *inner*
  // directory, so only the upward `rev-parse` pre-check can see the outer
  // repository.
  const outer = makeRepo('init-ancestor')
  const inner = join(outer, 'packages', 'inner')
  mkdirSync(inner, { recursive: true })
  assert.equal(existsSync(join(inner, '.git')), false, 'the inner directory starts with no repository of its own')

  const { call } = await host(inner)
  const result = await envelope(await call(GIT_SCM_ROUTES.init, { sessionId: 's1' }))

  assert.equal(result.ok, false, JSON.stringify(result))
  if (result.ok) return
  assert.equal(result.code, 'git-scm/init-refused')
  // The message names the repository that claimed the workspace, which is the
  // outer root and not the workspace itself.
  assert.match(result.message, /already belongs to a git repository at/)
  // `git rev-parse --show-toplevel` answers with forward slashes on every
  // platform, while `join` produced a platform-separated path here.
  const outerPosix = outer.split(sep).join('/')
  assert.ok(
    result.message.includes(outerPosix),
    `the refusal must name the outer repository root: ${result.message}`,
  )
  // And nothing was created in the inner directory.
  assert.equal(existsSync(join(inner, '.git')), false, 'a refused init must not leave a .git behind')
})

test('init refuses an unknown Session', async () => {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider } = makeSubprocess()
  const context = makeContext({ cwd: tempDir('init-no-session'), subprocess: provider, unknownSession: true })
  registerGitScmRoutes(context.ctx, {})

  const result = await envelope(await context.call(GIT_SCM_ROUTES.init, { sessionId: 'missing' }))

  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/session-unavailable')
})

test('init refuses a request with no sessionId as an invalid request', async () => {
  const { call } = await host(tempDir('init-bad-body'))
  const result = await envelope(await call(GIT_SCM_ROUTES.init, {}))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/invalid-request')
})
