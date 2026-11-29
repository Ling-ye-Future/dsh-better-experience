/**
 * Tests for the history view's controls, paging, and the ref lists.
 *
 * These cover the decisions that sit between what the user does — typing, choosing
 * a sort, picking a branch — and what actually goes on the wire. The point of most
 * of them is that a keystroke which changes nothing meaningful must not cancel a
 * read in flight, and that a value the controls hand back is never trusted.
 * @module @local/dsh-git-scm/test/client/history
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  GIT_HISTORY_DEFAULT_FILTERS,
  GIT_LOG_DEFAULT_DIRECTION,
  GIT_LOG_SORTS,
  GIT_REF_GROUP_ORDER,
  HISTORY_PAGE_SIZE,
  appendPage,
  authorMatches,
  branchFilterNames,
  buildHistoryQuery,
  commitMatches,
  compareNames,
  filterCommits,
  formatCommitDate,
  groupRefs,
  isGraphOrder,
  normalizeDirection,
  normalizeSort,
  refGroupLabelKey,
  refKindLabelKey,
  refLetter,
  refShortName,
  refsOf,
  relativeTime,
  sameFilters,
  shortHash,
  sortLabelKey,
  type GitHistoryFilters,
} from '#lib/client/history.js'
import type { GitLogCommit, GitRef, GitRefsValue, GitSortDirection } from '#lib/shared/index.js'

/** Build one commit with only the fields under test spelled out. */
function commit(hash: string, overrides: Partial<GitLogCommit> = {}): GitLogCommit {
  return {
    hash,
    abbreviatedHash: hash.slice(0, 7),
    parents: [],
    author: 'Ada Lovelace',
    authorEmail: 'ada@example.com',
    date: 1_700_000_000_000,
    subject: `subject ${hash}`,
    refs: [],
    ...overrides,
  }
}

/** Build one ref. */
function ref(name: string, kind: GitRef['kind'], overrides: Partial<GitRef> = {}): GitRef {
  return { name, kind, hash: 'a'.repeat(40), ...overrides }
}

/** Build the filters a test varies one field of. */
function filters(overrides: Partial<GitHistoryFilters> = {}): GitHistoryFilters {
  return { ...GIT_HISTORY_DEFAULT_FILTERS, ...overrides }
}

// ── Ordering ─────────────────────────────────────────────────────────────────

test('isGraphOrder: only the two orders that place a commit before its parents', () => {
  assert.equal(isGraphOrder('date', 'desc'), true, 'newest first is the order a log is drawn from')
  assert.equal(isGraphOrder('topological', 'asc'), false, 'oldest first puts parents above children')
  assert.equal(isGraphOrder('topological', 'desc'), true)
  assert.equal(isGraphOrder('date', 'asc'), false, 'oldest first puts parents above children')
  assert.equal(isGraphOrder('author', 'desc'), false, 'author order ignores time entirely')
  assert.equal(isGraphOrder('message', 'desc'), false)
})

test('normalizeSort: an unrecognized value falls back instead of reaching the wire', () => {
  for (const sort of GIT_LOG_SORTS) assert.equal(normalizeSort(sort), sort)
  assert.equal(normalizeSort(''), 'date')
  assert.equal(normalizeSort('--date-order'), 'date')
  assert.equal(normalizeSort('Date'), 'date', 'matching is exact, so a wrong case cannot be smuggled in')
})

test('normalizeDirection: only the literal asc is ascending', () => {
  assert.equal(normalizeDirection('asc'), 'asc')
  assert.equal(normalizeDirection('desc'), 'desc')
  assert.equal(normalizeDirection('ASC'), 'desc')
  assert.equal(normalizeDirection(''), 'desc')
})

test('every sort key has its own label key', () => {
  const keys = GIT_LOG_SORTS.map((sort) => sortLabelKey(sort))
  assert.equal(new Set(keys).size, keys.length, 'two sorts sharing a label would be indistinguishable')
})

