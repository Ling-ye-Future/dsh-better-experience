/**
 * Regression tests for Session workspace resolution.
 *
 * These pin the bug that broke the sidebar in a real Host: the plugin resolved a
 * Session's working directory through a `sessionController.inspect()` call that
 * does not exist on the shipped `SessionController`, so a "does this method
 * exist" guard tripped on **every** request and every route answered
 * `git-scm/session-unavailable`. The real contract — verified against Host
 * 0.2.2-rc.1 — is the live `sessions` store's `header.cwd`, falling back to
 * `sessionPersistence.stat()` for a cold Session.
 *
 * So the first test here deliberately asserts the old service is **absent** from
 * the context: if a future revision reintroduces a dependency on it, this fails
 * rather than silently passing because a stub happened to be present.
 * @module @local/dsh-git-scm/test/host/workspace-resolution
 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import { cleanup, envelope, makeContext, makeSubprocess, tempDir } from './helpers.js'

after(cleanup)

/** Register the routes against a stand-in context. */
async function register(
  options: Parameters<typeof makeContext>[0],
): Promise<{ context: ReturnType<typeof makeContext>; call: ReturnType<typeof makeContext>['call'] }> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const context = makeContext(options)
  registerGitScmRoutes(context.ctx, {})
  return { context, call: context.call }
}

test('a live Session resolves its workspace while no sessionController service exists', async () => {
  const workspace = tempDir('ws-live')
  const { provider } = makeSubprocess()
  const { context, call } = await register({ cwd: workspace, subprocess: provider })

  // The heart of the regression: the old contract must not be reachable at all,
  // by property or by the reflective lookup the Host service view falls back to.
  const direct = context.ctx as unknown as Record<string, unknown>
  assert.equal('sessionController' in direct, false, 'the context must expose no sessionController property')
  const reflective = (context.ctx as unknown as { get(name: string): unknown }).get
  assert.equal(reflective.call(context.ctx, 'sessionController'), undefined, 'no service named sessionController may resolve')

  const result = await envelope<{ workspaceRoot: string }>(
    await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }),
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.workspaceRoot, resolve(workspace), 'the live header cwd is the workspace')
})

test('a cold Session resolves through sessionPersistence.stat()', async () => {
  const workspace = tempDir('ws-cold')
  const { provider } = makeSubprocess()
  const { call } = await register({ cwd: workspace, subprocess: provider, cold: true })

  const result = await envelope<{ workspaceRoot: string }>(
    await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }),
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  // The live store answered nothing, so this path can only be the stored header.
  assert.equal(result.value.workspaceRoot, resolve(workspace), 'the persisted header cwd is the workspace')
})

test('no persistence and no live Session is session-unavailable, not a crash', async () => {
  const { provider } = makeSubprocess()
  const { call } = await register({
    cwd: tempDir('ws-no-persistence'),
    subprocess: provider,
    cold: true,
    withoutSessionPersistence: true,
  })

  const result = await envelope(await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }))
  assert.equal(result.ok, false, JSON.stringify(result))
  if (result.ok) return
  assert.equal(result.code, 'git-scm/session-unavailable')
})

test('a failing stat() is session-unavailable carrying the original error text', async () => {
  const { provider } = makeSubprocess()
  const { call } = await register({
    cwd: tempDir('ws-stat-throws'),
    subprocess: provider,
    cold: true,
    statThrows: new Error('persistence exploded'),
  })

  const result = await envelope(await call(GIT_SCM_ROUTES.discover, { sessionId: 's1' }))
  assert.equal(result.ok, false, JSON.stringify(result))
  if (result.ok) return
  assert.equal(result.code, 'git-scm/session-unavailable')
  assert.ok(
    (result as { detail?: string }).detail?.includes('persistence exploded') === true,
    `the provider's own diagnostic must survive: ${JSON.stringify(result)}`,
  )
})
