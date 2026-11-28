/**
 * Integration tests for the rollback routes — revert and reset — against **real
 * git**.
 *
 * The properties under test are the safety fences around two operations that
 * rewrite or extend history. Revert must append the inverse commit and never be
 * allowed to rewrite: it can only build on the current HEAD (`--no-edit`, no
 * `--abort`), and a conflict is a SUCCESS (`conflicted: true`) because git
 * already applied part of the change and `git revert --abort` would throw that
 * work away. Reset must refuse a commit the current branch cannot reach
 * (`git-scm/commit-unreachable`) so a reset can undo this branch's work but can
 * never silently move HEAD onto unrelated history. Both routes funnel every
 * caller-supplied "hash" through {@link resolveCommitHash}, which rejects
 * anything but a hex object id before git sees it — a revision expression,
 * an absolute path, or a leading dash would otherwise hand git an option or a
 * path it has no business reading.
 * @module @local/dsh-git-scm/test/host/rollback
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import type { GitResetValue, GitRevertValue } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, write } from './helpers.js'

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

/** One revert request, naming the fixed session/repo the harness resolves. */
function revertRequest(hash: string): { sessionId: string; repoId: string; hash: string } {
  return { sessionId: 's1', repoId: '.', hash }
}

/** One reset request, naming the fixed session/repo the harness resolves. */
function resetRequest(
  hash: string,
  mode: string,
): { sessionId: string; repoId: string; hash: string; mode: string } {
  return { sessionId: 's1', repoId: '.', hash, mode }
}