test('the default is newest first, which is what a log means', () => {
  assert.equal(GIT_HISTORY_DEFAULT_FILTERS.sort, 'date')
  assert.equal(GIT_LOG_DEFAULT_DIRECTION, 'desc')
})

// ── The query ────────────────────────────────────────────────────────────────

test('buildHistoryQuery always sends every field, trimming the free-text ones', () => {
  const query = buildHistoryQuery(filters({ search: '  fix  ', author: '  ada ', branch: 'main' }), 0)
  assert.deepEqual(query, {
    sort: 'date',
    direction: 'desc',
    search: 'fix',
    author: 'ada',
    branch: 'main',
    limit: HISTORY_PAGE_SIZE,
    skip: 0,
  })
})

test('buildHistoryQuery sends explicit empties rather than omitting the keys', () => {
  const query = buildHistoryQuery(filters(), 0)
  assert.equal(query.search, '', 'an absent key would leave the Host guessing')
  assert.equal(query.author, '')
  assert.equal(query.branch, '')
})

test('buildHistoryQuery: skip is never negative or fractional', () => {
  assert.equal(buildHistoryQuery(filters(), -5).skip, 0)
  assert.equal(buildHistoryQuery(filters(), 2.7).skip, 2)
})

test('sameFilters: surrounding whitespace alone is not a change', () => {
  const base = filters({ search: 'fix', author: 'ada' })
  assert.equal(sameFilters(base, filters({ search: ' fix ', author: ' ada ' })), true)
  assert.equal(sameFilters(base, filters({ search: 'fixes' })), false)
  assert.equal(sameFilters(base, filters({ sort: 'author' })), false)
  assert.equal(sameFilters(base, filters({ branch: 'main' })), false)
  assert.equal(sameFilters(base, filters({ direction: 'asc' })), false)
})

test('sameFilters: an exact match of the default is the same read', () => {
  assert.equal(sameFilters(GIT_HISTORY_DEFAULT_FILTERS, { ...GIT_HISTORY_DEFAULT_FILTERS }), true)
})

// ── Paging ───────────────────────────────────────────────────────────────────

test('appendPage drops a commit the list already holds', () => {
  // The Host pages by position, so a commit made between two reads shifts the
  // boundary and the next page repeats a row. Two rows with one React key would
  // be a rendering bug, so the repeat is dropped here.
  const held = [commit('a'), commit('b')]
  const merged = appendPage(held, { commits: [commit('b'), commit('c')], truncated: false })
  assert.deepEqual(
    merged.map((row) => row.hash),
    ['a', 'b', 'c'],
  )
})

test('appendPage keeps the order the pages arrived in', () => {
  const merged = appendPage([commit('a')], { commits: [commit('b'), commit('c')], truncated: true })
  assert.deepEqual(
    merged.map((row) => row.hash),
    ['a', 'b', 'c'],
  )
})

test('appendPage onto an empty list is the page itself', () => {
  const merged = appendPage([], { commits: [commit('z')], truncated: false })
  assert.deepEqual(
    merged.map((row) => row.hash),
    ['z'],
  )
})

// ── Local filtering ──────────────────────────────────────────────────────────

test('commitMatches searches the subject, the author, and the e-mail', () => {
  const row = commit('x', { subject: 'Fix the parser', author: 'Ada Lovelace', authorEmail: 'ada@example.com' })
  assert.equal(commitMatches(row, ''), true, 'an empty search matches everything')
  assert.equal(commitMatches(row, '   '), true)
  assert.equal(commitMatches(row, 'PARSER'), true, 'matching is case-insensitive')
  assert.equal(commitMatches(row, 'lovelace'), true)
  assert.equal(commitMatches(row, 'example.com'), true)
  assert.equal(commitMatches(row, 'nothing here'), false)
})

