/**
 * Unit tests for the two pure functions the Host's safety depends on:
 * porcelain-v2 parsing and repository-relative path validation.
 *
 * Both are pure over their input, so these run on fixed strings — no
 * repository, no git process. That is deliberate: the awkward cases (a rename's
 * separate NUL-terminated original path, a path containing a space, a `..` that
 * would escape the root) are exactly the ones a real-repository test would be
 * unlikely to produce and expensive to construct.
 * @module @local/dsh-git-scm/test/host/parse
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parsePorcelainV2 } from '#lib/host/status.js'
import { assertRepoPaths, normalizeRepoPath } from '#lib/host/paths.js'
import { pathspecArgs } from '#lib/host/git.js'

/** Join records with NUL terminators, as `-z` emits them. */
function records(...fields: readonly string[]): string {
  return fields.map((field) => `${field}\0`).join('')
}

test('an ordinary record splits into a staged and a worktree entry', () => {
  const parsed = parsePorcelainV2(records('1 M. N... 100644 100644 100644 abc abc a.txt'))
  assert.deepEqual(parsed.changes, [{ path: 'a.txt', area: 'staged', status: 'modified' }])
  assert.equal(parsed.counts.staged, 1)
  assert.equal(parsed.counts.worktree, 0)
  assert.equal(parsed.hasStagedChanges, true)
})

test('a path staged and then modified yields two entries with different areas', () => {
  // This is the case the contract's `(path, area)` identity exists for.
  const parsed = parsePorcelainV2(records('1 MM N... 100644 100644 100644 abc abc a.txt'))
  assert.deepEqual(parsed.changes, [
    { path: 'a.txt', area: 'staged', status: 'modified' },
    { path: 'a.txt', area: 'worktree', status: 'modified' },
  ])
  assert.equal(parsed.counts.staged, 1)
  assert.equal(parsed.counts.worktree, 1)
})

test('every status character maps to the contract vocabulary', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['1 A. N... 100644 100644 100644 abc abc a.txt', 'added'],
    ['1 D. N... 100644 100644 100644 abc abc a.txt', 'deleted'],
    ['1 T. N... 100644 100644 100644 abc abc a.txt', 'modified'],
  ]
  for (const [record, expected] of cases) {
    const parsed = parsePorcelainV2(records(record))
    assert.equal(parsed.changes[0]?.status, expected, record)
  }
})

test('a rename carries its original path from the next NUL field', () => {
  const parsed = parsePorcelainV2(
    records('2 R. N... 100644 100644 100644 abc abc R100 new name.txt', 'old name.txt'),
  )
  assert.deepEqual(parsed.changes, [
    { path: 'new name.txt', area: 'staged', status: 'renamed', from: 'old name.txt' },
  ])
  // The original path must be consumed, not re-read as a record of its own.
  assert.equal(parsed.changes.length, 1)
})

test('a copy carries its original path too', () => {
  const parsed = parsePorcelainV2(
    records('2 C. N... 100644 100644 100644 abc abc C100 copy.txt', 'source.txt'),
  )
  assert.deepEqual(parsed.changes, [
    { path: 'copy.txt', area: 'staged', status: 'copied', from: 'source.txt' },
  ])
})

test('a conflict is one entry, counted as conflicted and not as worktree', () => {
  const parsed = parsePorcelainV2(
    records('u UU N... 100644 100644 100644 100644 abc abc abc c.txt'),
  )
  assert.deepEqual(parsed.changes, [{ path: 'c.txt', area: 'worktree', status: 'conflicted' }])
  assert.deepEqual(parsed.counts, { staged: 0, worktree: 0, untracked: 0, conflicted: 1 })
  assert.equal(parsed.hasStagedChanges, false)
})

test('an untracked path is counted as untracked, not as a worktree modification', () => {
  const parsed = parsePorcelainV2(records('? new.txt'))
  assert.deepEqual(parsed.changes, [{ path: 'new.txt', area: 'worktree', status: 'untracked' }])
  assert.deepEqual(parsed.counts, { staged: 0, worktree: 0, untracked: 1, conflicted: 0 })
})

test('a path containing a space survives parsing', () => {
  const parsed = parsePorcelainV2(records('1 .M N... 100644 100644 100644 abc abc a b c.txt'))
  assert.deepEqual(parsed.changes, [
    { path: 'a b c.txt', area: 'worktree', status: 'modified' },
  ])
})

test('a non-ASCII path survives parsing', () => {
  const parsed = parsePorcelainV2(records('1 .M N... 100644 100644 100644 abc abc 中文/文件.txt'))
  assert.deepEqual(parsed.changes, [
    { path: '中文/文件.txt', area: 'worktree', status: 'modified' },
  ])
})

test('an untracked directory keeps its trailing-slash-free path', () => {
  const parsed = parsePorcelainV2(records('? dir/'))
  assert.deepEqual(parsed.changes, [{ path: 'dir', area: 'worktree', status: 'untracked' }])
})

test('the branch header names the branch, and a detached HEAD is flagged', () => {
  const onBranch = parsePorcelainV2(
    records('# branch.oid abc', '# branch.head main', '# branch.upstream origin/main'),
  )
  assert.equal(onBranch.branch, 'main')
  assert.equal(onBranch.detached, false)
  assert.equal(onBranch.unborn, false)

  const detached = parsePorcelainV2(records('# branch.oid abc', '# branch.head (detached)'))
  assert.equal(detached.branch, undefined)
  assert.equal(detached.detached, true)
})

