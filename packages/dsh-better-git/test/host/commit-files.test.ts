/**
 * Integration tests for batch A's commit browsing routes — `commitFiles` and
 * `commitDiff` — against **real git**.
 *
 * Both routes answer a question about one commit rather than about the working
 * tree, and the property under test is the comparison they make: a commit is
 * always diffed against its **first parent**, or against the empty tree when it
 * has none. That single rule is what makes a merge commit report only what the
 * merged-in side introduced, and what makes a root commit report its whole tree
 * instead of an empty list. The `-z` parsing is exercised alongside it, because
 * the rename record is the one shape a naive field split gets wrong.
 *
 * Every case here builds a real repository and asserts on git's actual output;
 * the only substituted piece is the transport to the process, which cannot
 * exist outside the DSH runtime.
 * @module @local/dsh-git-scm/test/host/commit-files
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import type { GitCommitDiffValue, GitCommitFilesValue, GitShowFileValue } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, write } from './helpers.js'

after(cleanup)

/** A context wired to real git and the plugin's routes. */
async function host(
  workspaceRoot: string,
  config: { maxDiffBytes?: number } = {},
): Promise<{
  call: ReturnType<typeof makeContext>['call']
  commands: ReturnType<typeof makeSubprocess>['commands']
}> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider, commands } = makeSubprocess()
  const context = makeContext({ cwd: workspaceRoot, subprocess: provider })
  registerGitScmRoutes(context.ctx, config)
  return { call: context.call, commands }
}

/** One commit-files request, naming the fixed session/repo the harness resolves. */
function filesRequest(commit: string): { sessionId: string; repoId: string; commit: string } {
  return { sessionId: 's1', repoId: '.', commit }
}

/** One commit-diff request, naming the fixed session/repo the harness resolves. */
function diffRequest(
  commit: string,
  path: string,
): { sessionId: string; repoId: string; commit: string; path: string } {
  return { sessionId: 's1', repoId: '.', commit, path }
}

/** Commit everything currently staged under a message, returning the new hash. */
function commitAll(repo: string, message: string): string {
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', message])
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

test('commitFiles reports every touched path with its status and rename source', async () => {
  // The multi-status case in one commit: an add, a modify, a delete, and a
  // rename that must carry its ORIGINAL path in `from`. The rename is the
  // interesting record — `git diff-tree -z` prints `R100\0old\0new\0`, so a
  // parser that reads one path per status letter mis-aligns everything after it.
  const repo = makeRepo('commit-files-mixed')
  write(repo, 'a.txt', 'one\n')
  write(repo, 'sub/b.txt', 'bee\n')
  write(repo, 'old/name.txt', 'movable\n')
  const first = commitAll(repo, 'initial')

  write(repo, 'a.txt', 'one changed\n')
  write(repo, 'sub/c.txt', 'see\n')
  git(repo, ['mv', 'old/name.txt', 'renamed.txt'])
  git(repo, ['rm', '--quiet', 'sub/b.txt'])
  const second = commitAll(repo, 'mixed changes')

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(second)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  // Sorted by path, which is what the route promises and what a list UI wants.
  // Every count below is the real one git reports for the edit that built this
  // commit, spelled out so a wrong count is a failure rather than a surprise:
  //   a.txt        `one` -> `one changed`  => +1 -1
  //   renamed.txt  `git mv`, content kept  => +0 -0 (a real count, not absence)
  //   sub/b.txt    deleted outright        => +0 -1
  //   sub/c.txt    created with one line   => +1 -0
  assert.deepEqual(result.value.files, [
    { path: 'a.txt', status: 'modified', additions: 1, deletions: 1 },
    { path: 'renamed.txt', status: 'renamed', from: 'old/name.txt', additions: 0, deletions: 0 },
    { path: 'sub/b.txt', status: 'deleted', additions: 0, deletions: 1 },
    { path: 'sub/c.txt', status: 'added', additions: 1, deletions: 0 },
  ])

  // The control: the first commit's own list is a different answer, so the
  // route is genuinely reading the commit it was handed. It is also a root
  // commit, so each file is counted against the empty tree: one line added,
  // nothing removed.
  const firstResult = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(first)),
  )
  assert.equal(firstResult.ok, true)
  if (!firstResult.ok) return
  assert.deepEqual(firstResult.value.files, [
    { path: 'a.txt', status: 'added', additions: 1, deletions: 0 },
    { path: 'old/name.txt', status: 'added', additions: 1, deletions: 0 },
    { path: 'sub/b.txt', status: 'added', additions: 1, deletions: 0 },
  ])
})

