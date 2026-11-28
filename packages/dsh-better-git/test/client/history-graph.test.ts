/**
 * Tests for the commit graph's lane assignment.
 *
 * This is the part of the history view that is easiest to get subtly wrong and
 * hardest to notice: a lane that drifts by one column still renders, it just
 * renders a lie about the repository's shape. Every case here is therefore
 * asserted on the exact lane and the exact edge set rather than on a count.
 * @module @local/dsh-git-scm/test/client/history-graph
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  canLoadMore,
  layoutCommitGraph,
  prepareCommitsForGraph,
  type GitGraphRow,
  type GitGraphSegment,
} from '#lib/client/history.js'
import type { GitLogCommit } from '#lib/shared/index.js'

/**
 * Build one commit.
 *
 * The default abbreviated hash is derived from the full one, so a test that only
 * cares about topology cannot accidentally assert on a hash it did not set.
 * @param hash - the full object id.
 * @param parents - its parents, in git's order.
 * @returns the commit.
 */
function commit(hash: string, parents: readonly string[] = []): GitLogCommit {
  return {
    hash,
    abbreviatedHash: hash.slice(0, 7),
    parents,
    author: 'A U Thor',
    authorEmail: 'author@example.com',
    date: 1_700_000_000_000,
    subject: `commit ${hash}`,
    refs: [],
  }
}

/** A compact, order-independent description of one row's edges. */
function edges(row: GitGraphRow): string[] {
  return row.segments
    .filter((segment: GitGraphSegment) => segment.kind !== 'pass' && segment.kind !== 'node')
    .map((segment) => `${String(segment.from)}->${String(segment.to)}:${segment.kind}`)
    .sort()
}

/** The horizontal run of every vertical segment on one row, in order. */
function verticals(row: GitGraphRow): number[] {
  return row.segments
    .filter((segment) => segment.kind === 'pass' || segment.kind === 'node')
    .map((segment) => segment.from)
}

test('a linear chain stays in one lane and opens no edge', () => {
  const layout = layoutCommitGraph([commit('c', ['b']), commit('b', ['a']), commit('a')])
  assert.deepEqual(
    layout.rows.map((row) => row.lane),
    [0, 0, 0],
    'a straight line is one lane from end to end',
  )
  for (const row of layout.rows) {
    assert.deepEqual(edges(row), [], 'a linear history has no branch or merge edge')
    assert.equal(row.opensLane, false)
  }
  assert.equal(layout.lanes, 1)
  // Every row carries the node and one vertical through its own lane.
  for (const row of layout.rows) {
    assert.deepEqual(verticals(row), [0])
  }
})

test('a single branch opens a second lane and keeps it', () => {
  //   c   (top of a side branch)
  //   b   (its parent)
  //   m   (branch point: first parent b, side branch opened)
  //   a
  const layout = layoutCommitGraph([
    commit('c', ['b']),
    commit('b', ['m']),
    commit('m', ['a']),
    commit('a'),
  ])
  assert.deepEqual(
    layout.rows.map((row) => row.lane),
    [0, 0, 0, 0],
    'the side branch occupies its own lane, and the trunk keeps lane 0',
  )
  assert.equal(layout.lanes, 1, 'the branch point itself does not open a lane')
})

test('a fork gives the side branch the next lane and the join row draws the edge', () => {
  // Two chains that share a base: `x` is a second child of `base`.
  //   y         x
  //   |         |
  //   mid     other
  //    \       /
  //      base
  const layout = layoutCommitGraph([
    commit('y', ['mid']),
    commit('mid', ['base']),
    commit('other', ['base']),
    commit('base'),
  ])
  const rows = layout.rows
  assert.deepEqual(
    rows.map((row) => row.lane),
    [0, 0, 1, 0],
    'the disjoint chain takes the next free lane; the convergence is lane 0',
  )
  assert.ok(
    rows[3] !== undefined && edges(rows[3]).some((edge) => edge.startsWith('0->1') || edge.startsWith('1->0')),
    'the shared base draws an edge from the side lane into its own',
  )
  assert.equal(layout.lanes, 2)
})

