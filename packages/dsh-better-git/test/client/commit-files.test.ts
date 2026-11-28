/**
 * Tests for the commit-files listing: the tree one commit's changed paths build,
 * and the row keys.
 *
 * The rules under test are the ones a reader notices immediately and a type
 * checker cannot see: that a directory appears once however many files are under
 * it, that folders come before the files beside them, and that two rows can never
 * share a key. All of it is pure, so it is driven directly.
 * @module @local/dsh-git-scm/test/client/commit-files
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildCommitFileTree,
  commitFileKey,
  fileCounts,
  visibleCommitFileRows,
  type GitCommitFileNode,
} from '#lib/client/commit-files.js'
import type { GitCommitFileEntry } from '#lib/shared/index.js'

/** One changed file, with only the fields under test spelled out. */
function file(path: string, overrides: Partial<GitCommitFileEntry> = {}): GitCommitFileEntry {
  return { path, status: 'modified', ...overrides }
}

/**
 * Render a tree as indented lines, so an assertion can state the shape it wants
 * in one readable value instead of walking nested objects.
 * @param nodes - the tree's roots.
 * @param depth - the indent depth to start at.
 * @returns one line per node, directories marked with a trailing slash.
 */
function outline(nodes: readonly GitCommitFileNode[], depth = 0): readonly string[] {
  const lines: string[] = []
  for (const node of nodes) {
    lines.push(`${'  '.repeat(depth)}${node.kind === 'dir' ? `${node.name}/` : node.name}`)
    if (node.kind === 'dir') lines.push(...outline(node.children, depth + 1))
  }
  return lines
}

/** The file paths in a tree, in draw order. */
function pathsIn(nodes: readonly GitCommitFileNode[]): readonly string[] {
  const out: string[] = []
  for (const node of nodes) {
    if (node.kind === 'file') out.push(node.path)
    else out.push(...pathsIn(node.children))
  }
  return out
}

test('an empty listing builds an empty tree', () => {
  assert.deepEqual(buildCommitFileTree([]), [])
})

test('root-level files become root-level file nodes', () => {
  const tree = buildCommitFileTree([file('b.txt'), file('a.txt')])
  assert.deepEqual(outline(tree), ['a.txt', 'b.txt'])
  for (const node of tree) {
    assert.equal(node.kind, 'file')
    assert.equal(node.path, node.name, 'a root-level file path is its own name')
    assert.deepEqual(node.children, [], 'a file has no children')
    assert.notEqual(node.entry, undefined, 'a file node carries its entry')
  }
})

test('a multi-level path builds one directory node per level', () => {
  const tree = buildCommitFileTree([file('src/client/store.ts')])
  assert.deepEqual(outline(tree), ['src/', '  client/', '    store.ts'])
  const src = tree[0]
  assert.equal(src?.kind, 'dir')
  assert.equal(src?.path, 'src', 'a directory path carries no trailing slash')
  assert.equal(src?.name, 'src')
  const client = src?.children[0]
  assert.equal(client?.path, 'src/client', 'a nested directory path is the full prefix')
  assert.equal(client?.entry, undefined, 'a directory carries no entry of its own')
  assert.equal(client?.children[0]?.path, 'src/client/store.ts')
})

test('two files under one directory merge into a single directory node', () => {
  const tree = buildCommitFileTree([file('src/a.ts'), file('src/b.ts')])
  assert.equal(tree.length, 1, 'one directory, not two')
  assert.equal(tree[0]?.kind, 'dir')
  assert.deepEqual(outline(tree), ['src/', '  a.ts', '  b.ts'])
})

test('directories come before files at every level, each sorted by name', () => {
  const tree = buildCommitFileTree([
    file('z.txt'),
    file('m/nested.txt'),
    file('a.txt'),
    file('b/deep/inner.txt'),
  ])
  assert.deepEqual(
    outline(tree),
    ['b/', '  deep/', '    inner.txt', 'm/', '  nested.txt', 'a.txt', 'z.txt'],
    'folders first, then files, each block ordered by name',
  )
  // The Host sorts by full path, which would put `a.txt` before `b/deep/...`
  // and interleave the folders with the files. The tree must not inherit that.
  assert.deepEqual(pathsIn(tree), ['b/deep/inner.txt', 'm/nested.txt', 'a.txt', 'z.txt'])
})

