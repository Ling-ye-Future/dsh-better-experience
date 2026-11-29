import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { CommitBox } from '#lib/client/components.js'
import { createGitScmStore } from '#lib/client/store.js'
import { en, zh } from '#lib/client/locales.js'
import type { GitScmFetch } from '#lib/client/http.js'
import type { GitRepositorySnapshot } from '#lib/shared/index.js'

const snapshot: GitRepositorySnapshot = { repoId: '.', name: 'repo', changes: [{ path: 'new.txt', area: 'worktree', status: 'untracked' }], counts: { staged: 0, worktree: 0, untracked: 1, conflicted: 0 }, hasStagedChanges: false }
const tick = async (): Promise<void> => { await new Promise<void>((resolve) => setImmediate(resolve)); await new Promise<void>((resolve) => setImmediate(resolve)) }
function harness() {
  const requests: { path: string; body: Record<string, unknown>; signal: AbortSignal; reply: (value: unknown) => void }[] = []
  let failCommit = false
  const fetcher: GitScmFetch = async (path, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    if (path.endsWith('git.discover')) return Response.json({ ok: true, value: { repositories: [snapshot], scanTruncated: false, workspaceRoot: '/repo' } })
    if (path.endsWith('git.generate-commit-message')) return new Promise<Response>((resolve) => {
      // Deliberately ignore abort: a late transport response must still be refused.
      requests.push({ path, body, signal: init.signal as AbortSignal, reply: (value) => resolve(Response.json(value)) })
    })
    if (path.endsWith('git.commit') || path.endsWith('git.stage')) {
      requests.push({ path, body, signal: init.signal as AbortSignal, reply: () => {} })
      return Response.json(failCommit ? { ok: false, code: 'git-scm/git-failed', message: 'failed' } : { ok: true, value: { applied: true, repository: snapshot } })
    }
    throw new Error(`Unexpected route ${path}`)
  }
  const store = createGitScmStore({ sessionId: 's', fetcher })
  store.start()
  return { store, requests, fail: () => { failCommit = true } }
}
const suggestion = { title: 'Generated title', body: 'First paragraph\n\nSecond paragraph', truncated: false }

test('commit body preserves paragraphs, trims edges and clears only on success', async (t) => {
  const h = harness(); t.after(() => h.store.dispose()); await tick()
  for (const body of ['', '   ', ' First\n\nSecond \n']) {
    h.store.setDraft('.', ' title '); h.store.setBody('.', body); h.store.commit('.'); await tick()
    assert.equal(h.requests.at(-1)?.body['message'], body.trim() ? 'title\n\n' + body.trim() : ' title ')
    assert.equal(h.store.draftOf('.'), ''); assert.equal(h.store.bodyOf('.'), '')
  }
  h.store.setBody('.', 'Body only'); const count = h.requests.length; h.store.commit('.')
  assert.equal(h.requests.length, count); assert.equal(h.store.bodyOf('.'), 'Body only')
  h.store.setDraft('.', 'Keep title'); h.fail(); h.store.commit('.'); await tick()
  assert.equal(h.store.draftOf('.'), 'Keep title'); assert.equal(h.store.bodyOf('.'), 'Body only')
})

test('AI supports unstaged changes and fills empty fields with the requested language', async (t) => {
  const h = harness(); t.after(() => h.store.dispose()); await tick()
  h.store.generateCommitMessage('.', 'zh'); h.store.generateCommitMessage('.', 'en')
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0]?.body['language'], 'zh')
  h.requests[0]?.reply({ ok: true, value: suggestion }); await tick()
  assert.equal(h.store.draftOf('.'), suggestion.title); assert.equal(h.store.bodyOf('.'), suggestion.body)
  assert.equal(h.store.getSnapshot().commitGenerations['.']?.phase, 'ready')
})

test('AI uses latest edits for confirmation, cancel keeps them, accept replaces both', async (t) => {
  const h = harness(); t.after(() => h.store.dispose()); await tick()
  h.store.generateCommitMessage('.', 'en'); h.store.setDraft('.', 'Typed while loading'); h.store.setBody('.', 'My body')
  h.requests[0]?.reply({ ok: true, value: suggestion }); await tick()
  assert.equal(h.store.getSnapshot().commitGenerations['.']?.phase, 'confirm')
  assert.equal(h.store.draftOf('.'), 'Typed while loading')
  h.store.cancelCommitGeneration('.'); assert.equal(h.store.bodyOf('.'), 'My body')
  h.store.generateCommitMessage('.', 'en'); h.requests[1]?.reply({ ok: true, value: suggestion }); await tick()
  h.store.setBody('.', 'New edit cancels old confirmation'); h.store.acceptCommitGeneration('.')
  assert.equal(h.store.bodyOf('.'), 'New edit cancels old confirmation')
  h.store.generateCommitMessage('.', 'en'); h.requests[2]?.reply({ ok: true, value: suggestion }); await tick()
  h.store.acceptCommitGeneration('.')
  assert.equal(h.store.draftOf('.'), suggestion.title); assert.equal(h.store.bodyOf('.'), suggestion.body)
})

