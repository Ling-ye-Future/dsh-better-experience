/**
 * Integration tests for the history route against **real git**.
 *
 * The case this file exists for is the one a brand-new repository is always in:
 * \`git init\` leaves HEAD pointing at a branch that has no commits, and
 * \`git log\` exits 128 there. That is an *empty history*, not a failure, and the
 * route must answer with an empty page rather than an error — otherwise the
 * initialize button produces a repository whose own history view looks broken.
 * @module @local/dsh-git-scm/test/host/history
 */
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_LOG_LIMITS, GIT_SCM_ROUTES, type GitLogValue } from '#lib/shared/index.js'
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

/** The history request these tests share. */
function request(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { sessionId: 's1', repoId: '.', ...extra }
}

test('log on an unborn branch answers with an empty history, not an error', async () => {
  // Exactly the state the initialize button leaves behind: a repository whose
  // HEAD names a branch with no commits.
  const repo = tempDir('log-unborn')
  git(repo, ['init', '--quiet'])
  write(repo, 'notes.txt', 'scratch\n')
  const { call } = await host(repo)

  // Precondition, asserted against git itself rather than assumed: this really
  // is the state in which the old code threw.
  assert.throws(
    () => git(repo, ['log', '--oneline']),
    /does not have any commits|unknown revision|bad default revision/i,
    'the fixture must be an unborn branch, or this test proves nothing',
  )

  const result = await envelope<{ commits: readonly unknown[]; truncated: boolean }>(
    await call(GIT_SCM_ROUTES.log, request()),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.commits, [])
  assert.equal(result.value.truncated, false)
})

test('an unborn branch is not a ref, so the branch filter refuses it', async () => {
  // Worth pinning because it is easy to assume otherwise: \`git init\` leaves HEAD
  // pointing at a branch name, but that name is not yet a ref — \`for-each-ref\`
  // and \`branch --list\` both come back empty. So the ref whitelist that fences
  // \`git log <rev>\` against revision injection does not admit it, and the request
  // is refused as invalid rather than answered as empty. The unfiltered read
  // (the test above) is what reports the empty history; the client has no ref to
  // offer in its branch filter either, so it never sends this request.
  const repo = tempDir('log-unborn-branch')
  git(repo, ['init', '--quiet'])
  const branch = git(repo, ['symbolic-ref', '--short', 'HEAD']).trim()
  assert.equal(git(repo, ['for-each-ref']).trim(), '', 'an unborn branch has no refs')
  const { call } = await host(repo)

  const result = await envelope(await call(GIT_SCM_ROUTES.log, request({ branch })))
  assert.equal(result.ok, false, JSON.stringify(result))
  if (result.ok) return
  assert.equal(result.code, 'git-scm/invalid-request')
})

test('log returns the commits once the unborn branch has one', async () => {
  // The other half of the contract: the empty answer must not be sticky. A
  // first commit turns the same repository into an ordinary one-commit history.
  const repo = tempDir('log-born')
  git(repo, ['init', '--quiet'])
  write(repo, 'a.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])
  const { call } = await host(repo)

  const result = await envelope<{ commits: readonly { subject: string }[] }>(
    await call(GIT_SCM_ROUTES.log, request()),
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.commits.length, 1)
  assert.equal(result.value.commits[0]?.subject, 'initial')
})

test('log reads exact bodies across commits, empty bodies, paragraphs and former delimiters', async () => {
  const repo = makeRepo('log-bodies')
  const expected: { hash: string; subject: string; body: string }[] = []
  for (const message of ['Subject only', '多段正文\n\n第一段\n\nSecond paragraph\n第三行', 'Control characters\n\nBefore\u001einside\u001fafter']) {
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', message])
    expected.unshift({
      hash: git(repo, ['rev-parse', 'HEAD']).trim(),
      subject: git(repo, ['show', '-s', '--format=format:%s', 'HEAD']),
      body: git(repo, ['show', '-s', '--format=format:%b', 'HEAD']),
    })
  }
  const { call } = await host(repo)
  const head = git(repo, ['rev-parse', 'HEAD'])
  for (const [extra, rows] of [[{}, expected], [{ limit: 2, skip: 1 }, expected.slice(1, 3)]] as const) {
    const result = await envelope<{ commits: { hash: string; subject: string; body?: string }[] }>(await call(GIT_SCM_ROUTES.log, request(extra)))
    assert.equal(result.ok, true, JSON.stringify(result))
    if (!result.ok) return
    assert.deepEqual(result.value.commits.map(({ hash, subject, body }) => ({ hash, subject, body })), rows)
  }
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head, 'reading history must not rewrite commits')
})

