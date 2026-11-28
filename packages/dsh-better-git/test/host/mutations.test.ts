/**
 * Integration tests for the mutations and the diff route against **real git**.
 *
 * The safety properties are the point of this file: discard must refuse an
 * untracked path (the one unrecoverable operation), unstage must work on an
 * unborn branch, and commit must never stage anything implicitly.
 * @module @local/dsh-git-scm/test/host/mutations
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES, type GitMutationValue, type GitOutputValue, type GitRefsValue, type GitScmErrorCode } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, tempDir, write } from './helpers.js'

after(cleanup)

/** A context wired to real git and the plugin's routes. */
async function host(workspaceRoot: string, maxDiffBytes?: number): Promise<{
  call: ReturnType<typeof makeContext>['call']
  commands: ReturnType<typeof makeSubprocess>['commands']
}> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider, commands } = makeSubprocess()
  const context = makeContext({ cwd: workspaceRoot, subprocess: provider })
  registerGitScmRoutes(context.ctx, maxDiffBytes === undefined ? {} : { maxDiffBytes })
  return { call: context.call, commands }
}

/** The request every mutation test shares. */
function request(paths: readonly string[]): { sessionId: string; repoId: string; paths: readonly string[] } {
  return { sessionId: 's1', repoId: '.', paths }
}

/** A repository with one committed file. */
function repoWithCommit(label: string): string {
  const repo = makeRepo(label)
  write(repo, 'a.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'initial'])
  return repo
}

const repoRequest = { sessionId: 's1', repoId: '.' } as const
const remoteRequest = { ...repoRequest, name: 'origin' } as const

test('remote configuration persists, does not connect on save, and supplies the next fetch, pull, and push', async () => {
  const repo = repoWithCommit('remote-worktree')
  const former = tempDir('remote-old')
  const fetchUrl = tempDir('remote-fetch path')
  const pushUrl = tempDir('remote-push')
  for (const dir of [former, fetchUrl, pushUrl]) git(dir, ['init', '--bare', '--quiet', '--initial-branch=main'])
  const initial = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['push', '--quiet', fetchUrl, 'main'])
  const upstream = makeRepo('remote-publisher')
  git(upstream, ['fetch', '--quiet', fetchUrl, 'main'])
  git(upstream, ['reset', '--hard', 'FETCH_HEAD'])
  write(upstream, 'b.txt', 'advanced\n')
  git(upstream, ['add', '.'])
  git(upstream, ['commit', '--quiet', '-m', 'advance main'])
  git(upstream, ['push', '--quiet', fetchUrl, 'main'])
  const advanced = git(upstream, ['rev-parse', 'HEAD']).trim()
  const { call, commands } = await host(repo)
  const save = async (action: string, url: string | null) =>
    envelope<GitMutationValue>(await call(GIT_SCM_ROUTES.remoteConfig, { ...remoteRequest, action, url }))
  const local = (key: string) => git(repo, ['config', '--local', '--get', key]).trim()
  const refs = async () => {
    const result = await envelope<GitRefsValue>(await call(GIT_SCM_ROUTES.refs, repoRequest))
    assert.ok(result.ok)
    return result.value
  }

  assert.equal((await save('add', former)).ok, true)
  assert.equal(local('remote.origin.fetch'), '+refs/heads/*:refs/remotes/origin/*')
  assert.equal(local('remote.origin.url'), former)
  // The plugin didn't bind a branch or populate remote-tracking refs on add.
  assert.doesNotMatch(git(repo, ['config', '--local', '--list']), /branch\.main\.(remote|merge)=/)
  assert.deepEqual((await refs()).remoteBranches, [])
  git(repo, ['config', '--local', 'branch.main.remote', 'origin'])
  git(repo, ['config', '--local', 'branch.main.merge', 'refs/heads/main'])
  git(repo, ['config', '--local', 'push.default', 'simple'])
  git(repo, ['remote', 'add', 'backup', 'https://example.invalid/backup.git'])

  assert.equal((await save('set-fetch-url', fetchUrl)).ok, true)
  assert.equal((await save('set-push-url', pushUrl)).ok, true)
  assert.equal(local('remote.origin.url'), fetchUrl)
  assert.equal(local('remote.origin.pushurl'), pushUrl)
  assert.equal(local('remote.origin.fetch'), '+refs/heads/*:refs/remotes/origin/*')
  assert.equal(local('remote.backup.url'), 'https://example.invalid/backup.git')
  assert.equal(local('branch.main.remote'), 'origin')
  assert.equal(local('branch.main.merge'), 'refs/heads/main')
  assert.deepEqual((await refs()).remotes.find((remote) => remote.name === 'origin'), { name: 'origin', fetchUrl, pushUrl })
  assert.ok(commands.some(({ argv }) => argv[1] === 'remote' && argv[2] === 'add' && argv.includes(former)))
  assert.ok(!commands.some(({ argv }) => ['fetch', 'pull', 'push', 'clone'].includes(argv[1] ?? '') || argv.includes('-f')))
  const diagnostics = await envelope<GitOutputValue>(await call(GIT_SCM_ROUTES.output, repoRequest))
  assert.ok(diagnostics.ok && diagnostics.value.entries.length > 0)
  const output = JSON.stringify(diagnostics.value)
  for (const url of [former, fetchUrl, pushUrl]) assert.ok(!output.includes(JSON.stringify(url).slice(1, -1)))

  assert.equal((await envelope(await call(GIT_SCM_ROUTES.fetch, { ...repoRequest, remote: 'origin' }))).ok, true)
  assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).trim(), advanced)
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), initial)
  assert.equal((await envelope(await call(GIT_SCM_ROUTES.pull, repoRequest))).ok, true)
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), advanced)
  assert.equal((await envelope(await call(GIT_SCM_ROUTES.push, repoRequest))).ok, true)
  assert.equal(git(pushUrl, ['rev-parse', 'refs/heads/main']).trim(), advanced)
  assert.equal(git(former, ['for-each-ref']).trim(), '')

  assert.equal((await save('set-push-url', null)).ok, true)
  assert.doesNotMatch(git(repo, ['config', '--local', '--list']), /remote\.origin\.pushurl=/)
  assert.deepEqual((await refs()).remotes.find((remote) => remote.name === 'origin'), { name: 'origin', fetchUrl, pushUrl: fetchUrl })
  assert.deepEqual(await save('set-push-url', null), { ok: true, value: { applied: false } })
})

