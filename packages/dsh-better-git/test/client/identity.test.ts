import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { CommitBox, InitIdentityDialog } from '#lib/client/components.js'
import { en, zh } from '#lib/client/locales.js'
import { createGitScmStore, identityChoiceIsCurrent, identityScopeKey } from '#lib/client/store.js'
import { GIT_SCM_ROUTES as routes, type GitRepositorySnapshot } from '#lib/shared/index.js'

const identity = { name: 'Example Writer', email: 'writer@example.invalid' }
const profile = { id: 'entry-1', ...identity }
const library = { profiles: [profile], revision: 'r1', canManage: true }
const preview = { ...library, defaultIdentity: { name: 'Local Author', email: 'local@example.invalid' } }
const root = '/test-workspace'
const repo: GitRepositorySnapshot = {
  repoId: '.', name: 'test-workspace', hasStagedChanges: true,
  counts: { staged: 1, worktree: 0, conflicted: 0, untracked: 0 },
  changes: [{ path: 'file.txt', area: 'staged', status: 'added' }],
}
const remoteRepo: GitRepositorySnapshot = { ...repo, repoId: 'other', name: 'Other' }
const ok = (value: unknown): Response => Response.json({ ok: true, value })
const wait = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
function harness(repositories: readonly GitRepositorySnapshot[] = [repo], answer?: (path: string, body: Record<string, unknown>) => Response | Promise<Response>) {
  const requests: { path: string; body: Record<string, unknown> }[] = []
  const discoverValue = { repositories, scanTruncated: false, workspaceRoot: root }
  const store = createGitScmStore({ sessionId: 's', fetcher: async (input, init) => {
    const path = '/' + input
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    requests.push({ path, body })
    if (path === routes.discover) return ok(discoverValue)
    if (path === routes.refresh) return ok({ repository: repo })
    if (answer === undefined) throw new Error('Unexpected route ' + path)
    return answer(path, body)
  } })
  store.start()
  return { store, requests, state: () => store.getSnapshot() }
}

const selection = { identityId: profile.id, libraryRevision: library.revision }

test('selection is per repository, remains after a failed commit, and resets after success', async (t) => {
  let fail = true
  const { store, requests, state } = harness([repo, remoteRepo], (path, body) => {
    if (path === routes.identity) return ok(preview)
    if (path === routes.commitWithIdentity && fail) return new Response('Older Host', { status: 404 })
    if (path === routes.commit || path === routes.commitWithIdentity) return ok({ applied: true, repository: body['repoId'] === '.' ? repo : remoteRepo })
    throw new Error('Unexpected route ' + path)
  })
  t.after(store.dispose)
  await wait()
  assert.equal(identityChoiceIsCurrent(state(), 'constructor'), true, 'prototype keys must not become selected identities')
  store.loadIdentities('.')
  await wait()
  store.selectIdentity('.', selection)
  store.setDraft('.', 'Title')
  store.setBody('.', 'Body')
  store.commit('.')
  await wait()
  assert.deepEqual(requests.at(-1), { path: routes.commitWithIdentity, body: { sessionId: 's', repoId: '.', message: 'Title\n\nBody', ...selection } })
  assert.equal(requests.some(({ path }) => path === routes.commit), false, 'never silently downgrade')
  assert.equal(store.draftOf('.'), 'Title')
  assert.equal(store.bodyOf('.'), 'Body')
  assert.equal(state().identityChoices[identityScopeKey('.')]?.identityId, profile.id)
  store.setDraft(remoteRepo.repoId, 'Default other repository')
  store.commit(remoteRepo.repoId)
  await wait()
  assert.equal(requests.at(-1)?.path, routes.commit)
  assert.equal(state().identityChoices[identityScopeKey('.')]?.identityId, profile.id)

  fail = false
  store.commit('.')
  await wait()
  assert.equal(requests.at(-1)?.path, routes.commitWithIdentity)
  assert.equal(state().identityChoices[identityScopeKey('.')], undefined)
  assert.equal(store.draftOf('.'), '')
  assert.equal(store.bodyOf('.'), '')
  store.setDraft('.', 'Next uses default')
  store.commit('.')
  await wait()
  assert.equal(requests.at(-1)?.path, routes.commit)
})