test('AI failure and invalid response preserve drafts', async (t) => {
  const h = harness(); t.after(() => h.store.dispose()); await tick(); h.store.setDraft('.', 'Original')
  for (const response of [{ ok: false, code: 'git-scm/ai-failed', message: 'failed' }, { ok: true, value: { title: 'bad\ntitle', body: '', truncated: false } }]) {
    h.store.generateCommitMessage('.', 'en'); h.requests.at(-1)?.reply(response); await tick()
    assert.equal(h.store.draftOf('.'), 'Original'); assert.equal(h.store.getSnapshot().commitGenerations['.']?.phase, 'failed')
  }
})

for (const action of ['cancel', 'abort', 'switch', 'mutation', 'commit', 'dispose'] as const) {
  test(`AI late response is ignored after ${action}`, async (t) => {
    const h = harness(); t.after(() => h.store.dispose()); await tick(); h.store.setDraft('.', 'Original')
    h.store.generateCommitMessage('.', 'en'); const req = h.requests[0]; assert.ok(req)
    if (action === 'cancel') h.store.cancelCommitGeneration('.')
    if (action === 'abort') h.store.abort()
    if (action === 'switch') h.store.selectRepository(null)
    if (action === 'mutation') h.store.stage('.', ['new.txt'])
    if (action === 'commit') h.store.commit('.')
    if (action === 'dispose') h.store.dispose()
    req.reply({ ok: true, value: suggestion }); await tick()
    assert.equal(req.signal.aborted, true)
    assert.notEqual(h.store.draftOf('.'), suggestion.title)
    assert.equal(h.store.getSnapshot().commitGenerations['.'], undefined)
  })
}

test('draft bodies and AI requests are repository/session scoped; empty repository does not generate', async (t) => {
  const h = harness(); const other = harness(); t.after(() => { h.store.dispose(); other.store.dispose() }); await tick()
  h.store.setBody('.', 'One'); h.store.setBody('other', 'Two')
  assert.equal(h.store.bodyOf('.'), 'One'); assert.equal(h.store.bodyOf('other'), 'Two'); assert.equal(other.store.bodyOf('.'), '')
  h.store.generateCommitMessage('unknown', 'en'); assert.equal(h.requests.length, 0)
})

test('commit UI renders two labelled fields, generation action and scope notice in both languages', async (t) => {
  const h = harness(); t.after(() => h.store.dispose()); await tick()
  for (const dict of [en, zh]) {
    const html = renderToString(createElement(CommitBox, { t: (key) => dict[key], store: h.store, snapshot,
      draft: '', busy: false, onDraft: () => {}, onCommit: () => {} }))
    assert.equal((html.match(/<textarea/g) ?? []).length, 2)
    assert.ok(html.includes(dict['commit.bodyLabel'])); assert.ok(html.includes(dict['commit.generate']))
    assert.ok(html.includes(dict['commit.aiNotice'].replace(/’/g, '’')))
    assert.ok(
      html.includes(dict['action.stageAllAndCommit'].replace(/&/g, '&amp;')),
      'unstaged repo offers 1-click Stage All & Commit',
    )
  }
})

test('stageAllAndCommit stages unstaged/untracked changes and commits in one click', async (t) => {
  const h = harness(); t.after(() => h.store.dispose()); await tick()
  h.store.setDraft('.', 'feat: quick commit')
  h.store.stageAllAndCommit('.')
  await tick()
  assert.equal(h.requests.length, 2)
  assert.ok(h.requests[0]?.path.endsWith('git.stage'))
  assert.deepEqual(h.requests[0]?.body['paths'], ['new.txt'])
  assert.ok(h.requests[1]?.path.endsWith('git.commit'))
  assert.equal(h.requests[1]?.body['message'], 'feat: quick commit')
  assert.equal(h.store.draftOf('.'), '')
})