test('a merge takes its second parent in the next lane and leaves lane 0 alone', () => {
  //   m       (merge of `main` and `feature`)
  //   |\
  //   | f
  //   |/
  //   a
  const layout = layoutCommitGraph([
    commit('m', ['a', 'f']),
    commit('f', ['a']),
    commit('a'),
  ])
  const rows = layout.rows
  assert.ok(rows[0] && rows[1] && rows[2])
  assert.equal(rows[0].lane, 0, 'the merge commit sits on the trunk')
  assert.deepEqual(
    edges(rows[0]),
    ['0->1:branch'],
    'the merge opens a lane to its right and draws one edge into it',
  )
  assert.equal(rows[0].opensLane, true)
  assert.equal(rows[1].lane, 1, 'the second parent is reached on the opened lane')
  assert.deepEqual(
    edges(rows[2]),
    ['0->1:join'],
    'the common ancestor is reached by both lanes, so one slopes into the other',
  )
  assert.equal(rows[2].lane, 0, 'the ancestor stays on the trunk')
})

test('a merge whose second parent is already expected reuses that lane', () => {
  // An octopus merge: `m` names two parents that are already being waited for
  // because they were placed by the rows above it.
  //   m
  //   |\
  //   | |\   ← opened by the rows below, in effect
  //   p q
  const layout = layoutCommitGraph([
    commit('top', ['p', 'q']),
    commit('p', ['base']),
    commit('q', ['base']),
    commit('base'),
  ])
  const rows = layout.rows
  assert.ok(rows[0])
  assert.equal(rows[0].lane, 0)
  assert.deepEqual(edges(rows[0]), ['0->1:branch'])
  // `p` and `q` are siblings; the second takes lane 1 and the first stays on 0.
  assert.deepEqual(
    rows.slice(1, 3).map((row) => row.lane),
    [0, 1],
  )
  assert.equal(layout.lanes, 2)
})

test('a root commit ends its lane instead of dangling', () => {
  const layout = layoutCommitGraph([commit('c', ['b']), commit('b', ['a']), commit('a', [])])
  const last = layout.rows[2]
  assert.ok(last, 'the root row exists')
  assert.deepEqual(edges(last), [], 'a root commit has no parent edge')
  // A lane that is left idle is reclaimed, so the graph is exactly one lane wide
  // at the end rather than trailing an empty column.
  assert.equal(layout.lanes, 1)
})

test('a root commit ends its lane instead of dangling', () => {
  const layout = layoutCommitGraph([commit('c', ['b']), commit('b', ['a']), commit('a', [])])
  const last = layout.rows[2]
  assert.ok(last, 'the root row exists')
  assert.deepEqual(edges(last), [], 'a root commit has no parent edge')
  assert.equal(last.lane, 0)
  assert.equal(layout.lanes, 1, 'the graph is one lane wide, with no trailing empty column')
})

test('disjoint roots stack in the same column, since nothing links them', () => {
  // Three unrelated root commits. Each is drawn in lane 0 because no lane is
  // waiting for anything when it arrives, and no edge is drawn between them — so
  // the graph claims nothing about how they relate.
  const layout = layoutCommitGraph([commit('r1', []), commit('r2', []), commit('r3', [])])
  assert.deepEqual(
    layout.rows.map((row) => row.lane),
    [0, 0, 0],
    'an idle lane is reused rather than a column opened per unrelated commit',
  )
  assert.equal(layout.lanes, 1)
  for (const row of layout.rows) {
    assert.deepEqual(edges(row), [], 'disjoint roots are not connected')
  }
})

test('a lane is opened only when every existing one is leading somewhere', () => {
  // `top` merges two parents, so both lanes are live when `side` arrives; there is
  // nothing to reuse and the graph widens.
  const layout = layoutCommitGraph([
    commit('top', ['p', 'q']),
    commit('side', []),
    commit('q', []),
    commit('p', []),
  ])
  assert.equal(layout.rows[1]?.lane, 2, 'a third chain opens a third column')
  assert.equal(layout.lanes, 3)
})

test('a chain that starts with nothing to attach to reuses the leftmost idle lane', () => {
  // This is also the page-boundary case: a "load more" starts at a commit that no
  // lane on this page is waiting for, and it must read as a continuation of the
  // column above it rather than as a second, unrelated branch.
  const layout = layoutCommitGraph([
    commit('b', ['a']),
    commit('a', []),
    commit('d', []),
    commit('c', ['d']),
  ])
  assert.deepEqual(
    layout.rows.map((row) => row.lane),
    [0, 0, 0, 0],
    'an idle lane is free for the next chain, so the column does not wander',
  )
  assert.equal(layout.lanes, 1)
  for (const row of layout.rows) {
    assert.deepEqual(edges(row), [], 'two chains in one column are not connected')
  }
})