test('a raced library edit refreshes but does not replace the chosen identity or send another commit', async (t) => {
  let changed = false
  const { store, requests, state } = harness([repo], (path) => {
    if (path === routes.identity) return ok(changed ? { ...preview, profiles: [], revision: 'r2' } : preview)
    if (path === routes.commitWithIdentity) {
      changed = true
      return Response.json({ ok: false, code: 'git-scm/identity-conflict', message: 'changed' })
    }
    throw new Error('Unexpected route ' + path)
  })
  t.after(store.dispose)
  await wait()
  store.loadIdentities('.')
  await wait()
  store.selectIdentity('.', selection)
  store.setDraft('.', 'Preserved')
  store.commit('.')
  await wait()
  assert.equal(state().identityLibrary?.revision, 'r2')
  assert.equal(state().identityChoices[identityScopeKey('.')]?.email, profile.email)
  const length = requests.length
  store.commit('.')
  await wait()
  assert.equal(requests.length, length)
  const html = renderToString(createElement(CommitBox, {
    store, t: (key) => zh[key], snapshot: repo, draft: store.draftOf('.'), busy: false, onDraft: () => {}, onCommit: () => {},
  }))
  assert.match(html, /所选身份需要重新确认/)
  assert.match(html, new RegExp('disabled=""[^>]*>提交</button>'))
  assert.equal(store.draftOf('.'), 'Preserved')
})

test('initialization preview is read-only; a partial write offers only a default-identity retry', async (t) => {
  const { store, requests, state } = harness([], (path, body) => {
    if (path === routes.identity && body['action'] === 'read') return ok(preview)
    if (path === routes.identity && body['action'] === 'set-default') return ok({ identitySaved: true, defaultIdentity: identity })
    if (path === routes.initWithIdentity) return ok({ applied: true, path: root, workspaceRoot: root,
      identitySaved: false, scanTruncated: false, repositories: [{ ...repo, unborn: true }] })
    throw new Error('Unexpected route ' + path)
  })
  t.after(store.dispose)
  await wait()
  store.loadIdentities()
  await wait()
  const html = renderToString(createElement(InitIdentityDialog, { t: (key) => en[key], store, onCancel: () => {} }))
  assert.match(html, /Confirm Git identity/)
  assert.match(html, /value="Local Author"/)
  assert.match(html, /value="local@example.invalid"/)
  assert.match(html, /Initialize without setting identity/)
  assert.match(html, /Cancel/)
  assert.deepEqual(requests.map(({ path }) => path), [routes.discover, routes.identity])
  store.initRepository(identity)
  await wait()
  assert.deepEqual(requests.at(-1), { path: routes.initWithIdentity, body: { sessionId: 's', identity } })
  assert.deepEqual(state().identityRecovery, { repoId: '.', identity })
  store.retryDefaultIdentity('.')
  await wait()
  assert.ok(requests.some(({ path, body }) => path === routes.identity && body['action'] === 'set-default' && body['repoId'] === '.'))
  assert.equal(state().identityRecovery, null)
  assert.equal(requests.filter(({ path }) => path === routes.initWithIdentity).length, 1)
})

test('an unsupported Host still allows explicitly skipping identity during initialization', async (t) => {
  const { store, requests, state } = harness([], (path) => {
    if (path === routes.identity) return new Response(null, { status: 404 })
    if (path === routes.init) return ok({ applied: true, path: root, workspaceRoot: root, scanTruncated: false, repositories: [repo] })
    throw new Error('Unexpected route ' + path)
  })
  t.after(store.dispose)
  await wait()
  store.loadIdentities()
  await wait()
  const html = renderToString(createElement(InitIdentityDialog, { t: (key) => en[key], store, onCancel: () => {} }))
  assert.match(html, /This Host does not support/)
  assert.doesNotMatch(html, /Confirm and initialize/)
  store.initRepository()
  await wait()
  assert.deepEqual(requests.at(-1), { path: routes.init, body: { sessionId: 's' } })
  assert.equal(state().repositories.length, 1)
})

test('late identity reads do not roll back a newer library save', async (t) => {
  let reply: ((response: Response) => void) | undefined
  const { store, state } = harness([repo, remoteRepo], (path, body) => {
    if (path === routes.identity && body['action'] === 'read') return body['repoId'] === remoteRepo.repoId
      ? new Promise<Response>((resolve) => { reply = resolve }) : ok(preview)
    if (path === routes.identity && body['action'] === 'delete') return ok({ ...library, profiles: [], revision: 'r2' })
    throw new Error('Unexpected route ' + path)
  })
  t.after(store.dispose)
  await wait()
  store.loadIdentities('.')
  await wait()
  store.loadIdentities(remoteRepo.repoId)
  assert.equal(await store.editIdentityLibrary({ action: 'delete', id: profile.id }, library.revision, '.'), true)
  assert.ok(reply)
  reply(ok(preview))
  await wait()
  assert.equal(state().identityLibrary?.revision, 'r2')
  assert.deepEqual(state().identityLibrary?.profiles, [])
})