test('authorMatches only looks at the author, not the subject', () => {
  const row = commit('x', { subject: 'ada wrote this', author: 'Grace Hopper', authorEmail: 'grace@example.com' })
  assert.equal(authorMatches(row, 'ada'), false, 'the subject must not satisfy an author filter')
  assert.equal(authorMatches(row, 'hopper'), true)
  assert.equal(authorMatches(row, 'grace@'), true)
  assert.equal(authorMatches(row, ''), true)
})

test('filterCommits returns the very same list when no filter is active', () => {
  const rows = [commit('a'), commit('b')]
  assert.equal(
    filterCommits(rows, { search: '', author: '   ' }),
    rows,
    'an identity result keeps the memoized layout from recomputing',
  )
  assert.deepEqual(
    filterCommits(rows, { search: 'subject a', author: '' }).map((row) => row.hash),
    ['a'],
  )
})

// ── Refs ─────────────────────────────────────────────────────────────────────

test('groupRefs drops empty groups and keeps the display order', () => {
  const value: GitRefsValue = {
    branches: [ref('main', 'branch', { isHead: true })],
    remoteBranches: [],
    tags: [ref('v1', 'tag')],
    remotes: [],
  }
  assert.deepEqual(
    groupRefs(value).map((group) => group.id),
    ['branches', 'tags'],
    'a group with nothing in it is not drawn',
  )
  assert.deepEqual([...GIT_REF_GROUP_ORDER], ['branches', 'remotes', 'tags'])
})

test('groupRefs keeps the remotes group when only remotes are configured', () => {
  const value: GitRefsValue = {
    branches: [],
    remoteBranches: [],
    tags: [],
    remotes: [{ name: 'origin', fetchUrl: 'https://example.com/r.git', pushUrl: 'https://example.com/r.git' }],
  }
  assert.deepEqual(
    groupRefs(value).map((group) => group.id),
    ['remotes'],
    'a remote with no fetched branches is still worth showing',
  )
})

test('groupRefs: no value yet means no groups', () => {
  assert.deepEqual(groupRefs(null), [])
})

test('branchFilterNames offers local branches first, without duplicates', () => {
  const value: GitRefsValue = {
    branches: [ref('main', 'branch'), ref('dev', 'branch')],
    remoteBranches: [ref('origin/main', 'remote-branch', { remote: 'origin' }), ref('dev', 'remote-branch', { remote: 'upstream' })],
    tags: [ref('v1', 'tag')],
    remotes: [],
  }
  assert.deepEqual(branchFilterNames(value), ['main', 'dev', 'origin/main', 'v1'])
})

test('branchFilterNames: no value yet offers nothing', () => {
  assert.deepEqual(branchFilterNames(null), [])
})

test('refsOf puts the current branch first', () => {
  const row = commit('x', {
    refs: [ref('v1', 'tag'), ref('origin/main', 'remote-branch'), ref('main', 'branch', { isHead: true })],
  })
  assert.deepEqual(
    refsOf(row).map((entry) => entry.name),
    ['main', 'origin/main', 'v1'],
    'the one badge a user looks for is never the one scrolled out of the row',
  )
})

test('refsOf orders branches before remotes before tags when none is HEAD', () => {
  const row = commit('x', {
    refs: [ref('v1', 'tag'), ref('origin/main', 'remote-branch'), ref('main', 'branch')],
  })
  assert.deepEqual(
    refsOf(row).map((entry) => entry.name),
    ['main', 'origin/main', 'v1'],
  )
})

test('refsOf does not mutate the array it was given', () => {
  const refs = [ref('b', 'branch'), ref('a', 'branch')]
  const row = commit('x', { refs })
  refsOf(row)
  assert.deepEqual(
    refs.map((entry) => entry.name),
    ['b', 'a'],
    'the wire value is read-only and must stay as it arrived',
  )
})

