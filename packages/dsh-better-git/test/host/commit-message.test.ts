import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { registerGitScmRoutes } from '#lib/index.js'
import { commitModel, generateCommitMessage } from '#lib/host/commit-message.js'
import type { CommitGenerationSource } from '#lib/host/commit-message.js'
import { hostServices } from '#lib/host/services.js'
import type { GitLlmService } from '#lib/host/services.js'
import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, tempDir, write } from './helpers.js'
after(cleanup)
const request = { sessionId: 's', repoId: '.', language: 'zh' as const }
const output = { title: '说明变更', body: '第一段\n\n第二段' }
function model(text = JSON.stringify(output), finish = 'stop', onCall?: (options: Readonly<Record<string, unknown>>) => void): GitLlmService {
  return { async *stream(options) {
    onCall?.(options)
    yield { type: 'reasoning-delta', index: 0, text: 'not user content' }
    yield { type: 'text-delta', index: 1, text }
    yield { type: 'block-end', index: 1, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: finish } }
  } }
}
function setup(repo: string, llm: GitLlmService | undefined = model(), events: { type: string; data: unknown }[] = []) {
  const subprocess = makeSubprocess()
  const context = makeContext({ cwd: repo, subprocess: subprocess.provider })
  Object.assign(context.ctx, { llm, sessions: { get: () => ({ header: { id: 's', cwd: repo }, snapshotEvents: () => events }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'default-account', model: 'default-model' }) } })
  registerGitScmRoutes(context.ctx)
  return { context, services: hostServices(context.ctx), commands: subprocess.commands }
}

test('AI route describes staged, unstaged and untracked changes without modifying index', async () => {
  const repo = makeRepo('ai-all')
  write(repo, 'tracked.txt', 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '--quiet', '-m', 'base'])
  write(repo, 'tracked.txt', 'staged-content\n'); git(repo, ['add', '.']); write(repo, 'tracked.txt', 'worktree-content\n')
  write(repo, 'new.txt', 'untracked-content\n'); write(repo, 'binary.bin', '\0binary')
  let options: Readonly<Record<string, unknown>> | undefined
  const { context } = setup(repo, model(undefined, 'stop', (value) => { options = value }))
  const before = git(repo, ['diff', '--cached'])
  const response = await envelope<{ title: string; body: string; truncated: boolean }>(await context.call(GIT_SCM_ROUTES.generateCommitMessage, request))
  assert.equal(response.ok, true); if (!response.ok) return
  assert.equal(response.value.title, output.title); assert.equal(response.value.body, output.body)
  const messages = JSON.stringify(options?.['messages'])
  for (const content of ['staged-content', 'worktree-content', 'untracked-content', 'binary.bin']) assert.ok(messages.includes(content), content)
  assert.ok(messages.includes('"binary"') || messages.includes('\\"binary\\"'))
  assert.equal(git(repo, ['diff', '--cached']), before)
  assert.ok(git(repo, ['status', '--porcelain']).includes('?? new.txt'))
  assert.ok(String(options?.['system']).includes('Simplified Chinese'))
  assert.equal(options?.['maxTokens'], 2048)
})

test('AI route works on unborn repository and reports truncation; invalid language/path is refused', async () => {
  const repo = makeRepo('ai-unborn'); write(repo, 'large.txt', 'new-content\n'.repeat(10000))
  let input = ''
  const { context } = setup(repo, model(undefined, 'stop', (options) => { input = JSON.stringify(options) }))
  const result = await envelope<{ truncated: boolean }>(await context.call(GIT_SCM_ROUTES.generateCommitMessage, request))
  assert.equal(result.ok, true); if (result.ok) assert.equal(result.value.truncated, true)
  assert.ok(input.length < 80_000)
  for (const bad of [{ ...request, language: 'xx' }, { ...request, repoId: '../outside' }]) {
    const value = await envelope(await context.call(GIT_SCM_ROUTES.generateCommitMessage, bad)); assert.equal(value.ok, false)
  }
})