test('remote configuration rejects invalid requests, duplicate or missing names, and another repository', async () => {
  const repo = repoWithCommit('remote-validations')
  const original = 'git@example.invalid:old.git'
  git(repo, ['remote', 'add', 'origin', original])
  const sibling = makeRepo('outside-remote')
  const { call, commands } = await host(repo)
  const attempt = async (fields: Record<string, unknown>, code: GitScmErrorCode) => {
    const result = await envelope(await call(GIT_SCM_ROUTES.remoteConfig, {
      ...remoteRequest, action: 'set-fetch-url', url: 'ssh://git@example.invalid/new.git', ...fields,
    }))
    assert.ok(!result.ok)
    assert.equal(result.code, code)
    return result
  }
  await attempt({ action: 'add' }, 'git-scm/remote-already-exists')
  await attempt({ name: 'missing' }, 'git-scm/remote-not-found')
  await attempt({ name: '-bad' }, 'git-scm/invalid-request')
  await attempt({ name: 'x/.hidden', action: 'add' }, 'git-scm/invalid-request')
  await attempt({ action: 'remove' }, 'git-scm/invalid-request')
  await attempt({ repoId: 'not-in-workspace' }, 'git-scm/repository-unavailable')
  await attempt({ repoId: '../outside' }, 'git-scm/repository-unavailable')
  for (const url of ['', null, undefined, 19, '-option', 'not-a-url', 'ext::ignored', 'other://example.invalid/repo',
    'https:///example.invalid/repo', 'https://name:secret@example.invalid/repo', 'https://name@example.invalid/repo',
    'ssh://git:secret@example.invalid/repo', 'https://example.invalid/repo?token=secret',
    'https://example.invalid/repo#fragment', 'git@example.invalid:repo\n', 'x'.repeat(2001)]) {
    const before = commands.length
    const result = await attempt({ url }, 'git-scm/remote-url-invalid')
    assert.ok(!JSON.stringify(result).includes('secret'))
    assert.equal(commands.length, before, 'invalid URLs must be refused before running Git')
  }
  assert.equal(git(repo, ['remote', 'get-url', 'origin']).trim(), original)
  assert.equal(git(sibling, ['remote']).trim(), '')
})