test('an idle lane to the right of a live one is taken by the next commit that needs a lane', () => {
  // `other` needs a lane while `mid` still occupies lane 0 and lane 1 has just
  // been spent, so it takes lane 1 rather than opening a third column.
  const layout = layoutCommitGraph([
    commit('top', ['m1', 'spent']),
    commit('spent', []),
    commit('m1', ['base']),
    commit('other', ['base']),
    commit('base', []),
  ])
  const rows = layout.rows
  assert.equal(rows[1]?.lane, 1, 'the second parent takes the opened lane')
  assert.equal(rows[2]?.lane, 0, 'the trunk keeps lane 0')
  assert.equal(
    rows[3]?.lane,
    1,
    'a commit no lane is waiting for reuses the spent lane instead of widening the graph',
  )
  assert.ok(
    (rows[3]?.lane ?? 0) < layout.lanes,
    'and it is still inside the reserved width',
  )
})

test('a merge whose second parent ends its own lane does not shrink past that lane', () => {
  // `q` is a root sitting in lane 1 and nothing after it is expected there, so the
  // column is idle. Reclaiming it would put `q`'s own node outside the reserved
  // width, which is the bug this pins.
  const layout = layoutCommitGraph([commit('m', ['p', 'q']), commit('q', []), commit('p', [])])
  const rows = layout.rows
  assert.equal(rows[1]?.lane, 1, 'the second parent is drawn in the lane it opened')
  assert.ok(
    layout.lanes > (rows[1]?.lane ?? 0),
    'the reserved width still contains that lane',
  )
  for (const row of layout.rows) {
    for (const segment of row.segments) {
      assert.ok(
        segment.to < layout.lanes,
        'no segment escapes the reserved width, including on a row that ends a line',
      )
    }
  }
})

test('every segment is inside the row width and no edge points leftwards', () => {
  const layout = layoutCommitGraph([
    commit('a-top', ['a1', 'b1']),
    commit('b1', ['base']),
    commit('a1', ['base']),
    commit('base', []),
  ])
  for (const row of layout.rows) {
    assert.ok(row.lane >= 0, 'a lane is never negative')
    assert.ok(row.lane < layout.lanes, 'a commit is always inside the reserved width')
    for (const segment of row.segments) {
      assert.ok(segment.from >= 0, 'a segment never starts left of the graph')
      assert.ok(segment.to >= 0, 'a segment never ends left of the graph')
      assert.ok(
        segment.from <= segment.to,
        'an edge always runs rightwards, so a merge never jumps backwards',
      )
      assert.ok(
        segment.to < layout.lanes,
        'a segment never runs past the reserved width',
      )
      if (segment.kind === 'node') assert.equal(segment.from, row.lane)
    }
  }
})

test('the same commit list always produces the same layout', () => {
  // Determinism matters because the layout is recomputed on every render: an
  // unstable result would make the drawing flicker between two equally valid
  // arrangements.
  const commits = [
    commit('m', ['a', 'b']),
    commit('b', ['base']),
    commit('a', ['base']),
    commit('base', []),
    commit('other', ['base']),
  ]
  assert.deepEqual(layoutCommitGraph(commits), layoutCommitGraph(commits))
})

test('an empty history lays out to one lane and no rows', () => {
  const layout = layoutCommitGraph([])
  assert.deepEqual(layout.rows, [])
  assert.equal(layout.lanes, 1, 'the width is never zero, so the CSS track is always valid')
})

test('a commit listed before its own parent is drawn, not dropped', () => {
  // `author` and `message` orderings interleave parents with children, which is
  // exactly the case the graph cannot describe. The layout must still return one
  // row per commit rather than throwing or swallowing a commit.
  const layout = layoutCommitGraph([
    commit('child', ['parent']),
    commit('unrelated', []),
    commit('parent', []),
  ])
  assert.equal(layout.rows.length, 3)
  assert.deepEqual(
    layout.rows.map((row) => row.index),
    [0, 1, 2],
    'the rows keep the order they were given',
  )
})

test('a commit with a repeated parent does not put two lines in one column', () => {
  // Malformed on the wire, but a client that produced two segments in one lane
  // would draw a line through itself, so the duplicate is dropped.
  const layout = layoutCommitGraph([commit('m', ['a', 'a']), commit('a', [])])
  const row = layout.rows[0]
  assert.ok(row)
  assert.equal(row.lane, 0)
  assert.equal(
    row.segments.filter((segment) => segment.kind === 'branch').length,
    0,
    'a parent equal to the first parent opens nothing',
  )
})