test('no changes skips AI; missing AI does not stop manual commit', async () => {
  const repo = makeRepo('ai-no-changes'); let calls = 0
  const { context } = setup(repo, model(undefined, 'stop', () => { calls++ }))
  const result = await envelope(await context.call(GIT_SCM_ROUTES.generateCommitMessage, request))
  assert.equal(result.ok, false); if (!result.ok) assert.equal(result.code, 'git-scm/no-changes'); assert.equal(calls, 0)
  write(repo, 'new.txt', 'content'); git(repo, ['add', '.'])
  const missing = setup(repo); Object.assign(missing.context.ctx, { llm: undefined })
  const ai = await envelope(await missing.context.call(GIT_SCM_ROUTES.generateCommitMessage, request))
  assert.equal(ai.ok, false); if (!ai.ok) assert.equal(ai.code, 'git-scm/ai-unavailable')
  const committed = await envelope(await missing.context.call(GIT_SCM_ROUTES.commit, { ...request, message: 'Title\n\nParagraph one\n\nParagraph two' }))
  assert.equal(committed.ok, true)
  assert.equal(git(repo, ['log', '-1', '--format=%B']).trim(), 'Title\n\nParagraph one\n\nParagraph two')
})

test('model route follows pending selection and normalizes consumed adapter-default effort', async () => {
  const repo = makeRepo('ai-model')
  const header = (config: unknown, adapterDefaults = {}) => ({ type: 'request/header', data: { header: { config, adapterDefaults } } })
  const old = { provider: 'old', model: 'old', reasoningEffort: 'high' }
  const next = { provider: 'new', model: 'new', reasoningEffort: 'custom' }
  const events = [header(old, { reasoningEffort: true }), { type: 'model/selection', data: next }]
  const { services } = setup(repo, model(), events)
  assert.deepEqual(await commitModel(services, 's', new AbortController().signal), next)
  events.push(header(next, { reasoningEffort: true }))
  assert.deepEqual(await commitModel(services, 's', new AbortController().signal), { provider: 'new', model: 'new' })
  events.splice(0)
  assert.deepEqual(await commitModel(services, 's', new AbortController().signal), { provider: 'default-account', model: 'default-model' })
})

function source(root: string): CommitGenerationSource {
  return { root: async () => root, snapshot: async () => ({ repoId: '.', name: 'repo', changes: [{ path: 'file', area: 'worktree', status: 'modified' }], counts: { staged: 0, worktree: 1, untracked: 0, conflicted: 0 }, hasStagedChanges: false }),
    diff: async () => ({ path: 'file', area: 'worktree', text: '+content', binary: false, truncated: false }) }
}
for (const [text, finish] of [['not-json', 'stop'], ['{}', 'stop'], ['{"title":"bad\\ntitle","body":""}', 'stop'], [JSON.stringify(output), 'max-tokens'], [JSON.stringify(output), 'error']]) {
  test(`invalid model outcome rejected: ${text?.slice(0, 15)} / ${finish}`, async () => {
    const repo = makeRepo('ai-invalid'); const { services } = setup(repo, model(text, finish))
    await assert.rejects(generateCommitMessage(services, request, source(repo)), { code: 'git-scm/ai-failed' })
  })
}

test('tool calls and missing finish are rejected; stuck model respects deadline and caller cancel', async () => {
  const repo = makeRepo('ai-terminal')
  for (const stream of [async function* () { yield { type: 'tool-call-delta', index: 0, name: 'shell' } }, async function* () { yield { type: 'text-delta', index: 0, text: JSON.stringify(output) } }]) {
    const { services } = setup(repo, { stream })
    await assert.rejects(generateCommitMessage(services, request, source(repo)), { code: 'git-scm/ai-failed' })
  }
  const { services } = setup(repo, { async *stream() { await new Promise(() => {}); yield {} } })
  await assert.rejects(generateCommitMessage(services, request, source(repo), undefined, 15), { code: 'git-scm/timeout' })
  const caller = new AbortController(); caller.abort()
  await assert.rejects(generateCommitMessage(services, request, source(repo), caller.signal), { code: 'git-scm/timeout' })
})

test('symlink parents are omitted, never passed to the diff reader', async () => {
  const repo = makeRepo('ai-symlink'); const external = tempDir('ai-external'); mkdirSync(join(repo, 'nested'))
  symlinkSync(external, join(repo, 'nested', 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  const { services } = setup(repo)
  const base = source(repo); let reads = 0
  const result = await generateCommitMessage(services, request, { ...base, snapshot: async () => ({ ...(await base.snapshot(new AbortController().signal)), changes: [{ path: 'nested/link/secret', area: 'worktree', status: 'untracked' }] }), diff: async () => { reads++; throw new Error('must not read') } })
  assert.equal(reads, 0); assert.equal(result.truncated, true)
})