test('refShortName drops the remote prefix only for a remote-tracking branch', () => {
  assert.equal(refShortName(ref('origin/main', 'remote-branch', { remote: 'origin' })), 'main')
  assert.equal(refShortName(ref('main', 'branch')), 'main', 'a local branch keeps its name')
  assert.equal(refShortName(ref('origin/main', 'branch')), 'origin/main', 'the kind decides, not the shape')
  assert.equal(refShortName(ref('v1', 'tag')), 'v1')
})

test('refShortName falls back to the first path step when the remote is unnamed', () => {
  assert.equal(refShortName(ref('origin/main', 'remote-branch')), 'main')
  assert.equal(refShortName(ref('solo', 'remote-branch')), 'solo', 'no slash means nothing to strip')
})

test('every ref kind and group has its own label key and letter', () => {
  const kindKeys = (['branch', 'remote-branch', 'tag'] as const).map((kind) => refKindLabelKey(kind))
  assert.equal(new Set(kindKeys).size, 3)
  const letters = (['branch', 'remote-branch', 'tag'] as const).map((kind) => refLetter(kind))
  assert.deepEqual(letters, ['B', 'R', 'T'])
  const groupKeys = GIT_REF_GROUP_ORDER.map((group) => refGroupLabelKey(group))
  assert.equal(new Set(groupKeys).size, 3)
})

test('compareNames is a total, locale-independent order', () => {
  assert.ok(compareNames('a', 'b') < 0)
  assert.ok(compareNames('b', 'a') > 0)
  assert.equal(compareNames('a', 'a'), 0)
})

// ── Time and hashes ──────────────────────────────────────────────────────────

test('relativeTime picks the unit and the count', () => {
  const now = 1_700_000_000_000
  assert.equal(relativeTime(now - 1_000, now).unit, 'now')
  assert.equal(relativeTime(now - 1_000, now).key, 'history.time.now')
  const minutes = relativeTime(now - 5 * 60_000, now)
  assert.equal(minutes.unit, 'minute')
  assert.equal(minutes.count, 5)
  assert.equal(minutes.key, 'history.time.minute')
  assert.equal(relativeTime(now - 3 * 3_600_000, now).count, 3)
  assert.equal(relativeTime(now - 2 * 86_400_000, now).count, 2)
  assert.equal(relativeTime(now - 40 * 86_400_000, now).unit, 'month')
  assert.equal(relativeTime(now - 400 * 86_400_000, now).unit, 'year')
})

test('relativeTime treats a commit slightly in the future as just now', () => {
  const now = 1_700_000_000_000
  const future = relativeTime(now + 30_000, now)
  assert.equal(future.unit, 'now', 'a clock skew must not produce a negative age')
  assert.equal(future.count, 0)
})

test('relativeTime handles an unreadable date without inventing one', () => {
  const result = relativeTime(Number.NaN, 1_700_000_000_000)
  assert.equal(result.key, 'history.time.unknown')
  assert.equal(result.count, 0)
})

test('formatCommitDate is an unambiguous local timestamp with an offset', () => {
  const text = formatCommitDate(Date.UTC(2023, 10, 14, 22, 13, 20))
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}$/)
})

test('formatCommitDate refuses to render a non-number as a date', () => {
  assert.equal(formatCommitDate(Number.NaN), '—')
})

test('shortHash prefers what the Host abbreviated and derives one otherwise', () => {
  assert.equal(shortHash(commit('abcdef1234567890', { abbreviatedHash: 'abcdef1' })), 'abcdef1')
  assert.equal(shortHash(commit('abcdef1234567890', { abbreviatedHash: '' })), 'abcdef12')
})

test('a direction value is the contract type, not a bare string', () => {
  // A compile-time assertion written as a runtime one: if `normalizeDirection`
  // ever widened to `string`, this assignment would stop compiling.
  const direction: GitSortDirection = normalizeDirection('asc')
  assert.equal(direction, 'asc')
})