test('SHA-256 commit actions use a full 64-character ID and resolve its first parent', async () => {
  const repo = makeRepo('sha256-commit', 'main', 'sha256')
  write(repo, 'a.txt', 'before\n')
  const first = commitAll(repo, 'before')
  write(repo, 'a.txt', 'after\n')
  const second = commitAll(repo, 'after')
  assert.equal(second.length, 64)
  const { call } = await host(repo)
  const files = await envelope<GitCommitFilesValue>(await call(GIT_SCM_ROUTES.commitFiles, filesRequest(second)))
  assert.ok(files.ok)
  assert.deepEqual(files.value.files, [{ path: 'a.txt', status: 'modified', additions: 1, deletions: 1 }])
  const diff = await envelope<GitCommitDiffValue>(await call(GIT_SCM_ROUTES.commitDiff, diffRequest(second.slice(0, 12), 'a.txt')))
  assert.ok(diff.ok)
  assert.equal(diff.value.commit, second)
  assert.equal(diff.value.parent, first)
  assert.match(diff.value.text, /^-before$/m)
  assert.match(diff.value.text, /^[+]after$/m)
  const show = await envelope<GitShowFileValue>(await call(GIT_SCM_ROUTES.showFile, { sessionId: 's1', repoId: '.', rev: first, path: 'a.txt' }))
  assert.ok(show.ok)
  assert.equal(show.value.text, 'before\n')
  const blob = git(repo, ['rev-parse', 'HEAD:a.txt']).trim()
  const invalid = await envelope(await call(GIT_SCM_ROUTES.commitFiles, filesRequest(blob)))
  assert.equal(invalid.ok, false)
  if (!invalid.ok) assert.equal(invalid.code, 'git-scm/commit-not-found')
  assert.ok((await envelope(await call(GIT_SCM_ROUTES.revert, { sessionId: 's1', repoId: '.', hash: second }))).ok)
  assert.equal(git(repo, ['show', 'HEAD:a.txt']), 'before\n')
  assert.ok((await envelope(await call(GIT_SCM_ROUTES.reset, { sessionId: 's1', repoId: '.', hash: first, mode: 'soft' }))).ok)
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), first)
})

test('commitFiles on a root commit lists the whole tree, not an empty list', async () => {
  // A root commit has no parent, so the naive `diff-tree <parent> <commit>` has
  // no first argument to give. `--root` is what makes this answer the tree the
  // commit introduced; without it git prints nothing at all and the very first
  // commit of every repository would look empty.
  const repo = makeRepo('commit-files-root')
  write(repo, 'a.txt', 'one\n')
  write(repo, 'nested/deep/c.txt', 'deep\n')
  const root = commitAll(repo, 'root')
  assert.equal(
    git(repo, ['rev-list', '--max-parents=0', 'HEAD']).trim(),
    root,
    'the fixture must really be a root commit, or this test proves nothing',
  )

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(root)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  // Against the empty tree every file is entirely new, so each count is the
  // file's own line count and nothing is deleted.
  assert.deepEqual(result.value.files, [
    { path: 'a.txt', status: 'added', additions: 1, deletions: 0 },
    { path: 'nested/deep/c.txt', status: 'added', additions: 1, deletions: 0 },
  ])
})

