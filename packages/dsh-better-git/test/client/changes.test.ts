/**
 * Tests for the change-list presentation rules.
 *
 * Grouping, path splitting, status badges, and the discard guard are the decisions
 * that decide what the user is offered, so they are tested without a DOM.
 * @module @local/dsh-git-scm/test/client/changes
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  branchLabel,
  canDiscard,
  canStage,
  canUnstage,
  changeIdentity,
  changeCount,
  countTotal,
  discardablePaths,
  groupChanges,
  groupLabelKey,
  groupOf,
  groupPaths,
  sameChange,
  splitPath,
  statusLabelKey,
  statusLetter,
  GIT_CHANGE_GROUP_ORDER,
} from '#lib/client/changes.js'
import type { GitChangeEntry, GitRepositorySnapshot } from '#lib/shared/index.js'

/** Build one change entry with only the fields under test spelled out. */
function entry(
  path: string,
  area: GitChangeEntry['area'],
  status: GitChangeEntry['status'],
): GitChangeEntry {
  return { path, area, status }
}

test('groupOf: untracked and conflicted win over the area', () => {
  assert.equal(groupOf(entry('a', 'worktree', 'untracked')), 'untracked')
  assert.equal(groupOf(entry('a', 'worktree', 'conflicted')), 'conflicted')
  assert.equal(groupOf(entry('a', 'staged', 'modified')), 'staged')
  assert.equal(groupOf(entry('a', 'worktree', 'modified')), 'worktree')
})

test('groupOf: an untracked entry reported as staged still lands in untracked', () => {
  // The Host should never produce this, but grouping by status first is what makes
  // the answer stable if it ever does.
  assert.equal(groupOf(entry('a', 'staged', 'untracked')), 'untracked')
  assert.equal(groupOf(entry('a', 'staged', 'conflicted')), 'conflicted')
})

test('groupChanges: splits into four groups in the fixed display order', () => {
  const groups = groupChanges([
    entry('conflict.txt', 'worktree', 'conflicted'),
    entry('new.txt', 'worktree', 'untracked'),
    entry('staged.txt', 'staged', 'modified'),
    entry('edited.txt', 'worktree', 'modified'),
  ])
  assert.deepEqual(
    groups.map((group) => group.id),
    ['staged', 'worktree', 'untracked', 'conflicted'],
  )
  assert.deepEqual(groups[0]?.entries.map((row) => row.path), ['staged.txt'])
  assert.deepEqual(groups[1]?.entries.map((row) => row.path), ['edited.txt'])
  assert.deepEqual(groups[2]?.entries.map((row) => row.path), ['new.txt'])
  assert.deepEqual(groups[3]?.entries.map((row) => row.path), ['conflict.txt'])
})

test('groupChanges: empty groups are dropped', () => {
  const groups = groupChanges([entry('a', 'worktree', 'modified')])
  assert.deepEqual(
    groups.map((group) => group.id),
    ['worktree'],
  )
  assert.deepEqual(groupChanges([]), [])
})

test('groupChanges: one path in both areas appears in both groups', () => {
  const groups = groupChanges([
    entry('both.txt', 'staged', 'modified'),
    entry('both.txt', 'worktree', 'modified'),
  ])
  assert.deepEqual(
    groups.map((group) => group.id),
    ['staged', 'worktree'],
  )
  assert.equal(groups[0]?.entries[0]?.path, 'both.txt')
  assert.equal(groups[1]?.entries[0]?.path, 'both.txt')
})

test('groupChanges: entries keep the order the Host delivered', () => {
  const groups = groupChanges([
    entry('z.txt', 'worktree', 'modified'),
    entry('a.txt', 'worktree', 'modified'),
  ])
  assert.deepEqual(
    groups[0]?.entries.map((row) => row.path),
    ['z.txt', 'a.txt'],
  )
})

test('GIT_CHANGE_GROUP_ORDER covers every group id exactly once', () => {
  assert.deepEqual([...GIT_CHANGE_GROUP_ORDER].sort(), ['conflicted', 'staged', 'untracked', 'worktree'])
})

test('changeIdentity: distinguishes the same path in two areas', () => {
  const staged = entry('a.txt', 'staged', 'modified')
  const worktree = entry('a.txt', 'worktree', 'modified')
  assert.notEqual(changeIdentity(staged), changeIdentity(worktree))
  assert.equal(changeIdentity(staged), changeIdentity(entry('a.txt', 'staged', 'deleted')))
  assert.equal(sameChange(staged, entry('a.txt', 'staged', 'added')), true)
  assert.equal(sameChange(staged, worktree), false)
})

test('splitPath: separates the directory part from the file name', () => {
  assert.deepEqual(splitPath('src/client/store.ts'), { dir: 'src/client/', base: 'store.ts' })
  assert.deepEqual(splitPath('README.md'), { dir: '', base: 'README.md' })
  assert.deepEqual(splitPath('a/'), { dir: 'a/', base: '' })
})

test('statusLetter: uses git porcelain letters, with a distinct conflict mark', () => {
  assert.equal(statusLetter('added'), 'A')
  assert.equal(statusLetter('modified'), 'M')
  assert.equal(statusLetter('deleted'), 'D')
  assert.equal(statusLetter('renamed'), 'R')
  assert.equal(statusLetter('copied'), 'C')
  assert.equal(statusLetter('untracked'), 'U')
  assert.equal(statusLetter('conflicted'), '!')
  assert.equal(statusLetter('unknown'), '?')
})