test('remote configuration protects inherited and multi-value keys without copying a rewritten URL', async () => {
  const repo = repoWithCommit('remote-advanced-config')
  const raw = 'https://raw.example.invalid/team/repo.git'
  const effective = 'ssh://git@mirror.example.invalid/team/repo.git'
  const pushed = 'file:///remotes/push.git'
  git(repo, ['remote', 'add', 'origin', raw])
  git(repo, ['config', '--local', 'url.ssh://git@mirror.example.invalid/.insteadOf', 'https://raw.example.invalid/'])
  assert.equal(git(repo, ['remote', 'get-url', 'origin']).trim(), effective)
  const { call } = await host(repo)
  const set = async (name: string, action: string, url: string | null) => envelope<GitMutationValue>(
    await call(GIT_SCM_ROUTES.remoteConfig, { ...repoRequest, name, action, url }),
  )
  assert.equal((await set('origin', 'set-push-url', pushed)).ok, true)
  assert.equal(git(repo, ['config', '--local', '--get', 'remote.origin.url']).trim(), raw)
  assert.equal((await set('origin', 'set-push-url', null)).ok, true)
  assert.equal(git(repo, ['remote', 'get-url', '--push', 'origin']).trim(), effective)

  const conflict = async (name: string, action: string, url: string | null) => {
    const result = await set(name, action, url)
    assert.ok(!result.ok)
    assert.equal(result.code, 'git-scm/remote-config-conflict')
  }
  write(repo, '.git/included.cfg', '[remote "included"]\n\turl = git://included.example.invalid/repo.git\n')
  git(repo, ['config', '--local', '--add', 'include.path', 'included.cfg'])
  await conflict('included', 'set-fetch-url', pushed)
  assert.doesNotMatch(git(repo, ['config', '--local', '--no-includes', '--list']), /remote\.included\.url=/)
  assert.equal(git(repo, ['remote', 'get-url', 'included']).trim(), 'git://included.example.invalid/repo.git')

  git(repo, ['config', '--local', '--add', 'remote.origin.url', raw])
  await conflict('origin', 'set-fetch-url', pushed)
  assert.deepEqual(git(repo, ['config', '--local', '--get-all', 'remote.origin.url']).trim().split(/\r?\n/), [raw, raw])

  git(repo, ['config', '--local', 'extensions.worktreeConfig', 'true'])
  git(repo, ['config', '--worktree', 'remote.origin.pushurl', pushed])
  await conflict('origin', 'set-push-url', null)
  assert.equal(git(repo, ['config', '--worktree', '--get', 'remote.origin.pushurl']).trim(), pushed)
})

test('a locked config refuses the write without exposing the new address', async () => {
  const repo = repoWithCommit('remote-config-lock')
  const original = 'ssh://git@original.example.invalid/repo.git'
  const replacement = 'ssh://git@replacement.example.invalid/repo.git'
  git(repo, ['remote', 'add', 'origin', original])
  write(repo, '.git/config.lock', '')
  const { call } = await host(repo)
  const result = await envelope(await call(GIT_SCM_ROUTES.remoteConfig, {
    ...remoteRequest, action: 'set-fetch-url', url: replacement,
  }))
  assert.ok(!result.ok)
  assert.equal(result.code, 'git-scm/remote-config-failed')
  assert.ok(!JSON.stringify(result).includes(replacement))
  assert.equal(git(repo, ['remote', 'get-url', 'origin']).trim(), original)
})

test('stage adds a modification to the index and returns a refreshed snapshot', async () => {
  const repo = repoWithCommit('stage-basic')
  write(repo, 'a.txt', 'two\n')
  const { call } = await host(repo)

  const result = await envelope<{
    applied: boolean
    repository?: { counts: { staged: number; worktree: number } }
  }>(await call(GIT_SCM_ROUTES.stage, request(['a.txt'])))

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.ok(result.value.repository, 'a mutation must carry the refreshed snapshot')
  assert.equal(result.value.repository?.counts.staged, 1)
  assert.equal(result.value.repository?.counts.worktree, 0)
  // git itself must agree that the change is in the index.
  assert.equal(git(repo, ['diff', '--cached', '--name-only']).trim(), 'a.txt')
})