test('commitFiles on a merge compares against the FIRST parent only', async () => {
  // This is the semantics the whole route rests on. A merge commit has two
  // parents, and the branch that was merged in contributed its own commit —
  // which the history view lists separately. Reporting the second parent's
  // files here too would double-report them, so the file list must be exactly
  // what the merge brought in relative to main.
  const repo = makeRepo('commit-files-merge')
  write(repo, 'base.txt', 'base\n')
  commitAll(repo, 'base')

  git(repo, ['checkout', '-q', '-b', 'feature'])
  write(repo, 'feature.txt', 'feature\n')
  commitAll(repo, 'feature work')

  git(repo, ['checkout', '-q', 'main'])
  write(repo, 'main.txt', 'main\n')
  commitAll(repo, 'main work')

  // `--no-ff` guarantees a real merge commit (two parents) rather than a
  // fast-forward, which is the only shape that has a first parent to choose.
  git(repo, ['merge', '--no-ff', '--no-edit', 'feature'])
  const merge = git(repo, ['rev-parse', 'HEAD']).trim()
  assert.equal(
    git(repo, ['rev-list', '--parents', '-n', '1', merge]).trim().split(' ').length,
    3,
    'the fixture must have a two-parent merge commit',
  )

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(merge)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  // Only the feature side: `feature.txt` came in, and `main.txt` — which the
  // first parent already had — must NOT appear. The count is taken against that
  // same first parent, so the file reads as one line added and none removed.
  assert.deepEqual(result.value.files, [
    { path: 'feature.txt', status: 'added', additions: 1, deletions: 0 },
  ])
})

test('commitFiles on an empty commit returns an empty list', async () => {
  // `git commit --allow-empty` is a real commit that touched nothing. The
  // honest answer is an empty array, not a failure and not a phantom entry.
  const repo = makeRepo('commit-files-empty')
  write(repo, 'a.txt', 'one\n')
  commitAll(repo, 'initial')
  git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'nothing at all'])
  const empty = git(repo, ['rev-parse', 'HEAD']).trim()

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(empty)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [])
})

// ── line counts ──────────────────────────────────────────────────────────────

test('commitFiles counts a modify, an add, and a delete exactly as git does', async () => {
  // The counts come from a second `--numstat` read joined to the status list by
  // path, so each number is asserted against the edit that produced it. `kept`
  // changes one line of three, `fresh` arrives whole, and `gone` leaves whole:
  // three different shapes of record, each with its own expected pair.
  const repo = makeRepo('commit-files-counts')
  write(repo, 'kept.txt', 'alpha\nbeta\ngamma\n')
  write(repo, 'gone.txt', 'first\nsecond\n')
  commitAll(repo, 'initial')

  write(repo, 'kept.txt', 'alpha\nBETA\ngamma\n')
  write(repo, 'fresh.txt', 'new one\nnew two\nnew three\n')
  git(repo, ['rm', '--quiet', 'gone.txt'])
  const second = commitAll(repo, 'counted changes')

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(second)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [
    // One of three lines rewritten: the old line is a deletion, the new an add.
    { path: 'fresh.txt', status: 'added', additions: 3, deletions: 0 },
    // Removed from the tree, so all of its two lines are deletions.
    { path: 'gone.txt', status: 'deleted', additions: 0, deletions: 2 },
    { path: 'kept.txt', status: 'modified', additions: 1, deletions: 1 },
  ])
})

test('commitFiles leaves the counts ABSENT for a binary body, never 0', async () => {
  // `--numstat` prints `-\t-\t` for a body git will not count, which is not the
  // same statement as `0\t0\t`. A `0` would claim the file changed by nothing;
  // absence says "git could not count this", which is the truth for a binary.
  // The `in` checks are the point of the case: `undefined` alone would also pass
  // for a field that was written out as `undefined`, which the contract forbids.
  const repo = makeRepo('commit-files-binary-counts')
  write(repo, 'keep.txt', 'keep\n')
  commitAll(repo, 'initial')
  writeFileSync(join(repo, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]), 'binary')
  write(repo, 'text.txt', 'text\n')
  const adding = commitAll(repo, 'add a binary and a text file')

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(adding)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [
    { path: 'blob.bin', status: 'added' },
    { path: 'text.txt', status: 'added', additions: 1, deletions: 0 },
  ])

  const binary = result.value.files.find((entry) => entry.path === 'blob.bin')
  assert.notEqual(binary, undefined)
  assert.equal('additions' in (binary as object), false, 'a binary body has NO additions field')
  assert.equal('deletions' in (binary as object), false, 'a binary body has NO deletions field')
  assert.equal(binary?.additions, undefined)
  assert.equal(binary?.deletions, undefined)
  // And the text file beside it in the same commit is counted, so the absence
  // above is about the binary body rather than about the route failing to count.
  const text = result.value.files.find((entry) => entry.path === 'text.txt')
  assert.equal(text?.additions, 1, 'the text file in the same commit is still counted')
})