test('an unborn HEAD is recognized from the initial object id', () => {
  const parsed = parsePorcelainV2(records('# branch.oid (initial)', '# branch.head main'))
  assert.equal(parsed.unborn, true)
  // The parser reports what git said; `readRepositorySnapshot` applies the
  // contract's narrowing, which drops `branch` for an unborn branch.
  assert.equal(parsed.branch, 'main')
})

test('a branch with no upstream reports no upstream and is not an error', () => {
  const parsed = parsePorcelainV2(records('# branch.oid abc', '# branch.head main', '# branch.ab +0 -0'))
  assert.equal(parsed.branch, 'main')
  assert.equal(parsed.changes.length, 0)
  assert.equal(parsed.hasStagedChanges, false)
})

test('counts always agree with the change list', () => {
  const parsed = parsePorcelainV2(
    records(
      '# branch.head main',
      '1 M. N... 100644 100644 100644 abc abc staged.txt',
      '1 .M N... 100644 100644 100644 abc abc modified.txt',
      '1 MM N... 100644 100644 100644 abc abc both.txt',
      '? untracked.txt',
      'u UU N... 100644 100644 100644 100644 abc abc abc abc conflict.txt',
    ),
  )
  const counted =
    parsed.counts.staged + parsed.counts.worktree + parsed.counts.untracked + parsed.counts.conflicted
  assert.equal(counted, parsed.changes.length, 'every entry belongs to exactly one count')
  assert.equal(parsed.hasStagedChanges, parsed.counts.staged > 0)
  assert.deepEqual(parsed.counts, { staged: 2, worktree: 2, untracked: 1, conflicted: 1 })
})

test('staged entries come first, then the worktree area sorted by path', () => {
  const parsed = parsePorcelainV2(
    records(
      '1 .M N... 100644 100644 100644 abc abc z.txt',
      '1 M. N... 100644 100644 100644 abc abc b.txt',
      '? a.txt',
      '1 M. N... 100644 100644 100644 abc abc a.txt',
      '1 .M N... 100644 100644 100644 abc abc a.txt',
    ),
  )
  assert.deepEqual(
    parsed.changes.map((entry) => `${entry.area}:${entry.path}:${entry.status}`),
    [
      'staged:a.txt:modified',
      'staged:b.txt:modified',
      // Both worktree entries for a.txt, in the order git reported them: the
      // contract sorts by path, and a stable sort keeps untracked beside the
      // modification of the same path.
      'worktree:a.txt:untracked',
      'worktree:a.txt:modified',
      'worktree:z.txt:modified',
    ],
  )
})

test('ignored records are not part of the change list', () => {
  const parsed = parsePorcelainV2(records('! ignored.txt'))
  assert.deepEqual(parsed.changes, [])
})

test('an empty status parses to a clean repository', () => {
  const parsed = parsePorcelainV2('')
  assert.deepEqual(parsed.changes, [])
  assert.deepEqual(parsed.counts, { staged: 0, worktree: 0, untracked: 0, conflicted: 0 })
})

test('a path is normalized to a forward-slashed relative path', () => {
  assert.equal(normalizeRepoPath('a/b/c.txt'), 'a/b/c.txt')
  assert.equal(normalizeRepoPath('./a/b'), 'a/b')
  assert.equal(normalizeRepoPath('a//b'), 'a/b')
  assert.equal(normalizeRepoPath('a/./b'), 'a/b')
  assert.equal(normalizeRepoPath('a/b/../c'), 'a/c')
})

test('a path that would escape the repository root is refused', () => {
  for (const bad of ['..', '../a', 'a/../../b', '/etc/passwd', 'C:/Windows', 'C:\\Windows', 'a\\b', '', 'a\0b', '.', './']) {
    assert.equal(normalizeRepoPath(bad), undefined, `${JSON.stringify(bad)} must be refused`)
  }
})

test('a non-string path is refused rather than coerced', () => {
  for (const bad of [null, undefined, 42, {}, [], true]) {
    assert.equal(normalizeRepoPath(bad), undefined, `${JSON.stringify(bad)} must be refused`)
  }
})

test('an empty path list is an invalid request, not a path violation', () => {
  for (const bad of [[], 'a.txt', null, undefined]) {
    assert.throws(
      () => assertRepoPaths(bad, 'paths'),
      (error: unknown) => (error as { code?: string }).code === 'git-scm/invalid-request',
      `${JSON.stringify(bad)} must be an invalid-request failure`,
    )
  }
})

test('a bad member of a path list is a path violation', () => {
  assert.throws(
    () => assertRepoPaths(['ok.txt', '../escape.txt'], 'paths'),
    (error: unknown) => (error as { code?: string }).code === 'git-scm/path-outside-repository',
  )
})

test('a path list is normalized and de-duplicated in request order', () => {
  assert.deepEqual(assertRepoPaths(['b.txt', './a.txt', 'b.txt'], 'paths'), ['b.txt', 'a.txt'])
})

test('pathspec arguments always separate options from paths', () => {
  // A path beginning with `-` must be read as a path, never as an option.
  assert.deepEqual(pathspecArgs(['-rf.txt']), ['--', '-rf.txt'])
  assert.deepEqual(pathspecArgs(['a.txt', 'b.txt']), ['--', 'a.txt', 'b.txt'])
})