test('a body saved by the commit route is returned by the history route', async () => {
  const repo = makeRepo('commit-body-history')
  write(repo, 'a.txt', 'content\n')
  git(repo, ['add', 'a.txt'])
  const { call } = await host(repo)
  const message = '提交标题\n\n第一段\n\nSecond paragraph\n第三行'
  const committed = await envelope(await call(GIT_SCM_ROUTES.commit, request({ message })))
  assert.equal(committed.ok, true, JSON.stringify(committed))
  const result = await envelope<{ commits: { subject: string; body?: string }[] }>(await call(GIT_SCM_ROUTES.log, request()))
  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.commits[0]?.subject, '提交标题')
  assert.equal(result.value.commits[0]?.body, git(repo, ['show', '-s', '--format=format:%b', 'HEAD']))
  assert.ok(result.value.commits[0]?.body?.includes('第一段\n\nSecond paragraph\n第三行'))
})

test('history searches beyond the first raw page and pages one global order', async () => {
  const repo = makeRepo('log-paged')
  for (const subject of ['target oldest', 'skip', 'target middle', 'TARGET recent', 'unrelated']) {
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', subject])
  }
  const { call } = await host(repo)
  const page = async (options: Record<string, unknown>) => {
    const result = await envelope<GitLogValue>(await call(GIT_SCM_ROUTES.log, request(options)))
    assert.ok(result.ok)
    return result.value
  }
  for (const sort of ['date', 'topological']) {
    const filter = { sort, search: 'TaRgEt', author: 'TEST@EXAMPLE', limit: 2 }
    const newest = await page(filter)
    assert.deepEqual(newest.commits.map((commit) => commit.subject), ['TARGET recent', 'target middle'])
    assert.equal(newest.nextSkip, 2)
    assert.equal(newest.truncated, true)
    const older = await page({ ...filter, skip: newest.nextSkip, limit: 1 })
    assert.deepEqual(older.commits.map((commit) => commit.subject), ['target oldest'])
    assert.equal(older.nextSkip, null)
    assert.equal(older.truncated, false, 'an exactly full final page is complete')
    const asc = { ...filter, direction: 'asc' }
    const oldest = await page(asc)
    const later = await page({ ...asc, skip: oldest.nextSkip })
    assert.deepEqual([...oldest.commits, ...later.commits].map((commit) => commit.hash),
      [...newest.commits, ...older.commits].map((commit) => commit.hash).reverse())
  }
  assert.deepEqual(await page({ search: 'absent', limit: 1 }), { commits: [], nextSkip: null, truncated: false })
})

test('history reports its window independently of matching rows and rejects clipped output', async () => {
  const repo = makeRepo('log-bounded')
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider } = makeSubprocess()
  const cap = GIT_SCM_LOG_LIMITS.maxCount
  const hash = (i: number) => i.toString(16).padStart(40, '0')
  const text = Array.from({ length: cap + 1 }, (_, i) =>
    [hash(i + 1), 'short', '', 'author', 'email', '0', i === cap ? 'outside window' : 'inside', ''].join('\0')).join('')
  let clipped = false
  let bodyReads = 0
  const context = makeContext({ cwd: repo, subprocess: {
    ...provider,
    spawn(spec: Parameters<typeof provider.spawn>[0]): unknown {
      if (spec.argv[1] !== 'log') return provider.spawn(spec)
      const readingBodies = spec.argv.includes('--no-walk=unsorted')
      if (readingBodies) bodyReads++
      const value = readingBodies ? [hash(cap), '', ''].join('\0') : text
      return {
        collected: { stdout: { readFrom: () => ({ text: value, nextOffset: Buffer.byteLength(value), lossy: clipped }) } },
        done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, waitForExit: async () => true,
      }
    },
  } })
  registerGitScmRoutes(context.ctx)
  const find = async (options: Record<string, unknown>) => envelope<GitLogValue>(await context.call(GIT_SCM_ROUTES.log, request(options)))
  const outside = await find({ search: 'outside' })
  assert.deepEqual(outside, { ok: true, value: { commits: [], nextSkip: null, truncated: true } })
  assert.equal(bodyReads, 0)
  const last = await find({ skip: cap - 1, limit: 1 })
  assert.ok(last.ok)
  assert.equal(last.value.commits[0]?.hash, hash(cap))
  assert.equal(last.value.nextSkip, null)
  assert.equal(last.value.truncated, true)
  assert.equal(bodyReads, 1)
  clipped = true
  const failed = await find({})
  assert.equal(failed.ok, false)
  if (!failed.ok) assert.equal(failed.code, 'git-scm/output-too-large')
  await context.dispose()
})

test('malformed log records fail rather than claiming the body is empty', async () => {
  const repo = makeRepo('log-incomplete')
  const { registerGitScmRoutes } = await import('#lib/index.js')
  for (const text of ['hash\0partial\0', ['hash', 'short', '', 'author', 'email', '0', 'subject', 'body'].join('\0'), '\0'.repeat(8)]) {
    const subprocess = makeSubprocess()
    const reader = (value: string) => ({ readFrom: () => ({ text: value, nextOffset: Buffer.byteLength(value), lossy: false }) })
    const provider = {
      ...subprocess.provider,
      spawn(spec: Parameters<typeof subprocess.provider.spawn>[0]): unknown {
        if (!spec.argv.includes('log')) return subprocess.provider.spawn(spec)
        return { stdin: undefined, stdout: undefined, stderr: undefined,
          collected: { stdout: reader(text), stderr: reader('') },
          done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, waitForExit: async () => true }
      },
    }
    const context = makeContext({ cwd: repo, subprocess: provider })
    registerGitScmRoutes(context.ctx)
    const result = await envelope(await context.call(GIT_SCM_ROUTES.log, request()))
    assert.equal(result.ok, false, JSON.stringify(result))
    if (!result.ok) assert.equal(result.code, 'git-scm/git-failed')
    await context.dispose()
  }
})

