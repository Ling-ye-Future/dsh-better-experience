/**
 * Unit and real-git integration tests for pre-commit privacy & local-path scanning.
 *
 * Synthetic test fixtures are assembled dynamically so source privacy gates
 * never flag literal credential patterns or machine-specific paths in test code.
 * @module @local/dsh-git-scm/test/host/privacy
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { scanStagedDiffForPrivacy, formatPrivacyFindings } from '#lib/host/privacy.js'
import { GIT_SCM_ROUTES, type GitMutationValue } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, write } from './helpers.js'

after(cleanup)

async function hostWithConfig(
  workspaceRoot: string,
  config: Record<string, unknown> = {},
): Promise<{
  call: ReturnType<typeof makeContext>['call']
}> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider } = makeSubprocess()
  const context = makeContext({ cwd: workspaceRoot, subprocess: provider })
  registerGitScmRoutes(context.ctx, config)
  return { call: context.call }
}

test('scanStagedDiffForPrivacy flags credentials and machine paths on added lines only, without echoing raw values', () => {
  const fakeKeyHeader = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ')
  const fakeToken = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
  const fakeLocalPath = ['', 'Users', 'teammate', 'work', 'repo'].join('/')
  const fixtureSafePath = ['', 'home', 'user', 'project'].join('/')

  const diff = [
    'diff --git a/src/config.ts b/src/config.ts',
    '--- a/src/config.ts',
    '+++ b/src/config.ts',
    '@@ -1,2 +1,4 @@',
    `-${fakeToken}`,
    `+export const token = '${fakeToken}'`,
    `+export const key = '${fakeKeyHeader}'`,
    `+export const dir = '${fakeLocalPath}'`,
    'diff --git a/tests/example.test.ts b/tests/example.test.ts',
    '--- a/tests/example.test.ts',
    '+++ b/tests/example.test.ts',
    '@@ -1,0 +1,2 @@',
    `+const sample = '${fixtureSafePath}'`,
    `+const api_key = 'placeholder_example_value_123456'`,
  ].join('\n')

  const findings = scanStagedDiffForPrivacy(diff)
  assert.equal(findings.length, 3)
  assert.deepEqual(findings, [
    { path: 'src/config.ts', line: 1, category: 'possible embedded credential' },
    { path: 'src/config.ts', line: 2, category: 'possible embedded credential' },
    { path: 'src/config.ts', line: 3, category: 'possible machine-specific absolute path' },
  ])

  const formatted = formatPrivacyFindings(findings)
  assert.doesNotMatch(formatted, new RegExp(fakeToken))
  assert.doesNotMatch(formatted, /teammate/)
  assert.match(formatted, /src\/config\.ts:1: possible embedded credential/)
  assert.match(formatted, /src\/config\.ts:3: possible machine-specific absolute path/)
})

test('commit soft-blocks on staged privacy findings, allows explicit allowPrivacyBypass, and respects privacyCheckBeforeCommit: false', async () => {
  const repo = makeRepo('privacy-guard')
  write(repo, 'readme.txt', 'hello\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'init'])

  const fakeLocalPath = ['', 'Users', 'teammate', 'secret-project'].join('/')
  write(repo, 'src.txt', `root=${fakeLocalPath}\n`)
  git(repo, ['add', 'src.txt'])

  const { call } = await hostWithConfig(repo)

  // 1. Default commit soft-blocks with git-scm/privacy-findings and sanitized detail
  const blocked = await envelope<GitMutationValue>(
    await call(GIT_SCM_ROUTES.commit, {
      sessionId: 's1',
      repoId: '.',
      message: 'add config',
    }),
  )
  assert.equal(blocked.ok, false)
  if (!blocked.ok) {
    assert.equal(blocked.code, 'git-scm/privacy-findings')
    assert.match(blocked.detail ?? '', /src\.txt:1: possible machine-specific absolute path/)
    assert.doesNotMatch(blocked.detail ?? '', /teammate/)
  }

  // 2. Explicit second-step confirmation succeeds
  const bypassed = await envelope<GitMutationValue>(
    await call(GIT_SCM_ROUTES.commit, {
      sessionId: 's1',
      repoId: '.',
      message: 'add config',
      allowPrivacyBypass: true,
    }),
  )
  assert.equal(bypassed.ok, true)

  // 3. Disabling privacyCheckBeforeCommit skips scan
  write(repo, 'src2.txt', `root=${fakeLocalPath}\n`)
  git(repo, ['add', 'src2.txt'])
  const { call: disabledCall } = await hostWithConfig(repo, { privacyCheckBeforeCommit: false })
  const direct = await envelope<GitMutationValue>(
    await disabledCall(GIT_SCM_ROUTES.commit, {
      sessionId: 's1',
      repoId: '.',
      message: 'skip privacy check',
    }),
  )
  assert.equal(direct.ok, true)
})