test('a root-level file and a deep file mix without the file being nested', () => {
  const tree = buildCommitFileTree([file('README.md'), file('src/index.ts'), file('src/client.ts')])
  assert.deepEqual(outline(tree), ['src/', '  client.ts', '  index.ts', 'README.md'])
  const readme = tree[1]
  assert.equal(readme?.kind, 'file')
  assert.equal(readme?.path, 'README.md', 'a root-level file stays at the root')
})

test('a rename keeps its entry, and therefore its from, on the file node', () => {
  const tree = buildCommitFileTree([
    file('src/new-name.ts', { status: 'renamed', from: 'src/old-name.ts' }),
  ])
  const src = tree[0]
  assert.equal(src?.kind, 'dir')
  const node = src?.children[0]
  assert.equal(node?.kind, 'file')
  assert.equal(node?.name, 'new-name.ts')
  assert.equal(node?.path, 'src/new-name.ts')
  assert.equal(node?.entry?.status, 'renamed')
  assert.equal(node?.entry?.from, 'src/old-name.ts', 'the rename source survives onto the file node')
})

test('a copied file keeps its entry too', () => {
  const tree = buildCommitFileTree([file('b.ts', { status: 'copied', from: 'a.ts' })])
  assert.equal(tree[0]?.entry?.status, 'copied')
  assert.equal(tree[0]?.entry?.from, 'a.ts')
})

test('a path with no usable segment is skipped rather than rendered nameless', () => {
  // A git path can never be these, but the function must not throw over a listing
  // the user cannot fix: a blank row would be worse than a missing one.
  const tree = buildCommitFileTree([file(''), file('/'), file('//'), file('ok.txt')])
  assert.deepEqual(outline(tree), ['ok.txt'])
})

test('empty segments inside a path are dropped, not turned into blank nodes', () => {
  const tree = buildCommitFileTree([file('a//b.txt')])
  assert.deepEqual(outline(tree), ['a/', '  b.txt'])
  assert.equal(tree[0]?.path, 'a')
  assert.equal(tree[0]?.children[0]?.path, 'a//b.txt', 'the entry keeps the path the Host sent')
})

test('the tree shares no array with its input', () => {
  const files = [file('src/a.ts')]
  const tree = buildCommitFileTree(files)
  files.push(file('src/b.ts'))
  assert.deepEqual(outline(tree), ['src/', '  a.ts'], 'the tree was built from the listing as it was')
})

test('commitFileKey distinguishes the same path with and without a from', () => {
  const plain = file('a.txt')
  const renamed = file('a.txt', { status: 'renamed', from: 'b.txt' })
  assert.notEqual(commitFileKey(plain), commitFileKey(renamed))
})

test('commitFileKey distinguishes two different rename sources for one path', () => {
  const left = file('a.txt', { status: 'renamed', from: 'b.txt' })
  const right = file('a.txt', { status: 'renamed', from: 'c.txt' })
  assert.notEqual(commitFileKey(left), commitFileKey(right))
})

test('commitFileKey distinguishes two rows that share a path and a prefix', () => {
  // The boundary between the path and its source is a NUL, which no git path can
  // contain, so a rename source cannot be read as the continuation of the path it
  // belongs to. This is the property `changeIdentity` relies on for the same
  // reason.
  const left = file('src/a.ts', { status: 'renamed', from: 'src/b.ts' })
  const right = file('src/a.ts', { status: 'renamed', from: 'src/b.ts.bak' })
  assert.notEqual(commitFileKey(left), commitFileKey(right))
  assert.equal(commitFileKey(left), 'src/a.ts\u0000src/b.ts')
})