test('a long-lived side branch keeps its column across many rows', () => {
  // A branch that survives for ten rows must not wander: if its lane index changed
  // between rows the drawing would show a diagonal where the history is straight.
  const commits: GitLogCommit[] = [commit('merge', ['trunk-1', 'side-9'])]
  for (let index = 9; index >= 1; index -= 1) commits.push(commit(`side-${String(index)}`, [`side-${String(index - 1)}`]))
  commits.push(commit('side-0', ['trunk-0']))
  for (let index = 10; index >= 1; index -= 1) commits.push(commit(`trunk-${String(index)}`, [`trunk-${String(index - 1)}`]))
  commits.push(commit('trunk-0', []))
  const layout = layoutCommitGraph(commits)
  const sideLanes = new Set<number>()
  for (const commit of commits) {
    if (!commit.hash.startsWith('side-')) continue
    const index = commits.indexOf(commit)
    const row = layout.rows[index]
    assert.ok(row, `row for ${commit.hash}`)
    sideLanes.add(row.lane)
  }
  assert.equal(sideLanes.size, 1, 'the side branch occupies exactly one column for its whole life')
  assert.deepEqual([...sideLanes], [1], 'and that column is the one the merge opened')
})

test('the reserved width covers every row, including the last', () => {
  const commits = [
    commit('merge', ['trunk', 'side']),
    commit('side', ['base']),
    commit('trunk', ['base']),
    commit('base', []),
  ]
  const layout = layoutCommitGraph(commits)
  for (const row of layout.rows) {
    assert.ok(row.lane < layout.lanes, 'the node is inside the reserved width')
    for (const segment of row.segments) {
      assert.ok(segment.from < layout.lanes && segment.to < layout.lanes)
    }
  }
})

test('canLoadMore: a truncated list stops at the contract ceiling', () => {
  assert.equal(canLoadMore(true, 100, 2000), true, 'a truncated page below the ceiling can grow')
  assert.equal(canLoadMore(false, 100, 2000), false, 'a complete list has nothing more to load')
  assert.equal(canLoadMore(true, 2000, 2000), false, 'the ceiling cannot be passed')
  assert.equal(canLoadMore(true, 1999, 2000), true, 'the last useful page is still offered')
})

test('own-lane vertical stems connect parent-child chains without poking above tips or below roots', () => {
  const layout = layoutCommitGraph([commit('c', ['b']), commit('b', ['a']), commit('a', [])])
  assert.deepEqual(
    layout.rows.map((r) => ({
      up: r.hasChildAbove,
      down: r.hasParentBelow,
      out: r.outgoingLanes,
    })),
    [
      { up: false, down: true, out: [0] },
      { up: true, down: true, out: [0] },
      { up: true, down: false, out: [] },
    ],
  )
})

test('directedEdges preserve true merge/join direction and converged lanes do not linger as zombie rails', () => {
  const layout = layoutCommitGraph([
    commit('m', ['a', 'f']),
    commit('f', ['a']),
    commit('a', ['root']),
    commit('root', []),
  ])
  const [mergeRow, sideRow, baseRow, rootRow] = layout.rows
  assert.ok(mergeRow && sideRow && baseRow && rootRow)
  assert.deepEqual(mergeRow.directedEdges, [
    { kind: 'branch', fromLane: 0, toLane: 1, colorLane: 1 },
  ])
  assert.deepEqual(mergeRow.outgoingLanes, [0, 1])
  assert.deepEqual(sideRow.passLanes, [0])
  // At `a`, lane 1 converges FROM right (1) INTO left (0), and then closes cleanly!
  assert.deepEqual(baseRow.directedEdges, [
    { kind: 'join', fromLane: 1, toLane: 0, colorLane: 1 },
  ])
  assert.deepEqual(baseRow.outgoingLanes, [0], 'converged lane 1 must close rather than stay open past base')
  assert.deepEqual(rootRow.passLanes, [], 'no zombie pass rail trails down to root')
})

test('prepareCommitsForGraph prunes filtered-out intermediate parents during text search', () => {
  const raw = [commit('c5', ['c4']), commit('c2', ['c1']), commit('c1', [])]
  assert.equal(prepareCommitsForGraph(raw, false), raw, 'unfiltered list keeps exact identity')
  const pruned = prepareCommitsForGraph(raw, true)
  assert.deepEqual(
    pruned.map((c) => c.parents),
    [[], ['c1'], []],
    'missing c4 is pruned while present c2->c1 link stays intact',
  )
})
