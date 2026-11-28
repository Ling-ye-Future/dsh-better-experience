import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { COMMIT_GENERATION_LIMITS, commitModel, generateCommitMessage } from '#lib/host/commit-message.js'
import type { CommitGenerationSource } from '#lib/host/commit-message.js'
import type { HostServiceView, GitLlmService } from '#lib/host/services.js'
import { cleanup, tempDir } from './helpers.js'
after(cleanup)
const request = { sessionId: 's', repoId: '.', language: 'en' as const }
const text = JSON.stringify({ title: 'Describe changes', body: 'Summary' })
function services(llm: GitLlmService, events: { type: string; data: unknown }[] = []): HostServiceView {
  return { connection: () => undefined, subprocess: () => undefined, llm: () => llm,
    sessions: () => ({ get: () => ({ header: { id: 's' }, snapshotEvents: () => events }) }),
    sessionPersistence: () => undefined,
    agentDefaultModel: () => ({ currentSelection: () => ({ provider: 'default', model: 'default' }) }) }
}
function source(paths: string[], diff: string): CommitGenerationSource {
  const root = tempDir('ai-limits')
  return { root: async () => root, snapshot: async () => ({ repoId: '.', name: 'repo', changes: paths.map((path) => ({ path, area: 'worktree', status: 'untracked' })), counts: { staged: 0, worktree: 0, untracked: paths.length, conflicted: 0 }, hasStagedChanges: false }),
    diff: async (path, area) => ({ path, area, text: diff, binary: false, truncated: false }) }
}

test('generation caps escaped UTF-8 input and file count, not just raw diff size', async () => {
  for (const diff of ['\\'.repeat(20_000), 'short']) {
    let options: Readonly<Record<string, unknown>> = {}
    const view = services({ async *stream(value) { options = value; yield { type: 'text-delta', index: 0, text }; yield { type: 'finish', reason: { kind: 'stop' } } } })
    const value = await generateCommitMessage(view, request, source(Array.from({ length: 105 }, (_, i) => `file-${i}`), diff))
    const messages = options['messages'] as { content: { text: string }[] }[]
    const input = messages[0]?.content[0]?.text ?? ''
    assert.ok(Buffer.byteLength(String(options['system']) + input, 'utf8') <= COMMIT_GENERATION_LIMITS.inputBytes)
    const changes = (JSON.parse(input) as { changes: unknown[] }).changes
    assert.ok(changes.length <= 100); assert.equal(value.truncated, true)
    if (diff === 'short') assert.equal(changes.length, 100)
  }
})

test('oversized path metadata refuses empty-context generation before filesystem or LLM access', async () => {
  let calls = 0
  const view = services({ async *stream() { calls++; yield {} } })
  await assert.rejects(generateCommitMessage(view, request, source(['a'.repeat(70_000)], 'diff')), { code: 'git-scm/output-too-large' })
  assert.equal(calls, 0)
})

test('corrupt model selection and request headers do not fall back to another model', async () => {
  const view = services({ async *stream() { yield {} } })
  for (const event of [{ type: 'model/selection', data: { provider: 'missing' } }, { type: 'request/header', data: { header: { config: {} } } }]) {
    const broken = { ...view, sessions: () => ({ get: () => ({ header: { id: 's' }, snapshotEvents: () => [event] }) }) }
    await assert.rejects(commitModel(broken, 's', new AbortController().signal), { code: 'git-scm/ai-unavailable' })
  }
})

test('interleaved text deltas preserve block declaration order', async () => {
  const view = services({ async *stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-start', index: 1, blockType: 'text' }
    yield { type: 'text-delta', index: 1, text: text.slice(10) }
    yield { type: 'text-delta', index: 0, text: text.slice(0, 10) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } })
  assert.equal((await generateCommitMessage(view, request, source(['file'], 'diff'))).title, 'Describe changes')
})

test('auxiliary stream accepts terminal usage metadata but bounds visible output', async () => {
  const valid = services({ async *stream() { yield { type: 'block-end', index: 0, block: { type: 'text', text } }; yield { type: 'finish', reason: { kind: 'stop' } }; yield { type: 'usage', usage: {} } } })
  assert.equal((await generateCommitMessage(valid, request, source(['file'], 'diff'))).title, 'Describe changes')
  const huge = services({ async *stream() { yield { type: 'text-delta', index: 0, text: 'x'.repeat(40_000) } } })
  await assert.rejects(generateCommitMessage(huge, request, source(['file'], 'diff')), { code: 'git-scm/ai-failed' })
})