test('commitFiles counts a rename that also changed content', async () => {
  // A rename record is `N\tM\t\0<old>\0<new>`, so a parser that reads one path
  // per record would key the counts by the OLD name and leave the rename it
  // actually listed uncounted. The content change is what makes the pair
  // non-zero, so a key of the wrong path cannot accidentally pass.
  const repo = makeRepo('commit-files-rename-counts')
  write(repo, 'before.txt', 'one\ntwo\nthree\n')
  commitAll(repo, 'initial')

  git(repo, ['mv', 'before.txt', 'after.txt'])
  write(repo, 'after.txt', 'one\nTWO\nthree\n')
  const renamed = commitAll(repo, 'rename and edit')

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(renamed)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [
    {
      path: 'after.txt',
      status: 'renamed',
      from: 'before.txt',
      additions: 1,
      deletions: 1,
    },
  ])
})

test('commitFiles reports 0/0 for a pure rename, which is a count and not absence', async () => {
  // The counterpart to the binary case above. A file that moved without changing
  // is a file git CAN count: the honest answer is that it gained nothing and
  // lost nothing. Both fields must therefore be present and equal to 0 — an
  // absent field here would be indistinguishable from a binary body.
  const repo = makeRepo('commit-files-pure-rename')
  write(repo, 'original.txt', 'unchanged\n')
  commitAll(repo, 'initial')

  git(repo, ['mv', 'original.txt', 'moved.txt'])
  const moved = commitAll(repo, 'pure rename')

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(moved)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [
    { path: 'moved.txt', status: 'renamed', from: 'original.txt', additions: 0, deletions: 0 },
  ])

  const entry = result.value.files[0]
  assert.equal('additions' in (entry as object), true, 'a pure rename HAS an additions field')
  assert.equal('deletions' in (entry as object), true, 'a pure rename HAS a deletions field')
})

test('commitFiles counts a root commit against the empty tree', async () => {
  // `--root` makes the counts comparable at all: without it git prints no
  // records and every file of the very first commit would come back uncounted.
  // Each count is the file's own length, since the other side is empty.
  const repo = makeRepo('commit-files-root-counts')
  write(repo, 'one.txt', 'a\nb\nc\n')
  write(repo, 'nested/two.txt', 'only\n')
  const root = commitAll(repo, 'root')

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(root)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [
    { path: 'nested/two.txt', status: 'added', additions: 1, deletions: 0 },
    { path: 'one.txt', status: 'added', additions: 3, deletions: 0 },
  ])
  for (const entry of result.value.files) {
    assert.equal(typeof entry.additions, 'number', `${entry.path} must carry a count on a root commit`)
    assert.equal(entry.deletions, 0)
  }
})

test('commitFiles counts a merge against its first parent, like its file list', async () => {
  // The counts must come from the same comparison as the statuses. The feature
  // branch added `feature.txt` and then edited it, so against the merge's first
  // parent (main) the file is entirely new: its whole final body is additions.
  // Counting against the second parent instead would report the one-line edit,
  // which is exactly the discrepancy this case rules out.
  const repo = makeRepo('commit-files-merge-counts')
  write(repo, 'base.txt', 'base\n')
  commitAll(repo, 'base')

  git(repo, ['checkout', '-q', '-b', 'feature'])
  write(repo, 'feature.txt', 'first\n')
  commitAll(repo, 'feature work')
  write(repo, 'feature.txt', 'first\nsecond\n')
  commitAll(repo, 'feature edit')

  git(repo, ['checkout', '-q', 'main'])
  write(repo, 'main.txt', 'main\n')
  commitAll(repo, 'main work')

  git(repo, ['merge', '--no-ff', '--no-edit', 'feature'])
  const merge = git(repo, ['rev-parse', 'HEAD']).trim()
  assert.equal(
    git(repo, ['rev-list', '--parents', '-n', '1', merge]).trim().split(' ').length,
    3,
    'the fixture must have a two-parent merge commit',
  )

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(merge)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [
    { path: 'feature.txt', status: 'added', additions: 2, deletions: 0 },
  ])
})