test('stage stages an untracked file', async () => {
  const repo = repoWithCommit('stage-untracked')
  write(repo, 'new.txt', 'new\n')
  const { call } = await host(repo)

  const result = await envelope<{ applied: boolean }>(
    await call(GIT_SCM_ROUTES.stage, request(['new.txt'])),
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(git(repo, ['diff', '--cached', '--name-only']).trim(), 'new.txt')
})

test('stage refuses a path that escapes the repository', async () => {
  const repo = repoWithCommit('stage-escape')
  const { call } = await host(repo)

  for (const bad of ['../outside.txt', '/etc/passwd', 'C:/Windows/system32', 'a/../../b']) {
    const result = await envelope(await call(GIT_SCM_ROUTES.stage, request([bad])))
    assert.equal(result.ok, false, `${bad} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, 'git-scm/path-outside-repository', bad)
  }
})

test('stage refuses an empty path list as an invalid request', async () => {
  const repo = repoWithCommit('stage-empty')
  const { call } = await host(repo)
  const result = await envelope(await call(GIT_SCM_ROUTES.stage, request([])))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/invalid-request')
})

test('a path beginning with a dash is staged as a path, not read as an option', async () => {
  const repo = repoWithCommit('stage-dash')
  // `-f.txt` is a legal filename and an illegal option; the `--` separator is
  // what makes this work.
  write(repo, '-f.txt', 'dash\n')
  const { call } = await host(repo)

  const result = await envelope<{ applied: boolean }>(
    await call(GIT_SCM_ROUTES.stage, request(['-f.txt'])),
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(git(repo, ['diff', '--cached', '--name-only']).trim(), '-f.txt')
})

test('unstage removes a staged modification from the index and keeps the working tree', async () => {
  const repo = repoWithCommit('unstage-basic')
  write(repo, 'a.txt', 'two\n')
  git(repo, ['add', 'a.txt'])
  const { call } = await host(repo)

  const result = await envelope<{
    applied: boolean
    repository?: { counts: { staged: number; worktree: number } }
  }>(await call(GIT_SCM_ROUTES.unstage, request(['a.txt'])))

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(result.value.repository?.counts.staged, 0)
  assert.equal(result.value.repository?.counts.worktree, 1)
  assert.equal(git(repo, ['diff', '--cached', '--name-only']).trim(), '', 'the index must be clean')
  assert.equal(
    readFileSync(join(repo, 'a.txt'), 'utf8'),
    'two\n',
    'unstage must not touch the working tree',
  )
})

test('unstage works on an unborn branch, where there is no HEAD to restore from', async () => {
  // `git restore --staged` needs a HEAD and fails without one, so the unborn
  // path uses `update-index --force-remove` instead.
  const repo = makeRepo('unstage-unborn')
  write(repo, 'first.txt', 'one\n')
  git(repo, ['add', 'first.txt'])
  const { call } = await host(repo)

  const result = await envelope<{
    applied: boolean
    repository?: { unborn?: boolean; counts: { staged: number } }
  }>(await call(GIT_SCM_ROUTES.unstage, request(['first.txt'])))

  assert.equal(result.ok, true, 'unstage must not fail on an unborn branch')
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(result.value.repository?.counts.staged, 0)
  assert.equal(git(repo, ['diff', '--cached', '--name-only']).trim(), '')
  assert.ok(existsSync(join(repo, 'first.txt')), 'the working-tree file must survive')
  assert.equal(readFileSync(join(repo, 'first.txt'), 'utf8'), 'one\n')
})

test('discard restores a tracked working-tree modification', async () => {
  const repo = repoWithCommit('discard-tracked')
  write(repo, 'a.txt', 'two\n')
  const { call } = await host(repo)

  const result = await envelope<{
    applied: boolean
    repository?: { counts: { staged: number; worktree: number } }
  }>(await call(GIT_SCM_ROUTES.discard, request(['a.txt'])))

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\n', 'the file must be restored')
  assert.equal(result.value.repository?.counts.worktree, 0)
})

test('discard refuses an untracked path and deletes nothing', async () => {
  // This is the one unrecoverable operation: `git restore --worktree` on an
  // untracked path removes the file outright.
  const repo = repoWithCommit('discard-untracked')
  write(repo, 'precious.txt', 'irreplaceable\n')
  const { call } = await host(repo)

  const result = await envelope(await call(GIT_SCM_ROUTES.discard, request(['precious.txt'])))
  assert.equal(result.ok, false, 'discard must refuse an untracked path')
  if (result.ok) return
  assert.equal(result.code, 'git-scm/invalid-request')
  assert.ok(existsSync(join(repo, 'precious.txt')), 'the untracked file must still exist')
  assert.equal(readFileSync(join(repo, 'precious.txt'), 'utf8'), 'irreplaceable\n')
})

test('discard refuses an untracked path even when a tracked path is listed beside it', async () => {
  const repo = repoWithCommit('discard-mixed')
  write(repo, 'a.txt', 'two\n')
  write(repo, 'precious.txt', 'irreplaceable\n')
  const { call } = await host(repo)

  const result = await envelope(await call(GIT_SCM_ROUTES.discard, request(['a.txt', 'precious.txt'])))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/invalid-request')
  assert.ok(existsSync(join(repo, 'precious.txt')))
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'two\n', 'nothing may be discarded when the request is refused')
})

test('commit records the staged index with the given message', async () => {
  const repo = repoWithCommit('commit-basic')
  write(repo, 'a.txt', 'two\n')
  git(repo, ['add', 'a.txt'])
  const { call } = await host(repo)

  const result = await envelope<{
    applied: boolean
    repository?: { counts: { staged: number }; changes: unknown[] }
  }>(await call(GIT_SCM_ROUTES.commit, { sessionId: 's1', repoId: '.', message: 'second commit' }))

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(git(repo, ['log', '-1', '--pretty=%s']).trim(), 'second commit')
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '')
  assert.equal(result.value.repository?.counts.staged, 0)
})

test('commit refuses an empty or whitespace-only message before running git', async () => {
  const repo = repoWithCommit('commit-empty-message')
  write(repo, 'a.txt', 'two\n')
  git(repo, ['add', 'a.txt'])
  const { call } = await host(repo)

  for (const message of ['', '   ', '\n\t ']) {
    const result = await envelope(await call(GIT_SCM_ROUTES.commit, { sessionId: 's1', repoId: '.', message }))
    assert.equal(result.ok, false, `${JSON.stringify(message)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, 'git-scm/empty-message')
  }
  assert.equal(git(repo, ['log', '--oneline']).trim().split('\n').length, 1, 'no commit may have been made')
})

test('commit refuses when nothing is staged and stages nothing implicitly', async () => {
  const repo = repoWithCommit('commit-nothing-staged')
  // An unstaged modification exists: an implicit `git add` would commit it.
  write(repo, 'a.txt', 'two\n')
  write(repo, 'untracked.txt', 'new\n')
  const { call } = await host(repo)

  const result = await envelope(await call(GIT_SCM_ROUTES.commit, { sessionId: 's1', repoId: '.', message: 'nope' }))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/nothing-staged')
  assert.equal(git(repo, ['log', '--oneline']).trim().split('\n').length, 1, 'no commit may have been made')
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'two\n', 'the working tree must be untouched')
  assert.ok(existsSync(join(repo, 'untracked.txt')))
})

test('commit works on the first commit of an unborn branch', async () => {
  const repo = makeRepo('commit-unborn')
  write(repo, 'first.txt', 'one\n')
  git(repo, ['add', 'first.txt'])
  const { call } = await host(repo)

  const result = await envelope<{ applied: boolean; repository?: { unborn?: boolean } }>(
    await call(GIT_SCM_ROUTES.commit, { sessionId: 's1', repoId: '.', message: 'initial' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(git(repo, ['log', '-1', '--pretty=%s']).trim(), 'initial')
  assert.equal(result.value.repository?.unborn, undefined, 'the branch is born after the commit')
})

test('diff returns the working-tree diff for a modified path', async () => {
  const repo = repoWithCommit('diff-worktree')
  write(repo, 'a.txt', 'two\n')
  const { call } = await host(repo)

  const result = await envelope<{ path: string; area: string; text: string; truncated: boolean; binary: boolean }>(
    await call(GIT_SCM_ROUTES.diff, { sessionId: 's1', repoId: '.', path: 'a.txt', area: 'worktree' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.path, 'a.txt')
  assert.equal(result.value.area, 'worktree')
  assert.equal(result.value.binary, false)
  assert.equal(result.value.truncated, false)
  assert.match(result.value.text, /^-one$/m)
  assert.match(result.value.text, /^\+two$/m)
})

test('diff returns the index diff for the staged area', async () => {
  const repo = repoWithCommit('diff-staged')
  write(repo, 'a.txt', 'two\n')
  git(repo, ['add', 'a.txt'])
  const { call } = await host(repo)

  const result = await envelope<{ text: string; area: string }>(
    await call(GIT_SCM_ROUTES.diff, { sessionId: 's1', repoId: '.', path: 'a.txt', area: 'staged' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.area, 'staged')
  assert.match(result.value.text, /^\+two$/m)
})

test('diff shows an untracked file as an addition against the empty side', async () => {
  const repo = repoWithCommit('diff-untracked')
  write(repo, 'fresh.txt', 'brand new\n')
  const { call } = await host(repo)

  const result = await envelope<{ text: string; binary: boolean }>(
    await call(GIT_SCM_ROUTES.diff, { sessionId: 's1', repoId: '.', path: 'fresh.txt', area: 'worktree' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.match(result.value.text, /^\+brand new$/m)
})

test('diff reports a binary file as binary', async () => {
  const repo = repoWithCommit('diff-binary')
  // A NUL byte in the first block is what makes git call a file binary.
  write(repo, 'blob.bin', 'text\0more\n')
  git(repo, ['add', 'blob.bin'])
  git(repo, ['commit', '--quiet', '-m', 'add blob'])
  write(repo, 'blob.bin', 'text\0changed\n')
  const { call } = await host(repo)

  const result = await envelope<{ binary: boolean }>(
    await call(GIT_SCM_ROUTES.diff, { sessionId: 's1', repoId: '.', path: 'blob.bin', area: 'worktree' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.binary, true)
})

test('diff clips a body larger than the configured ceiling and says so', async () => {
  const repo = repoWithCommit('diff-clip')
  // Every line changes, so the diff is unambiguously larger than the ceiling —
  // appending to the end would produce a small tail-only hunk instead.
  const before = Array.from({ length: 400 }, (_unused, index) => `line ${index}`).join('\n')
  write(repo, 'big.txt', `${before}\n`)
  git(repo, ['add', 'big.txt'])
  git(repo, ['commit', '--quiet', '-m', 'big'])
  const after = Array.from({ length: 400 }, (_unused, index) => `changed ${index}`).join('\n')
  write(repo, 'big.txt', `${after}\n`)

  const { call } = await host(repo, 200)
  const result = await envelope<{ text: string; truncated: boolean }>(
    await call(GIT_SCM_ROUTES.diff, { sessionId: 's1', repoId: '.', path: 'big.txt', area: 'worktree' }),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.truncated, true)
  assert.ok(result.value.text.length <= 200, 'the retained body must respect the ceiling')
  // The retained part must be the HEAD of the diff, not its tail.
  assert.match(result.value.text, /^diff --git/m, 'a clipped diff must keep its beginning')
})

test('diff refuses a path outside the repository', async () => {
  const repo = repoWithCommit('diff-escape')
  const { call } = await host(repo)
  const result = await envelope(
    await call(GIT_SCM_ROUTES.diff, { sessionId: 's1', repoId: '.', path: '../secret', area: 'worktree' }),
  )
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/path-outside-repository')
})

test('diff refuses an unknown area', async () => {
  const repo = repoWithCommit('diff-bad-area')
  const { call } = await host(repo)
  const result = await envelope(
    await call(GIT_SCM_ROUTES.diff, { sessionId: 's1', repoId: '.', path: 'a.txt', area: 'nonsense' }),
  )
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/invalid-request')
})

test('no git command is ever built as a shell string', async () => {
  // A path that would be catastrophic under a shell must arrive as one argv
  // entry and be treated as a literal filename.
  const repo = repoWithCommit('no-shell')
  const hostile = 'evil; touch pwned.txt'
  write(repo, hostile, 'content\n')
  const { call, commands } = await host(repo)

  const result = await envelope<{ applied: boolean }>(
    await call(GIT_SCM_ROUTES.stage, request([hostile])),
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)

  const stageCommand = commands.find((command) => command.argv[1] === 'add')
  assert.ok(stageCommand)
  assert.deepEqual(
    [...stageCommand.argv],
    ['git', 'add', '--', hostile],
    'the hostile path must be one argv entry after --',
  )
  assert.equal(existsSync(join(repo, 'pwned.txt')), false, 'no shell must have interpreted the path')
})

test('an unborn repository pulls an explicit remote branch and records the upstream', async () => {
  const bare = tempDir('pull-target-remote')
  git(bare, ['init', '--bare', '--quiet', '--initial-branch=main'])
  const publisher = repoWithCommit('pull-target-publisher')
  git(publisher, ['remote', 'add', 'origin', bare])
  git(publisher, ['push', '--quiet', '-u', 'origin', 'main'])
  const remoteHead = git(bare, ['rev-parse', 'refs/heads/main']).trim()
  const repo = makeRepo('pull-target-unborn')
  git(repo, ['remote', 'add', 'origin', bare])
  const { call, commands } = await host(repo)

  const result = await envelope<GitMutationValue>(
    await call(GIT_SCM_ROUTES.pull, { ...repoRequest, remote: 'origin', branch: 'main', setUpstream: true }),
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), remoteHead)
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main')
  assert.equal(git(repo, ['config', '--local', '--get', 'branch.main.remote']).trim(), 'origin')
  assert.equal(git(repo, ['config', '--local', '--get', 'branch.main.merge']).trim(), 'refs/heads/main')
  assert.equal(result.value.repository?.unborn, undefined)
  const pull = commands.find((command) => command.argv[1] === 'pull')
  assert.ok(pull !== undefined)
  assert.deepEqual([...pull.argv].slice(1), ['pull', '--ff-only', '--set-upstream', 'origin', 'main'])
})

test('an explicit pull target needs both names and refuses an unknown remote first', async () => {
  const bare = tempDir('pull-target-guard-remote')
  git(bare, ['init', '--bare', '--quiet', '--initial-branch=main'])
  const repo = repoWithCommit('pull-target-guards')
  git(repo, ['remote', 'add', 'origin', bare])
  const { call, commands } = await host(repo)
  const failure = async (fields: Record<string, unknown>, code: GitScmErrorCode) => {
    const before = commands.filter((command) => command.argv[1] === 'pull').length
    const result = await envelope(await call(GIT_SCM_ROUTES.pull, { ...repoRequest, ...fields }))
    assert.ok(!result.ok)
    assert.equal(result.code, code)
    assert.equal(commands.filter((command) => command.argv[1] === 'pull').length, before)
  }
  await failure({ remote: 'origin' }, 'git-scm/invalid-request')
  await failure({ branch: 'main' }, 'git-scm/invalid-request')
  await failure({ remote: '-origin', branch: 'main' }, 'git-scm/invalid-request')
  await failure({ remote: 'missing', branch: 'main' }, 'git-scm/branch-not-found')
  // A refused request must not have recorded any upstream along the way.
  assert.equal(git(repo, ['config', '--local', '--list']).includes('branch.main.remote'), false)
})

test('an explicit pull of an empty remote reports the command failure, not a refusal', async () => {
  const bare = tempDir('pull-target-empty-remote')
  git(bare, ['init', '--bare', '--quiet', '--initial-branch=main'])
  const repo = makeRepo('pull-target-empty')
  git(repo, ['remote', 'add', 'origin', bare])
  const { call } = await host(repo)
  const result = await envelope(await call(GIT_SCM_ROUTES.pull, { ...repoRequest, remote: 'origin', branch: 'main' }))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'git-scm/git-failed')
  assert.ok((result.detail ?? '').length > 0, 'git own words must reach the panel')
})

test('a pull on a branch that tracks nothing is refused as no-upstream before any network command', async () => {
  const repo = repoWithCommit('pull-no-upstream')
  const { call, commands } = await host(repo)

  const result = await envelope(await call(GIT_SCM_ROUTES.pull, repoRequest))
  assert.equal(result.ok, false)
  if (result.ok) return
  // A distinct code, not the ambiguous `sync-conflict`: the panel answers this
  // one with "push and set upstream", which is the action that fixes the cause.
  assert.equal(result.code, 'git-scm/no-upstream')
  assert.match(result.message, /no upstream/)
  const argv = commands.map((command) => command.argv.join(' ')).join('\n')
  assert.doesNotMatch(argv, /^git (pull|fetch)\b/m, 'the refusal happens before git touches the network')
  assert.equal(git(repo, ['config', '--local', '--list']).includes('branch.main.remote'), false)
})

test('ordinary push without upstream is refused before Git can publish the current branch', async () => {
  const repo = repoWithCommit('push-no-upstream')
  const bare = tempDir('push-no-upstream-remote')
  git(bare, ['init', '--bare', '--quiet', '--initial-branch=main'])
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['config', '--local', 'push.default', 'current'])
  const { call, commands } = await host(repo)
  const result = await envelope(await call(GIT_SCM_ROUTES.push, repoRequest))
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.code, 'git-scm/no-upstream')
  assert.equal(commands.some(({ argv }) => argv[1] === 'push'), false)
  assert.equal(git(bare, ['for-each-ref']).trim(), '')
  assert.equal((await envelope(await call(GIT_SCM_ROUTES.push, { ...repoRequest, remote: 'origin', branch: 'main' }))).ok, true)
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']).trim(), git(repo, ['rev-parse', 'HEAD']).trim())
})

test('writes queue across sessions for one worktree, but another worktree proceeds', { timeout: 15_000 }, async () => {
  const repo = repoWithCommit('shared-worktree')
  const other = repoWithCommit('independent-worktree')
  for (const path of ['first.txt', 'second.txt', 'cancelled.txt']) write(repo, path, path)
  write(other, 'other.txt', 'other')
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider, commands } = makeSubprocess()
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const firstEntered = new Promise<void>((resolve) => { entered = resolve })
  let held = true
  let overlapped = false
  const context = makeContext({ cwdForSession: (id) => id === 'other' ? other : repo, subprocess: {
    ...provider,
    spawn(spec: Parameters<typeof provider.spawn>[0]): unknown {
      const handle = provider.spawn(spec) as { done: Promise<unknown> }
      if (spec.argv[1] !== 'add') return handle
      if (spec.argv.includes('first.txt')) {
        entered()
        return { ...handle, done: Promise.all([handle.done, gate]).then(([result]) => { held = false; return result }) }
      }
      if (spec.argv.includes('second.txt') && held) overlapped = true
      return handle
    },
  } })
  registerGitScmRoutes(context.ctx)
  const stage = async (sessionId: string, path: string, signal?: AbortSignal) =>
    envelope(await context.call(GIT_SCM_ROUTES.stage, { sessionId, repoId: '.', paths: [path] }, signal))
  const first = stage('s1', 'first.txt')
  try {
    await firstEntered
    const second = stage('s2', 'second.txt')
    const ctrl = new AbortController()
    const cancelled = stage('s3', 'cancelled.txt', ctrl.signal)
    assert.equal((await stage('other', 'other.txt')).ok, true)
    assert.equal(held, true, 'other worktree finished before release')
    ctrl.abort()
    release()
    assert.equal((await first).ok, true)
    assert.equal((await second).ok, true)
    const result = await cancelled
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, 'git-scm/timeout')
    assert.equal(overlapped, false, 'same-worktree Git writes must not overlap')
    assert.equal(commands.some(({ argv }) => argv[1] === 'add' && argv.includes('cancelled.txt')), false)
  } finally {
    release()
    await context.dispose()
  }
})

test('push with setUpstream records the upstream a later pull depends on', async () => {
  const repo = repoWithCommit('push-set-upstream')
  const bare = tempDir('push-set-upstream-remote')
  git(bare, ['init', '--bare', '--quiet', '--initial-branch=main'])
  git(repo, ['remote', 'add', 'origin', bare])
  const { call } = await host(repo)

  const before = await envelope(await call(GIT_SCM_ROUTES.pull, repoRequest))
  assert.equal(before.ok, false)
  if (!before.ok) assert.equal(before.code, 'git-scm/no-upstream')

  const pushed = await envelope(await call(GIT_SCM_ROUTES.push, { ...repoRequest, setUpstream: true }))
  assert.equal(pushed.ok, true)
  assert.equal(git(repo, ['config', '--local', '--get', 'branch.main.remote']).trim(), 'origin')
  assert.equal(git(repo, ['config', '--local', '--get', 'branch.main.merge']).trim(), 'refs/heads/main')
  assert.equal(
    git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).trim(),
    'origin/main',
  )
  // The very refusal the first pull produced no longer applies.
  assert.equal((await envelope(await call(GIT_SCM_ROUTES.pull, repoRequest))).ok, true)
})