test('every status has a distinct label key and every group a distinct label key', () => {
  const statuses: GitChangeEntry['status'][] = [
    'added',
    'modified',
    'deleted',
    'renamed',
    'copied',
    'untracked',
    'conflicted',
    'unknown',
  ]
  const statusKeys = statuses.map((status) => statusLabelKey(status))
  assert.equal(new Set(statusKeys).size, statuses.length, 'status label keys must not collide')
  const groupKeys = GIT_CHANGE_GROUP_ORDER.map((group) => groupLabelKey(group))
  assert.equal(new Set(groupKeys).size, GIT_CHANGE_GROUP_ORDER.length, 'group label keys must not collide')
  assert.ok(
    statusKeys.every((key) => key !== undefined) && groupKeys.every((key) => key !== undefined),
    'every key must resolve',
  )
})

test('canDiscard: never offered for an untracked or conflicted path', () => {
  assert.equal(canDiscard(entry('a', 'worktree', 'modified')), true)
  assert.equal(canDiscard(entry('a', 'worktree', 'deleted')), true)
  assert.equal(canDiscard(entry('a', 'worktree', 'untracked')), false, 'discarding would delete the file')
  assert.equal(canDiscard(entry('a', 'worktree', 'conflicted')), false)
  assert.equal(canDiscard(entry('a', 'staged', 'modified')), false, 'the index side has nothing to restore')
})

test('canStage and canUnstage follow the area', () => {
  assert.equal(canStage(entry('a', 'worktree', 'modified')), true)
  assert.equal(canStage(entry('a', 'worktree', 'untracked')), true)
  assert.equal(canStage(entry('a', 'staged', 'modified')), false)
  assert.equal(canUnstage(entry('a', 'staged', 'modified')), true)
  assert.equal(canUnstage(entry('a', 'worktree', 'modified')), false)
})

test('discardablePaths: keeps only paths with a discardable row', () => {
  const changes = [
    entry('tracked.txt', 'worktree', 'modified'),
    entry('new.txt', 'worktree', 'untracked'),
    entry('staged.txt', 'staged', 'modified'),
  ]
  assert.deepEqual(discardablePaths(changes, ['tracked.txt', 'new.txt', 'staged.txt']), ['tracked.txt'])
  assert.deepEqual(discardablePaths(changes, []), [])
  assert.deepEqual(discardablePaths(changes, ['absent.txt']), [])
})

test('discardablePaths: a path tracked on both sides is discardable', () => {
  const changes = [
    entry('both.txt', 'staged', 'modified'),
    entry('both.txt', 'worktree', 'modified'),
  ]
  assert.deepEqual(discardablePaths(changes, ['both.txt']), ['both.txt'])
})

test('groupPaths: de-duplicates while keeping order', () => {
  const groups = groupChanges([
    entry('b.txt', 'worktree', 'modified'),
    entry('a.txt', 'worktree', 'modified'),
    entry('b.txt', 'worktree', 'modified'),
  ])
  const group = groups[0]
  assert.ok(group)
  assert.deepEqual(groupPaths(group), ['b.txt', 'a.txt'])
})

test('branchLabel: a detached HEAD is the only nameless case', () => {
  /** Extra branch fields, as explicit options rather than a `Partial` spread. */
  const snapshot = (extra: {
    readonly branch?: string
    readonly detached?: boolean
    readonly unborn?: boolean
  }): GitRepositorySnapshot => {
    const value: {
      repoId: string
      name: string
      changes: readonly GitChangeEntry[]
      counts: { staged: number; worktree: number; untracked: number; conflicted: number }
      hasStagedChanges: boolean
      branch?: string
      detached?: boolean
      unborn?: boolean
    } = {
      repoId: 'r',
      name: 'r',
      changes: [],
      counts: { staged: 0, worktree: 0, untracked: 0, conflicted: 0 },
      hasStagedChanges: false,
    }
    if (extra.branch !== undefined) value.branch = extra.branch
    if (extra.detached !== undefined) value.detached = extra.detached
    if (extra.unborn !== undefined) value.unborn = extra.unborn
    return value
  }
  assert.deepEqual(branchLabel(snapshot({ branch: 'main' })), { key: 'branch.name', params: { name: 'main' } })
  assert.deepEqual(branchLabel(snapshot({ detached: true })), { key: 'branch.detached', params: {} })
  // An unborn branch keeps its name: `git init` puts the repository on a real
  // branch, and hiding the name would tell the user less than git does.
  assert.deepEqual(branchLabel(snapshot({ branch: 'main', unborn: true })), {
    key: 'branch.name',
    params: { name: 'main' },
  })
  // Only a repository that reports no name at all falls back to the note.
  assert.deepEqual(branchLabel(snapshot({ unborn: true })), { key: 'branch.unborn', params: {} })
  assert.deepEqual(branchLabel(snapshot({})), { key: 'branch.unborn', params: {} })
  assert.deepEqual(branchLabel(snapshot({ branch: '' })), { key: 'branch.unborn', params: {} })
  assert.deepEqual(
    branchLabel(snapshot({ branch: 'main', detached: true })),
    { key: 'branch.detached', params: {} },
    'detached wins over a stale branch name',
  )
})

test('changeCount and countTotal agree with the rows', () => {
  const changes = [entry('a', 'staged', 'modified'), entry('b', 'worktree', 'untracked')]
  assert.equal(changeCount(changes), 2)
  assert.equal(countTotal({ staged: 1, worktree: 0, untracked: 1, conflicted: 0 }), 2)
})
