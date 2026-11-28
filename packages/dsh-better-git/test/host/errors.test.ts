/**
 * Tests for the Host's failure classification and route plumbing.
 *
 * The contract defines a finite set of codes because the client localizes each
 * one differently, so "which code comes back" is a real behaviour worth pinning
 * — and unlike a git failure, these paths are deterministic and need no
 * repository.
 * @module @local/dsh-git-scm/test/host/errors
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, tempDir, write } from './helpers.js'

after(cleanup)

/** Register the routes against a stand-in context. */
async function register(options: Parameters<typeof makeContext>[0]): Promise<ReturnType<typeof makeContext>> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const context = makeContext(options)
  registerGitScmRoutes(context.ctx, {})
  return context
}

test('a missing subprocess service is git-unavailable, not internal', async () => {
  const repo = makeRepo('err-no-subprocess')
  // The workspace resolves, so the failure can only come from the missing
  // service — which the contract has a specific code for.
  const { call } = await register({ cwd: repo })
  const result = await envelope(await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/git-unavailable')
})

test('a git executable that cannot be resolved is git-unavailable', async () => {
  const repo = makeRepo('err-no-git')
  // An empty path makes the provider reject, which is how a machine without
  // git behaves.
  const { provider } = makeSubprocess('')
  const { call } = await register({ cwd: repo, subprocess: provider })
  const result = await envelope(await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/git-unavailable')
})

test('an unknown Session is session-unavailable', async () => {
  const { provider } = makeSubprocess()
  const { call } = await register({ cwd: tempDir('err-session'), subprocess: provider, unknownSession: true })
  const result = await envelope(await call(GIT_SCM_ROUTES.discover, { sessionId: 'missing' }))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/session-unavailable')
})

test('a Session with no working directory is session-unavailable', async () => {
  const { provider } = makeSubprocess()
  const { call } = await register({ cwd: undefined, subprocess: provider })
  const result = await envelope(await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/session-unavailable')
})

test('a missing sessionId is an invalid request', async () => {
  const { provider } = makeSubprocess()
  const { call } = await register({ cwd: tempDir('err-no-session'), subprocess: provider })
  for (const body of [{}, { sessionId: '' }, { sessionId: 42 }]) {
    const result = await envelope(await call(GIT_SCM_ROUTES.discover, body))
    assert.equal(result.ok, false, JSON.stringify(body))
    if (result.ok) continue
    assert.equal(result.code, 'git-scm/invalid-request', JSON.stringify(body))
  }
})

test('a body that is not a JSON object is an invalid request, not an internal error', async () => {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider } = makeSubprocess()
  const context = makeContext({ cwd: tempDir('err-json'), subprocess: provider })
  registerGitScmRoutes(context.ctx, {})

  const bodies = ['', 'not json', '[1,2,3]', '"a string"', 'null', '42']
  for (const body of bodies) {
    const result = await envelope(await context.callRaw(GIT_SCM_ROUTES.refresh, body))
    assert.equal(result.ok, false, `body ${JSON.stringify(body)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, 'git-scm/invalid-request', `body ${JSON.stringify(body)}`)
  }
})

test('registering without a connection service fails loudly at load time', async () => {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider } = makeSubprocess()
  const context = makeContext({ cwd: tempDir('err-conn'), subprocess: provider, withoutConnection: true })
  assert.throws(
    () => registerGitScmRoutes(context.ctx, {}),
    /connection/,
    'a Host with no Connection cannot serve routes, and must not load silently',
  )
})

test('every registration is disposable and unloading releases every route', async () => {
  const repo = makeRepo('err-dispose')
  const context = await register({ cwd: repo, subprocess: makeSubprocess().provider })
  assert.equal(context.live(), Object.keys(GIT_SCM_ROUTES).length, 'every contract route must be registered')
  await context.dispose()
  assert.equal(context.live(), 0, 'unloading must remove every route')
})

test('registering the same routes twice throws, which is why they are disposed', async () => {
  const repo = makeRepo('err-duplicate')
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider } = makeSubprocess()
  const context = makeContext({ cwd: repo, subprocess: provider })
  registerGitScmRoutes(context.ctx, {})
  assert.throws(
    () => registerGitScmRoutes(context.ctx, {}),
    /already registered/,
    'Connection refuses a duplicate path, so a leaked route breaks the next load',
  )
})

test('a config maxDiffBytes is clamped to the contract ceiling', async () => {
  const { GitScmHost } = await import('#lib/host/service.js')
  const { GIT_SCM_MAX_DIFF_BYTES } = await import('#lib/shared/index.js')
  const { provider } = makeSubprocess()
  const context = makeContext({ cwd: tempDir('err-clamp'), subprocess: provider })

  const huge = new GitScmHost(context.ctx, { maxDiffBytes: GIT_SCM_MAX_DIFF_BYTES * 4 })
  assert.equal(huge.diffByteLimit, GIT_SCM_MAX_DIFF_BYTES, 'the ceiling may not be raised')

  const tiny = new GitScmHost(context.ctx, { maxDiffBytes: 0 })
  assert.ok(tiny.diffByteLimit >= 1, 'a zero ceiling must still permit a non-empty diff')
})

test('a no-op mutation carries no detail key rather than an undefined one', async () => {
  const repo = makeRepo('err-detail')
  write(repo, 'a.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])

  const { provider } = makeSubprocess()
  const { call } = await register({ cwd: repo, subprocess: provider })
  // The path is already tracked and unmodified, so git succeeds and changes
  // nothing: `applied` is false and there is no summary line to report.
  const result = await envelope<Record<string, unknown>>(
    await call(GIT_SCM_ROUTES.stage, { sessionId: 's1', repoId: '.', paths: ['a.txt'] }),
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value['applied'], false, 'staging an unmodified path changes nothing')
  assert.ok(!('detail' in result.value), 'an absent detail must be an absent key, not undefined')
  for (const [key, value] of Object.entries(result.value)) {
    assert.notEqual(value, undefined, `field ${key} must be absent rather than undefined`)
  }
})