test('commitFiles counts a path containing a space and non-ASCII characters', async () => {
  // The reason `-z` is used at all: without it git would quote these names and
  // the counts would be attached to a mangled path. A space, a non-ASCII name,
  // and a directory containing both exercise the same split.
  const repo = makeRepo('commit-files-odd-names')
  write(repo, 'plain.txt', 'plain\n')
  commitAll(repo, 'initial')

  write(repo, 'with space.txt', 'spaced\n')
  write(repo, '数据/中文名.txt', 'unicode\n')
  write(repo, '数据/space 目录/file.txt', 'both\n')
  const second = commitAll(repo, 'odd names')

  const { call } = await host(repo)
  const result = await envelope<GitCommitFilesValue>(
    await call(GIT_SCM_ROUTES.commitFiles, filesRequest(second)),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.deepEqual(result.value.files, [
    { path: 'with space.txt', status: 'added', additions: 1, deletions: 0 },
    { path: '数据/space 目录/file.txt', status: 'added', additions: 1, deletions: 0 },
    { path: '数据/中文名.txt', status: 'added', additions: 1, deletions: 0 },
  ])
})

test('commitFiles refuses revision expressions and non-object-ids', async () => {
  // The same injection fence the rollback routes use, for the same reason:
  // `git diff-tree <rev>` accepts a wide grammar, and a leading dash would be
  // read as an option. Each input is asserted against the SPECIFIC code it must
  // produce — a shape failure is `commit-not-found` (`resolveCommitHash` never
  // reaches git), and `123` is refused for being under the 4-character floor.
  const repo = makeRepo('commit-files-hostile')
  write(repo, 'a.txt', 'one\n')
  commitAll(repo, 'initial')
  write(repo, 'a.txt', 'two\n')
  commitAll(repo, 'second')
  const { call, commands } = await host(repo)

  const hostiles: ReadonlyArray<readonly [string, string]> = [
    ['HEAD~1', 'git-scm/commit-not-found'],
    ['--all', 'git-scm/commit-not-found'],
    ['zzzz', 'git-scm/commit-not-found'],
    ['123', 'git-scm/commit-not-found'],
  ]

  for (const [hostile, code] of hostiles) {
    const result = await envelope(await call(GIT_SCM_ROUTES.commitFiles, filesRequest(hostile)))
    assert.equal(result.ok, false, `${JSON.stringify(hostile)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, code, hostile)
    // The raw string must never arrive as an argv element. `rev-parse` is given
    // `${hash}^{commit}`, a different compound string, so even a valid object
    // id is only ever seen through that form.
    assert.ok(
      commands.every((command) => !command.argv.includes(hostile)),
      `git must never see ${JSON.stringify(hostile)} as an argument`,
    )
  }
})

test('commitDiff returns the change and echoes the canonical 40-character hash', async () => {
  // The echo matters: the client may send the abbreviated id its history page
  // showed it, and the answer must name the commit unambiguously.
  const repo = makeRepo('commit-diff-plain')
  write(repo, 'a.txt', 'one\n')
  commitAll(repo, 'initial')
  write(repo, 'a.txt', 'two\n')
  const second = commitAll(repo, 'second')

  const { call } = await host(repo)
  const result = await envelope<GitCommitDiffValue>(
    await call(GIT_SCM_ROUTES.commitDiff, diffRequest(second.slice(0, 8), 'a.txt')),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.commit, second, 'an abbreviated request must be echoed as the full hash')
  assert.equal(result.value.path, 'a.txt')
  assert.equal(result.value.binary, false)
  assert.equal(result.value.truncated, false)
  assert.match(result.value.text, /^--- /m, 'a unified diff names the old side')
  assert.match(result.value.text, /^\+\+\+ /m, 'a unified diff names the new side')
  assert.match(result.value.text, /^@@ /m, 'a unified diff carries a hunk header')
  assert.match(result.value.text, /^-one$/m)
  assert.match(result.value.text, /^\+two$/m)
})

test('commitDiff on a root commit shows the file being introduced', async () => {
  // The `--root` branch of the text read, which is a different argv shape from
  // the ordinary case: `diff-tree -p --root <commit> -- <path>` rather than
  // `diff <parent> <commit> -- <path>`.
  const repo = makeRepo('commit-diff-root')
  write(repo, 'a.txt', 'one\n')
  const root = commitAll(repo, 'root')

  const { call } = await host(repo)
  const result = await envelope<GitCommitDiffValue>(
    await call(GIT_SCM_ROUTES.commitDiff, diffRequest(root, 'a.txt')),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.commit, root)
  assert.match(result.value.text, /^\+one$/m, 'the whole file must be shown as added')
})

test('commitDiff of a deleted path shows the removal', async () => {
  // A deleted path is still a path the commit touched, so the diff must
  // resolve — a `git diff <a> <b> -- <gone>` that is refused or empty here
  // would make the delete row of the file list unopenable.
  const repo = makeRepo('commit-diff-deleted')
  write(repo, 'gone.txt', 'bye\n')
  write(repo, 'keep.txt', 'keep\n')
  commitAll(repo, 'initial')
  git(repo, ['rm', '--quiet', 'gone.txt'])
  const removal = commitAll(repo, 'remove gone')

  const { call } = await host(repo)
  const result = await envelope<GitCommitDiffValue>(
    await call(GIT_SCM_ROUTES.commitDiff, diffRequest(removal, 'gone.txt')),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.binary, false)
  assert.match(result.value.text, /^\-bye$/m, 'the removed line must appear in the diff')
})

test('commitDiff reports binary content as binary', async () => {
  // A NUL byte is what git itself uses to decide a body is binary. The route
  // must set `binary` from git's own marker rather than trying to render it.
  const repo = makeRepo('commit-diff-binary')
  write(repo, 'keep.txt', 'keep\n')
  commitAll(repo, 'initial')
  writeFileSync(join(repo, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]), 'binary')
  const adding = commitAll(repo, 'add binary')

  const { call } = await host(repo)
  const result = await envelope<GitCommitDiffValue>(
    await call(GIT_SCM_ROUTES.commitDiff, diffRequest(adding, 'blob.bin')),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.binary, true, 'a NUL-bearing body must be reported as binary')
  assert.match(result.value.text, /Binary files|GIT binary patch/, 'git\'s own marker must be carried through')
})

test('commitDiff refuses a path that escapes the repository root', async () => {
  // `assertRepoPath` is the first fence and refuses both a climbing `..` and an
  // absolute path before git is consulted at all.
  const repo = makeRepo('commit-diff-escape')
  write(repo, 'a.txt', 'one\n')
  const commit = commitAll(repo, 'initial')
  const { call } = await host(repo)

  for (const path of ['../x', '/abs', 'a/../../x', '']) {
    const result = await envelope(await call(GIT_SCM_ROUTES.commitDiff, diffRequest(commit, path)))
    assert.equal(result.ok, false, `${JSON.stringify(path)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, 'git-scm/path-outside-repository', path)
  }
})

test('commitDiff clips a body past the configured ceiling', async () => {
  // The ceiling is deployment policy, not a constant: the same request that
  // returns the whole diff under the default ceiling must come back clipped
  // when the Host is configured with a tiny one, and say so.
  const repo = makeRepo('commit-diff-clip')
  const long = Array.from({ length: 200 }, (_unused, index) => `line ${index}\n`).join('')
  write(repo, 'big.txt', long)
  commitAll(repo, 'initial')
  write(repo, 'big.txt', `${long}changed\n`)
  const second = commitAll(repo, 'second')

  const whole = await host(repo)
  const unclipped = await envelope<GitCommitDiffValue>(
    await whole.call(GIT_SCM_ROUTES.commitDiff, diffRequest(second, 'big.txt')),
  )
  assert.equal(unclipped.ok, true)
  if (!unclipped.ok) return
  assert.equal(unclipped.value.truncated, false, 'the default ceiling must return this body whole')

  const tiny = await host(repo, { maxDiffBytes: 32 })
  const clipped = await envelope<GitCommitDiffValue>(
    await tiny.call(GIT_SCM_ROUTES.commitDiff, diffRequest(second, 'big.txt')),
  )
  assert.equal(clipped.ok, true)
  if (!clipped.ok) return
  assert.equal(clipped.value.truncated, true, 'a 32-byte ceiling must clip a body this size')
  assert.ok(clipped.value.text.length <= 32, 'the retained text must respect the ceiling')
  // It keeps the HEAD of the diff, not the tail: the beginning of a change is
  // the useful part, which is why this read uses `runGitHead`.
  assert.match(clipped.value.text, /^diff --git /, 'the clipped body must keep the start of the diff')
})