test('commitFileKey is stable for the same entry', () => {
  const entry = file('src/a.ts', { status: 'added' })
  assert.equal(commitFileKey(entry), commitFileKey({ ...entry }))
  assert.ok(commitFileKey(entry).startsWith('src/a.ts\u0000'), 'the path comes first')
})

// ── the line counts a row may show ───────────────────────────────────────────

test('fileCounts returns the pair when both counts are present', () => {
  assert.deepEqual(fileCounts(file('a.ts', { additions: 12, deletions: 3 })), {
    additions: 12,
    deletions: 3,
  })
})

test('fileCounts returns zeroes rather than null for a pure rename', () => {
  // A rename that changed no line is a real count, not an absence: git counted
  // the file and the answer was nothing. Answering `null` here would make the
  // caller hide a fact the Host actually reported.
  const counts = fileCounts(file('a.ts', { status: 'renamed', from: 'b.ts', additions: 0, deletions: 0 }))
  assert.deepEqual(counts, { additions: 0, deletions: 0 })
  assert.notEqual(counts, null, '0/0 is a count, never an absence')
})

test('fileCounts returns null when only additions arrived', () => {
  // Half a pair is malformed input, not a count with a zero on the other side:
  // drawing `+12 −0` for it would invent a deletion count nobody sent.
  assert.equal(fileCounts(file('a.ts', { additions: 12 })), null)
})

test('fileCounts returns null when only deletions arrived', () => {
  assert.equal(fileCounts(file('a.ts', { deletions: 3 })), null)
})

test('fileCounts returns null when neither count is present', () => {
  // A binary body: git reports both counts as `-`, so the entry carries neither
  // field and the row must show no counts at all.
  assert.equal(fileCounts(file('a.bin')), null)
})

test('fileCounts answers null for the absent pair without throwing', () => {
  // Malformed entries reach this function from a Host response the client does
  // not validate field by field, so it must answer rather than raise.
  assert.doesNotThrow(() => fileCounts(file('')))
  assert.equal(fileCounts({ path: 'a.ts', status: 'modified' }), null)
})

// ── the drawn rows, under collapsed folders ──────────────────────────────────

/**
 * Render rows as indented lines, with a marker on a collapsed directory.
 *
 * The same shape as `outline`, so a case can state the rows it expects in one
 * readable value rather than by walking the returned objects.
 * @param nodes - the tree's roots.
 * @param collapsed - the collapsed directory paths.
 * @returns one line per drawn row.
 */
function rowOutline(
  nodes: readonly GitCommitFileNode[],
  collapsed: ReadonlySet<string> = new Set(),
): readonly string[] {
  return visibleCommitFileRows(nodes, collapsed).map((row) => {
    const label = row.node.kind === 'dir' ? `${row.node.name}/` : row.node.name
    return `${'  '.repeat(row.depth)}${label}${row.collapsed ? ' [collapsed]' : ''}`
  })
}

test('an empty collapsed set draws exactly the full depth-first walk', () => {
  // The regression baseline: before the collapsed set existed, the rows were the
  // whole tree. Nothing about the default may have changed with it.
  const files = [
    file('z.txt'),
    file('m/nested.txt'),
    file('a.txt'),
    file('b/deep/inner.txt'),
    file('src/client/store.ts'),
  ]
  const tree = buildCommitFileTree(files)
  assert.deepEqual(
    rowOutline(tree),
    ['b/', '  deep/', '    inner.txt', 'm/', '  nested.txt', 'src/', '  client/', '    store.ts', 'a.txt', 'z.txt'],
  )
  // And the depths are the tree's own: each level adds exactly one.
  const rows = visibleCommitFileRows(tree, new Set())
  assert.deepEqual(rows.map((row) => row.depth), [0, 1, 2, 0, 1, 0, 1, 2, 0, 0])
  assert.deepEqual(rows.map((row) => row.collapsed), rows.map(() => false))
})