/** A repository whose only commit writes `a.txt` containing `one\n`. */
function repoWithA(label: string): string {
  const repo = makeRepo(label)
  write(repo, 'a.txt', 'one\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'A'])
  return repo
}

/** Append commit B, rewriting `a.txt` to `two\n`. Returns the hash of A. */
function appendB(repo: string): string {
  const headA = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'a.txt', 'two\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'B'])
  return headA
}

test('revert restores content and appends, never rewrites', async () => {
  const repo = repoWithA('revert-append')
  appendB(repo)
  const revertOf = git(repo, ['rev-parse', 'HEAD']).trim()
  const { call } = await host(repo)

  const result = await envelope<GitRevertValue>(
    await call(GIT_SCM_ROUTES.revert, revertRequest(revertOf)),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(result.value.conflicted, false)
  // The inverse of B is applied to the real worktree, not reconstructed.
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\n', 'the worktree must show reverted content')
  assert.equal(result.value.repository?.counts.worktree, 0, 'a clean revert must leave no change pending')
  // Revert appends the inverse commit on top of the current HEAD; it must
  // never amend or rewrite the history that produced it.
  assert.notEqual(git(repo, ['rev-parse', 'HEAD']).trim(), revertOf, 'revert must create a NEW commit')
  assert.equal(
    git(repo, ['log', '-1', '--pretty=%P']).trim(),
    revertOf,
    'the new commit must sit directly on the reverted commit',
  )
})

test('an abbreviated hash resolves and reverts the same commit', async () => {
  const repo = repoWithA('revert-abbrev')
  appendB(repo)
  const full = git(repo, ['rev-parse', 'HEAD']).trim()
  const { call } = await host(repo)

  const result = await envelope<GitRevertValue>(
    await call(GIT_SCM_ROUTES.revert, revertRequest(full.slice(0, 8))),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(result.value.conflicted, false)
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\n')
})

test('reverting a merge uses -m 1 and keeps the mainline side', async () => {
  const repo = repoWithA('revert-merge')
  // base `a.txt`, then two branches that add disjoint files so the merge is
  // clean — the merge commit itself is what is being reverted, not a text edit.
  git(repo, ['checkout', '-q', '-b', 'feature'])
  write(repo, 'f.txt', 'feature\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'feature work'])
  git(repo, ['checkout', '-q', 'main'])
  write(repo, 'm.txt', 'main\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'main work'])
  // `--no-ff` guarantees an actual merge commit (two parents) rather than a
  // fast-forward, which is the only kind `git revert` needs `-m` for.
  git(repo, ['merge', '--no-ff', '--no-edit', 'feature'])
  const merge = git(repo, ['rev-parse', 'HEAD']).trim()
  const { call } = await host(repo)

  const result = await envelope<GitRevertValue>(
    await call(GIT_SCM_ROUTES.revert, revertRequest(merge)),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(result.value.conflicted, false)
  // `-m 1` treats the mainline (main) as the side to keep, so the revert
  // undoes the feature branch's contribution: `f.txt` comes back out.
  assert.equal(existsSync(join(repo, 'f.txt')), false, 'the feature file must be removed by the -m 1 revert')
  assert.ok(existsSync(join(repo, 'm.txt')), 'the mainline file must survive the -m 1 revert')
})

test('a conflicting revert is a SUCCESS, not a failure, and keeps the markers', async () => {
  const repo = repoWithA('revert-conflict')
  // A one, B two, C three. Reverting B asks git to undo `two -> one`, but the
  // current tip is already `three`; git keeps one side, marks the merge and
  // exits non-zero — a real conflict with markers in the tree.
  write(repo, 'a.txt', 'two\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'B'])
  const reverting = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'a.txt', 'three\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'C'])
  const { call } = await host(repo)

  const result = await envelope<GitRevertValue>(
    await call(GIT_SCM_ROUTES.revert, revertRequest(reverting)),
  )

  assert.equal(result.ok, true, 'a conflict must NOT be reported as a route failure')
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(result.value.conflicted, true, 'the router the snapshot reading must recognise the conflict')
  assert.ok(
    result.value.repository && result.value.repository.counts.conflicted > 0,
    'the refreshed snapshot must report the conflicted path',
  )
  const content = readFileSync(join(repo, 'a.txt'), 'utf8')
  assert.match(content, /^<{7}|^>{7}/m, 'git must have left conflict markers in the tree (never --abort)')
})

test('hostile hashes never reach git', async () => {
  const repo = repoWithA('revert-hostile')
  const { call, commands } = await host(repo)

  // Every string that must be fenced out, and the code it must fail with.
  // `''` is caught by the empty-string check → invalid-request; every revision
  // expression, path, leading-dash option and oversize id fails the hex shape
  // check → commit-not-found; the well-formed 40-hex that names no object
  // passes the shape check but fails `rev-parse --verify` → commit-not-found.
  const hostiles: ReadonlyArray<readonly [string, string]> = [
    ['', 'git-scm/invalid-request'],
    ['HEAD~1', 'git-scm/commit-not-found'],
    ['main^', 'git-scm/commit-not-found'],
    ['--foo', 'git-scm/commit-not-found'],
    ['not-a-hash', 'git-scm/commit-not-found'],
    ['../../etc/passwd', 'git-scm/commit-not-found'],
    ['a'.repeat(41), 'git-scm/commit-not-found'],
    // A plausible 40-hex that no repository object satisfies.
    ['f'.repeat(40), 'git-scm/commit-not-found'],
  ]

  for (const [hostile, code] of hostiles) {
    const result = await envelope(await call(GIT_SCM_ROUTES.revert, revertRequest(hostile)))
    assert.equal(result.ok, false, `${JSON.stringify(hostile)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, code, hostile)
    // The injection fence: the caller's raw string must never arrive as an
    // argv element. `rev-parse --verify` is given `${hash}^{commit}` — a
    // different compound string — so even a real hash that git can only see
    // through that compound form, never bare.
    assert.ok(
      commands.every((command) => !command.argv.includes(hostile)),
      `git must never see ${JSON.stringify(hostile)} as an argument`,
    )
  }
})

test('reset --soft moves HEAD and keeps the change staged', async () => {
  const repo = repoWithA('reset-soft')
  const headA = appendB(repo)
  const { call } = await host(repo)

  const result = await envelope<GitResetValue>(
    await call(GIT_SCM_ROUTES.reset, resetRequest(headA, 'soft')),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  // --soft moves HEAD only: the index still holds B's tree (one staged step
  // ahead of A) while the worktree still matches the index.
  assert.ok(
    result.value.repository && result.value.repository.counts.staged > 0,
    '--soft must leave B\'s change staged',
  )
  assert.equal(result.value.repository?.counts.worktree, 0, '--soft must not touch the worktree')
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), headA, 'HEAD must have moved back to A')
})

test('reset --mixed un-stages the change and keeps the worktree', async () => {
  const repo = repoWithA('reset-mixed')
  const headA = appendB(repo)
  const { call } = await host(repo)

  const result = await envelope<GitResetValue>(
    await call(GIT_SCM_ROUTES.reset, resetRequest(headA, 'mixed')),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  // --mixed also resets the index to A, so B's edit is now only a worktree
  // change — staged goes to zero, worktree picks it up.
  assert.equal(result.value.repository?.counts.staged, 0, '--mixed must clear the index')
  assert.ok(
    result.value.repository && result.value.repository.counts.worktree > 0,
    '--mixed must leave the change as a worktree modification',
  )
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), headA, 'HEAD must have moved back to A')
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'two\n', '--mixed must not discard the worktree edit')
})

test('reset --hard restores the target tree', async () => {
  const repo = repoWithA('reset-hard')
  const headA = appendB(repo)
  const { call } = await host(repo)

  const result = await envelope<GitResetValue>(
    await call(GIT_SCM_ROUTES.reset, resetRequest(headA, 'hard')),
  )

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.applied, true)
  assert.equal(result.value.repository?.counts.staged, 0, '--hard must clear the index')
  assert.equal(result.value.repository?.counts.worktree, 0, '--hard must clear the worktree')
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\n', '--hard must restore A\'s content')
})

test('reset refuses a commit that is not reachable from this branch', async () => {
  const repo = repoWithA('reset-unreachable')
  // A commit living on another branch is a real object in this repository, so
  // it passes resolution — but it must still be refused, because resetting to
  // it would move HEAD onto history this branch has never contained.
  git(repo, ['checkout', '-q', '-b', 'other'])
  write(repo, 'other.txt', 'other\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', 'other work'])
  const otherHead = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['checkout', '-q', 'main'])
  const mainHead = git(repo, ['rev-parse', 'HEAD']).trim()
  const { call } = await host(repo)

  const result = await envelope(
    await call(GIT_SCM_ROUTES.reset, resetRequest(otherHead, 'mixed')),
  )

  assert.equal(result.ok, false, 'an unreachable commit must be refused')
  if (result.ok) return
  assert.equal(result.code, 'git-scm/commit-unreachable')
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), mainHead, 'refusal must leave HEAD untouched')
})

test('reset refuses a mode outside {soft, mixed, hard}', async () => {
  const repo = repoWithA('reset-bad-mode')
  // appendB leaves HEAD at B; capture it so the assertion can show a refusal
  // left HEAD untouched, and pass it (a real reachable commit) as the request
  // hash so the refusal is genuinely about the mode, not a bad hash.
  appendB(repo)
  const headBefore = git(repo, ['rev-parse', 'HEAD']).trim()
  const { call, commands } = await host(repo)

  for (const mode of ['nuclear', '']) {
    const result = await envelope(await call(GIT_SCM_ROUTES.reset, resetRequest(headBefore, mode)))
    assert.equal(result.ok, false, `${JSON.stringify(mode)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, 'git-scm/invalid-request', mode)
    assert.equal(
      git(repo, ['rev-parse', 'HEAD']).trim(),
      headBefore,
      `${JSON.stringify(mode)} must have refused before any reset`,
    )
    // The mode is interpolated into `--<mode>`, so an unvalidated value would
    // be an option-injection hole: nothing outside the closed set may be
    // spelled into that argument.
    assert.ok(commands.every((command) => !command.argv.includes(`--${mode}`)), `--${mode} must never reach git`)
  }
})

test('reset refuses a hash this repository has no commit for', async () => {
  const repo = repoWithA('reset-nonexistent')
  // appendB leaves HEAD at B; capture it so the refusal can be shown to leave
  // HEAD untouched.
  appendB(repo)
  const headBefore = git(repo, ['rev-parse', 'HEAD']).trim()
  const { call } = await host(repo)

  const result = await envelope(
    await call(GIT_SCM_ROUTES.reset, resetRequest('f'.repeat(40), 'mixed')),
  )

  assert.equal(result.ok, false, 'a nonexistent hash must be refused')
  if (result.ok) return
  assert.equal(result.code, 'git-scm/commit-not-found')
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), headBefore, 'refusal must leave HEAD untouched')
})