test('a broken repository still reports a failure rather than an empty history', async () => {
  // The guard must not swallow real errors. Removing the commit object makes
  // both \`status\` and \`log\` fail, so \`unborn\` is unavailable and the route has
  // to surface the failure instead of claiming the repository is empty.
  const repo = makeRepo('log-broken')
  write(repo, 'a.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])
  const head = git(repo, ['rev-parse', 'HEAD']).trim()
  rmSync(join(repo, '.git', 'objects', head.slice(0, 2), head.slice(2)), { force: true })
  const { call } = await host(repo)

  const result = await envelope(await call(GIT_SCM_ROUTES.log, request()))
  assert.equal(result.ok, false, JSON.stringify(result))
  if (result.ok) return
  assert.equal(result.code, 'git-scm/git-failed')
})

test('default log returns full multi-branch graph while HEAD sentinel narrows to current branch', async () => {
  const repo = makeRepo('log-multibranch')
  write(repo, 'base.txt', 'base\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'base commit'])

  git(repo, ['checkout', '-b', 'feature/side', '--quiet'])
  write(repo, 'side.txt', 'side\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'side commit'])

  git(repo, ['checkout', 'main', '--quiet'])
  write(repo, 'main.txt', 'main\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'main tip'])

  const { call } = await host(repo)

  // Default (`branch: ''`) queries all refs so unmerged side branches appear in the network!
  const allResult = await envelope<GitLogValue>(await call(GIT_SCM_ROUTES.log, request({ branch: '' })))
  assert.equal(allResult.ok, true, JSON.stringify(allResult))
  if (!allResult.ok) return
  const bySubject = new Map(allResult.value.commits.map((c) => [c.subject, c]))
  assert.equal(bySubject.size, 3, 'all three commits across main and feature/side must be returned')
  assert.equal(bySubject.get('main tip')?.onCurrentBranch, true)
  assert.equal(bySubject.get('base commit')?.onCurrentBranch, true)
  assert.equal(bySubject.get('side commit')?.onCurrentBranch, false, 'unmerged side branch commit is flagged off-HEAD')

  // `branch: 'HEAD'` narrows to the current HEAD branch only (`main tip` + `base commit`).
  const headResult = await envelope<GitLogValue>(await call(GIT_SCM_ROUTES.log, request({ branch: 'HEAD' })))
  assert.equal(headResult.ok, true, JSON.stringify(headResult))
  if (!headResult.ok) return
  assert.deepEqual(
    headResult.value.commits.map((c) => c.subject),
    ['main tip', 'base commit'],
  )
  assert.ok(headResult.value.commits.every((c) => c.onCurrentBranch === true))
})

test('unfiltered desc log pages with limit + 1 and --skip instead of --max-count=2001, and reload updates output ring', async () => {
  const repo = makeRepo('log-fast-page')
  for (let i = 1; i <= 5; i += 1) {
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', `c${i}`])
  }
  const first = await host(repo)
  const page1 = await envelope<GitLogValue>(await first.call(GIT_SCM_ROUTES.log, request({ limit: 2, skip: 1 })))
  assert.equal(page1.ok, true)
  if (!page1.ok) return
  assert.deepEqual(page1.value.commits.map((c) => c.subject), ['c4', 'c3'])
  assert.equal(page1.value.truncated, true)
  assert.equal(page1.value.nextSkip, 3)

  const logCmd = first.commands.find((cmd) => cmd.argv[1] === 'log' && !cmd.argv.includes('--no-walk=unsorted'))
  assert.ok(logCmd, 'expected primary git log invocation')
  assert.ok(logCmd.argv.includes('--skip=1'), `expected --skip=1 in ${JSON.stringify(logCmd.argv)}`)
  assert.ok(logCmd.argv.includes('--max-count=3'), `expected --max-count=3 in ${JSON.stringify(logCmd.argv)}`)

  // Reloading a second Host instance must rebind outputRing so its output route sees new git commands.
  const second = await host(repo)
  await second.call(GIT_SCM_ROUTES.refresh, request())
  const outputRes = await envelope<{ readonly entries: readonly { args: readonly string[] }[] }>(
    await second.call(GIT_SCM_ROUTES.output, request()),
  )
  assert.equal(outputRes.ok, true)
  if (!outputRes.ok) return
  assert.ok(outputRes.value.entries.length > 0, 'reloaded Host output ring must record subsequent git invocations')
})