test('collapsing a middle directory hides its whole subtree but keeps its own row', () => {
  const tree = buildCommitFileTree([
    file('src/client/store.ts'),
    file('src/client/browse.ts'),
    file('src/index.ts'),
    file('README.md'),
  ])
  const rows = visibleCommitFileRows(tree, new Set(['src']))
  assert.deepEqual(
    rows.map((row) => `${row.depth}:${row.node.path}:${row.collapsed ? 'collapsed' : 'open'}`),
    ['0:src:collapsed', '0:README.md:open'],
    'the collapsed folder is still a row; its nested folder and both files are gone',
  )
})

test('collapsing a nested directory keeps its ancestors and siblings', () => {
  const tree = buildCommitFileTree([
    file('src/client/store.ts'),
    file('src/index.ts'),
    file('src/history.ts'),
  ])
  assert.deepEqual(
    rowOutline(tree, new Set(['src/client'])),
    ['src/', '  client/ [collapsed]', '  history.ts', '  index.ts'],
    'only the collapsed folder lost its children',
  )
})

test('a nested directory stays collapsed when its ancestor is reopened', () => {
  // The set is read, never written, so expanding `src` must not clear the entry
  // for `src/client`: the user closed that folder deliberately, and reopening a
  // parent is not a request to reopen everything under it.
  const tree = buildCommitFileTree([file('src/client/store.ts'), file('src/index.ts')])
  const collapsed = new Set(['src/client'])
  const withParentCollapsed = visibleCommitFileRows(tree, new Set([...collapsed, 'src']))
  assert.deepEqual(
    withParentCollapsed.map((row) => row.node.path),
    ['src'],
    'with the parent closed nothing below it is drawn',
  )
  assert.deepEqual([...collapsed], ['src/client'], 'the walk did not disturb the set')
  assert.deepEqual(
    rowOutline(tree, collapsed),
    ['src/', '  client/ [collapsed]', '  index.ts'],
    'reopening the parent reveals the nested folder still closed',
  )
})

test('several collapsed directories are independent', () => {
  const tree = buildCommitFileTree([
    file('a/one.ts'),
    file('b/two.ts'),
    file('c/three.ts'),
    file('root.txt'),
  ])
  const rows = visibleCommitFileRows(tree, new Set(['a', 'c']))
  assert.deepEqual(
    rows.map((row) => `${row.node.path}:${row.collapsed ? 'collapsed' : 'open'}`),
    ['a:collapsed', 'b:open', 'b/two.ts:open', 'c:collapsed', 'root.txt:open'],
    'collapsing one folder says nothing about another',
  )
})

test('a file row is never collapsed', () => {
  const tree = buildCommitFileTree([file('src/a.ts')])
  // A set naming a *file's* path must not mark the file row collapsed: only a
  // directory has children to hide, so the flag is structural, not a lookup.
  const rows = visibleCommitFileRows(tree, new Set(['src/a.ts', 'src']))
  assert.deepEqual(
    rows.map((row) => `${row.node.path}:${row.collapsed ? 'collapsed' : 'open'}`),
    ['src:collapsed'],
  )
  const open = visibleCommitFileRows(tree, new Set(['src/a.ts']))
  const fileRow = open.find((row) => row.node.kind === 'file')
  assert.equal(fileRow?.collapsed, false, 'a file has no children to hide')
})

test('a collapsed directory path that is not in the tree changes nothing', () => {
  const tree = buildCommitFileTree([file('src/a.ts')])
  const rows = visibleCommitFileRows(tree, new Set(['test', 'other/deep']))
  assert.deepEqual(rows.map((row) => row.node.path), ['src', 'src/a.ts'])
})

test('the rows share no structure with the tree and carry the tree nodes', () => {
  const tree = buildCommitFileTree([file('src/a.ts')])
  const rows = visibleCommitFileRows(tree, new Set())
  assert.equal(rows[0]?.node, tree[0], 'a row points at the node it drew rather than a copy')
  assert.equal(rows.length, 2, 'one directory row and one file row')
})

test('an empty tree draws no rows for any collapsed set', () => {
  assert.deepEqual(visibleCommitFileRows([], new Set()), [])
  assert.deepEqual(visibleCommitFileRows([], new Set(['a'])), [])
})
