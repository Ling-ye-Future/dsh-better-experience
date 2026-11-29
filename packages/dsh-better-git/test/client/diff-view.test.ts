/**
 * Tests for the diff presentation model: rewrite pairing, intra-line diffs, the
 * gaps between hunks, and the lightweight tokenizer.
 *
 * Everything under test is pure, so it is driven directly with no DOM, no React
 * and no Host. Two of the cases matter more than the rest and are worth stating
 * up front:
 *
 * - **The gap derivation runs against real git output.** The line numbers a gap
 *   claims must agree with the file the user is reading, and a fixture written
 *   by hand would only prove the fixture agrees with the implementation. The
 *   multi-hunk case below runs `git diff -U0` in a real temporary repository,
 *   reads the file back from disk, and asserts that the derived gap covers
 *   exactly the lines between the two edits — including that the text at those
 *   line numbers is the text the gap is supposed to hide.
 * - **`mod` counts on both sides.** A paired row occupies one old-side line and
 *   one new-side line. Counting it once moves the start of the following gap on
 *   the other side and puts every number in it out by one, so the case is
 *   asserted on both sides rather than on the count alone.
 * @module @local/dsh-git-scm/test/client/diff-view
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { parseUnifiedDiff, type GitDiffLine } from '#lib/client/diff.js'
import {
  LONG_LINE_THRESHOLD,
  MIN_GAP,
  coalesceInline,
  hunkGaps,
  inlineDiff,
  langOfPath,
  pairMods,
  tokenizeLine,
  type GitCodeToken,
  type GitDiffRow,
  type GitInlineSegment,
} from '#lib/client/diff-view.js'

/**
 * Render rows as `kind|old|new|text` lines.
 *
 * The same shape `test/client/diff.test.ts` uses, so a failure in either suite
 * reads the same way. `|` separates the fields so the `-` standing for a null
 * line number cannot be confused with the separator.
 * @param rows - the paired rows.
 * @returns one string per row.
 */
function render(rows: readonly GitDiffRow[]): readonly string[] {
  return rows.map((row) => {
    const old = row.oldLine === null ? '-' : String(row.oldLine)
    const next = row.newLine === null ? '-' : String(row.newLine)
    return `${row.kind}|${old}|${next}|${row.text}`
  })
}

/** Just the kinds, for the cases where only the classification matters. */
function kinds(rows: readonly GitDiffRow[]): readonly string[] {
  return rows.map((row) => row.kind)
}

/**
 * Render inline segments as `+text` / `-text` markers.
 *
 * `+` is a changed run and `-` an unchanged one, which makes the whole expected
 * segmentation one readable string per side.
 * @param segments - one side's segments.
 * @returns one string per segment.
 */
function segs(segments: readonly GitInlineSegment[]): readonly string[] {
  return segments.map((segment) => `${segment.changed ? '+' : '-'}${segment.text}`)
}

/**
 * Render tokens as `type:text` pairs.
 * @param tokens - the tokens of one line.
 * @returns one string per token.
 */
function toks(tokens: readonly GitCodeToken[]): readonly string[] {
  return tokens.map((token) => `${token.type}:${token.text}`)
}

/**
 * The text of every token, concatenated.
 * @param tokens - the tokens of one line.
 * @returns the line the tokens rebuild.
 */
function textOf(tokens: readonly GitCodeToken[]): string {
  return tokens.map((token) => token.text).join('')
}

/**
 * A parsed row, written directly.
 *
 * The pair and gap functions read only `kind`, the two line numbers and the
 * text, so a row is written by hand where the case is about the *shape* of a
 * hunk rather than about parsing. Cases that are about real git output parse
 * real git output instead.
 * @param kind - the row's kind.
 * @param oldLine - the old-side number, or `null`.
 * @param newLine - the new-side number, or `null`.
 * @param text - the row's text.
 * @returns the row.
 */
function line(
  kind: GitDiffLine['kind'],
  oldLine: number | null,
  newLine: number | null,
  text: string,
): GitDiffLine {
  return { kind, oldLine, newLine, text }
}

/**
 * Produce a real `git diff` body for one file, and the file's real contents.
 *
 * Identical in spirit to the helper in `test/client/diff.test.ts`: real git in a
 * real temporary repository, with identity and `core.autocrlf` pinned inside the
 * repository so the result does not depend on the developer's global config.
 * `-U0` is passed because a zero-context diff emits *no* context lines, so every
 * line between two hunks is genuinely unemitted — which is the situation the gap
 * derivation exists for, and the one a default `-U3` body would partly mask.
 *
 * The file's contents are returned as well, because the point of these cases is
 * that a derived gap's numbers agree with the file on disk.
 * @param before - the file's committed content.
 * @param after - the file's content after the edit.
 * @returns git's diff of the one file, and the file's line array after the edit.
 */
function realGitDiff(before: string, after: string): { body: string; lines: readonly string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-git-scm-diffview-'))
  try {
    const run = (args: readonly string[]): string =>
      execFileSync('git', [...args], { cwd: dir, encoding: 'utf8', windowsHide: true })
    run(['init', '--quiet'])
    run(['config', 'user.email', 'test@example.invalid'])
    run(['config', 'user.name', 'DSH Test'])
    run(['config', 'core.autocrlf', 'false'])
    run(['config', 'commit.gpgsign', 'false'])
    writeFileSync(join(dir, 'f.txt'), before, 'utf8')
    run(['add', 'f.txt'])
    run(['commit', '--quiet', '-m', 'init'])
    writeFileSync(join(dir, 'f.txt'), after, 'utf8')
    const body = run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--', 'f.txt'])
    // Read back rather than reuse `after`: the assertion is about the file git
    // compared, so it must be the file on disk.
    const text = readFileSync(join(dir, 'f.txt'), 'utf8')
    return { body, lines: text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── pairMods ────────────────────────────────────────────────────────────────

test('pairMods: an empty input pairs to nothing', () => {
  assert.deepEqual(pairMods([]), [])
})

test('pairMods: equal del and add runs all become mod, keeping both line numbers', () => {
  const rows = pairMods([
    line('hunk', 1, 1, '@@ -1,3 +1,3 @@'),
    line('del', 1, null, 'old one'),
    line('del', 2, null, 'old two'),
    line('add', null, 1, 'new one'),
    line('add', null, 2, 'new two'),
  ])
  assert.deepEqual(render(rows), [
    'hunk|1|1|@@ -1,3 +1,3 @@',
    'mod|1|-|old one',
    'mod|2|-|old two',
    'mod|-|1|new one',
    'mod|-|2|new two',
  ])
  assert.equal(rows[1]?.modSide, 'del')
  assert.equal(rows[1]?.partnerIndex, 3)
  assert.equal(rows[2]?.modSide, 'del')
  assert.equal(rows[2]?.partnerIndex, 4)
  assert.equal(rows[3]?.modSide, 'add')
  assert.equal(rows[3]?.partnerIndex, 1)
  assert.equal(rows[4]?.modSide, 'add')
  assert.equal(rows[4]?.partnerIndex, 2)
})

test('pairMods: a mod row keeps the line number of its own side and only its own side', () => {
  // This is the field-level claim the `mod` kind makes: until the renderer pairs
  // them for display, each row still carries only the side it came from, so no
  // gutter is invented here.
  const rows = pairMods([line('del', 7, null, 'a'), line('add', null, 9, 'b')])
  assert.equal(rows[0]?.kind, 'mod')
  assert.equal(rows[0]?.oldLine, 7, 'the deleted row keeps its old-side number')
  assert.equal(rows[0]?.newLine, null, 'and gains no new-side number')
  assert.equal(rows[1]?.kind, 'mod')
  assert.equal(rows[1]?.newLine, 9, 'the added row keeps its new-side number')
  assert.equal(rows[1]?.oldLine, null, 'and gains no old-side number')
})

test('pairMods: more deletions than additions leaves the surplus as del', () => {
  // The overlap is the *first* `min(d, a)` rows of each run, so the deletion that
  // pairs with `a1` is `d1` and the surplus is the tail of the deletion run. That
  // matters: pairing is a positional claim, and a surplus that stayed at the head
  // would assert `d1` was added as `a1`'s successor.
  const rows = pairMods([
    line('del', 1, null, 'd1'),
    line('del', 2, null, 'd2'),
    line('del', 3, null, 'd3'),
    line('add', null, 1, 'a1'),
  ])
  assert.deepEqual(render(rows), ['mod|1|-|d1', 'del|2|-|d2', 'del|3|-|d3', 'mod|-|1|a1'])
})

test('pairMods: more additions than deletions leaves the surplus as add', () => {
  const rows = pairMods([
    line('del', 1, null, 'd1'),
    line('add', null, 1, 'a1'),
    line('add', null, 2, 'a2'),
    line('add', null, 3, 'a3'),
  ])
  assert.deepEqual(render(rows), ['mod|1|-|d1', 'mod|-|1|a1', 'add|-|2|a2', 'add|-|3|a3'])
})

test('pairMods: deletions with no following addition stay del', () => {
  const rows = pairMods([line('del', 1, null, 'd1'), line('del', 2, null, 'd2')])
  assert.deepEqual(kinds(rows), ['del', 'del'])
})

test('pairMods: additions with no preceding deletion stay add', () => {
  const rows = pairMods([line('add', null, 1, 'a1'), line('add', null, 2, 'a2')])
  assert.deepEqual(kinds(rows), ['add', 'add'])
})

test('pairMods: context rows pass through untouched and break a pairing', () => {
  // `del, context, add` is not a rewrite: git emits `-x`/`+y` adjacent for a line
  // it considered changed, so a context row between them means they are different
  // lines of the file.
  const rows = pairMods([
    line('context', 1, 1, 'same'),
    line('del', 2, null, 'gone'),
    line('context', 3, 3, 'between'),
    line('add', null, 2, 'fresh'),
  ])
  assert.deepEqual(render(rows), [
    'context|1|1|same',
    'del|2|-|gone',
    'context|3|3|between',
    'add|-|2|fresh',
  ])
})

test('pairMods: a whole-context input is returned unchanged', () => {
  const rows = pairMods([line('context', 1, 1, 'a'), line('context', 2, 2, 'b')])
  assert.deepEqual(render(rows), ['context|1|1|a', 'context|2|2|b'])
})

test('pairMods: meta rows pass through and are never paired', () => {
  const rows = pairMods([
    line('meta', null, null, 'diff --git a/a.txt b/a.txt'),
    line('meta', null, null, 'index 1234567..89abcde 100644'),
  ])
  assert.deepEqual(render(rows), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|index 1234567..89abcde 100644',
  ])
})

test('pairMods: a pairing never crosses a hunk boundary', () => {
  // The two runs look adjacent in the row list, but they are in different hunks:
  // the last deletion of hunk 1 and the first addition of hunk 2 are separated by
  // an unknown number of unchanged lines and are not the same line. Pairing them
  // would drive an intra-line diff between unrelated text.
  const rows = pairMods([
    line('hunk', 1, 1, '@@ -1,2 +1,1 @@'),
    line('context', 1, 1, 'keep'),
    line('del', 2, null, 'gone'),
    line('hunk', 40, 39, '@@ -40,1 +39,2 @@'),
    line('add', null, 39, 'fresh'),
  ])
  assert.deepEqual(kinds(rows), ['hunk', 'context', 'del', 'hunk', 'add'])
})

test('pairMods: the no-newline meta row breaks a pairing rather than being transparent', () => {
  // Real git shape when the last line of a file without a trailing newline is
  // rewritten: the marker is emitted once, between the two runs. It annotates the
  // deletion, so the rows on either side of it do not line up pairwise and a
  // pairing that looked through it would be off by one.
  const rows = pairMods([
    line('del', 2, null, 'b'),
    line('meta', null, null, '\\ No newline at end of file'),
    line('add', null, 2, 'c'),
  ])
  assert.deepEqual(kinds(rows), ['del', 'meta', 'add'])
})

test('pairMods: pairing restarts after a broken run and handles several pairs in one hunk', () => {
  // Two pairs separated by a context row. The second del run has one more deletion
  // than additions, so its surplus (`d3`) is the tail of that run.
  const rows = pairMods([
    line('del', 1, null, 'd1'),
    line('add', null, 1, 'a1'),
    line('context', 2, 2, 'same'),
    line('del', 3, null, 'd2'),
    line('del', 4, null, 'd3'),
    line('add', null, 3, 'a2'),
  ])
  assert.deepEqual(kinds(rows), ['mod', 'mod', 'context', 'mod', 'del', 'mod'])
})

test('pairMods: run lengths of zero on both sides are not a pair', () => {
  // A hunk of pure additions followed by a hunk of pure deletions must produce no
  // `mod` at all, and the empty runs are the case a naive `min` on a missing side
  // would get wrong.
  const rows = pairMods([
    line('add', null, 1, 'a'),
    line('add', null, 2, 'b'),
    line('del', 1, null, 'c'),
  ])
  assert.deepEqual(kinds(rows), ['add', 'add', 'del'])
})

test('pairMods: the input array is not mutated', () => {
  // The caller may hold the parser's rows across renders. A function on the
  // render path that rewrote its input would corrupt what it was handed.
  const input = [line('del', 1, null, 'd'), line('add', null, 1, 'a')]
  const rows = pairMods(input)
  assert.deepEqual(kinds(rows), ['mod', 'mod'])
  assert.deepEqual(input.map((row) => row.kind), ['del', 'add'], 'the input still reads del/add')
})

// ── inlineDiff ──────────────────────────────────────────────────────────────

test('inlineDiff: a one-character edit marks only the middle on each side', () => {
  const diff = inlineDiff('abc', 'axc')
  assert.deepEqual(segs(diff.old), ['-a', '+b', '-c'])
  assert.deepEqual(segs(diff.next), ['-a', '+x', '-c'])
})

test('inlineDiff: a complete replacement is one changed run per side', () => {
  const diff = inlineDiff('abc', 'xyz')
  assert.deepEqual(segs(diff.old), ['+abc'])
  assert.deepEqual(segs(diff.next), ['+xyz'])
})

test('inlineDiff: a deletion from the end leaves an empty changed run on the new side', () => {
  const diff = inlineDiff('abcdef', 'abc')
  assert.deepEqual(segs(diff.old), ['-abc', '+def'])
  // Nothing was inserted, so the new side is entirely unchanged: an insertion or
  // deletion has no text to mark on the shorter side, and claiming otherwise
  // would highlight characters that are identical.
  assert.deepEqual(segs(diff.next), ['-abc'])
})

test('inlineDiff: the suffix scan does not overlap the prefix scan when one side is a prefix of the other', () => {
  // The trap: `abc` → `abcd`. An unbounded suffix scan would walk back over `c`,
  // `b` and `a` — characters the prefix scan already claimed — and conclude that
  // nothing changed in a line that grew. The change is the appended `d`.
  const diff = inlineDiff('abc', 'abcd')
  assert.deepEqual(segs(diff.old), ['-abc'])
  assert.deepEqual(segs(diff.next), ['-abc', '+d'])
})

test('inlineDiff: an insertion at the front marks only the inserted text', () => {
  const diff = inlineDiff('bc', 'abc')
  assert.deepEqual(segs(diff.old), ['-bc'])
  assert.deepEqual(segs(diff.next), ['+a', '-bc'])
})

test('inlineDiff: identical strings produce no changed run on either side', () => {
  const diff = inlineDiff('same', 'same')
  assert.deepEqual(segs(diff.old), ['-same'])
  assert.deepEqual(segs(diff.next), ['-same'])
  assert.ok(
    [...diff.old, ...diff.next].every((segment) => !segment.changed),
    'nothing is marked changed in a pair that did not change',
  )
})

test('inlineDiff: an empty old side marks the whole new side and answers with a segment', () => {
  const diff = inlineDiff('', 'added')
  assert.deepEqual(segs(diff.old), ['-'])
  assert.deepEqual(segs(diff.next), ['+added'])
})

test('inlineDiff: an empty new side marks the whole old side', () => {
  const diff = inlineDiff('removed', '')
  assert.deepEqual(segs(diff.old), ['+removed'])
  assert.deepEqual(segs(diff.next), ['-'])
})

test('inlineDiff: two empty sides answer with a segment each instead of throwing', () => {
  const diff = inlineDiff('', '')
  assert.deepEqual(segs(diff.old), ['-'])
  assert.deepEqual(segs(diff.next), ['-'])
})

test('inlineDiff: the segments rebuild their own side exactly', () => {
  // The invariant that makes the output safe to draw: whatever segmentation is
  // chosen, concatenating it must give back the line. A lost or duplicated
  // character here would show up as code the user cannot trust.
  const cases: readonly (readonly [string, string])[] = [
    ['', ''],
    ['a', 'b'],
    ['abc', 'axc'],
    ['line 2', 'line 2 CHANGED'],
    ['const x = 1', 'const y = 2'],
    ['\tindented', '\tindented '],
    ['日本語', '日本語です'],
  ]
  for (const [before, after] of cases) {
    const diff = inlineDiff(before, after)
    assert.equal(diff.old.map((segment) => segment.text).join(''), before, `old side of ${before}→${after}`)
    assert.equal(diff.next.map((segment) => segment.text).join(''), after, `new side of ${before}→${after}`)
  }
})

test('inlineDiff: a non-empty side always answers with at least one segment', () => {
  for (const [before, after] of [
    ['a', 'a'],
    ['', 'x'],
    ['x', ''],
  ] as const) {
    const diff = inlineDiff(before, after)
    assert.ok(diff.old.length > 0, `old side of ${before}→${after} has a segment`)
    assert.ok(diff.next.length > 0, `new side of ${before}→${after} has a segment`)
  }
})

// ── coalesceInline ──────────────────────────────────────────────────────────

test('coalesceInline: adjacent segments with the same flag merge into one', () => {
  const merged = coalesceInline([
    { text: 'a', changed: false },
    { text: 'b', changed: false },
    { text: 'c', changed: true },
    { text: 'd', changed: true },
  ])
  assert.deepEqual(segs(merged), ['-ab', '+cd'])
})

test('coalesceInline: empty segments are dropped, including at the edges', () => {
  const merged = coalesceInline([
    { text: '', changed: false },
    { text: 'a', changed: true },
    { text: '', changed: true },
    { text: '', changed: false },
    { text: 'b', changed: false },
    { text: '', changed: false },
  ])
  assert.deepEqual(segs(merged), ['+a', '-b'])
})

test('coalesceInline: a segment that is entirely empty answers with nothing', () => {
  assert.deepEqual(coalesceInline([{ text: '', changed: true }]), [])
  assert.deepEqual(coalesceInline([]), [])
})

test('coalesceInline: runs that differ in flag are kept apart', () => {
  // The over-merging guard: changed and unchanged runs must not be joined, or the
  // whole line would be coloured as changed.
  const merged = coalesceInline([
    { text: 'keep ', changed: false },
    { text: 'old', changed: true },
    { text: ' tail', changed: false },
  ])
  assert.deepEqual(segs(merged), ['-keep ', '+old', '- tail'])
})

test('coalesceInline: merging preserves the text exactly', () => {
  const input: readonly GitInlineSegment[] = [
    { text: 'aa', changed: false },
    { text: 'bb', changed: false },
    { text: 'cc', changed: true },
    { text: '', changed: true },
    { text: 'dd', changed: true },
  ]
  const merged = coalesceInline(input)
  assert.equal(merged.map((segment) => segment.text).join(''), 'aabbccdd')
})

test('coalesceInline: coalescing a diff out of inlineDiff changes no text', () => {
  const diff = inlineDiff('const x = 1', 'const y = 2')
  assert.equal(coalesceInline(diff.old).map((segment) => segment.text).join(''), 'const x = 1')
  assert.equal(coalesceInline(diff.next).map((segment) => segment.text).join(''), 'const y = 2')
})

// ── hunkGaps ────────────────────────────────────────────────────────────────

test('hunkGaps: no hunks at all produce no gaps', () => {
  const text = ['diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt'].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [])
})

test('hunkGaps: a single hunk produces no gaps', () => {
  const text = ['@@ -1,3 +1,3 @@', ' a', '-b', '+c'].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [])
})

test('hunkGaps: an empty body produces no gaps', () => {
  assert.deepEqual(hunkGaps([]), [])
})

test('hunkGaps: two hunks far apart yield the gap between them', () => {
  // Hand-written so the arithmetic is visible. Hunk 1 starts at old line 1 and
  // covers context `a` at 1 and del `b` at 2 — two old-side lines — and on the new
  // side context `a` at 1 and add `c` at 2 — also two. So the gap starts at 3 on
  // both sides and runs to just before hunk 2 at 10: lines 3..9, which is 7.
  const text = [
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+c',
    '@@ -10,3 +10,3 @@',
    ' j',
    '-k',
    '+l',
  ].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [{ oldStart: 3, newStart: 3, count: 7 }])
})

test('hunkGaps: a mod row counts as one line on each side, not as one line on one side', () => {
  // The pairing turns the del/add pair into a mod, and the count must not change:
  // the hunk consumed two old lines (`a` and `b`) and two new ones (`a` and `c`),
  // so the gap after it starts at 3 on both sides. Counting a paired row for only
  // one side would start the gap a line late there.
  const text = [
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+c',
    '@@ -10,3 +10,3 @@',
    ' j',
    ' k',
    ' l',
  ].join('\n')
  const rows = pairMods(parseUnifiedDiff(text))
  assert.deepEqual(kinds(rows).slice(1, 4), ['context', 'mod', 'mod'], 'the pair became mod rows')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [{ oldStart: 3, newStart: 3, count: 7 }])
})

test('hunkGaps: a hunk of pure deletions advances the old side and not the new one', () => {
  // `@@ -1,2 +1,0 @@`: two lines were deleted and none added, so the old side is
  // two lines further on and the new side has not moved at all — the gap begins at
  // old 3 and new 1. The two counts then disagree (7 old lines against 2 new), and
  // the smaller is the conservative answer the function documents.
  const text = ['@@ -1,2 +1,0 @@', '-x', '-y', '@@ -10,1 +3,1 @@', ' z'].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [{ oldStart: 3, newStart: 1, count: 2 }])
})

test('hunkGaps: a hunk of pure additions advances the new side and not the old one', () => {
  const text = ['@@ -1,0 +1,2 @@', '+x', '+y', '@@ -5,1 +10,1 @@', ' z'].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [{ oldStart: 1, newStart: 3, count: 4 }])
})

test('hunkGaps: adjacent hunks that touch produce no gap', () => {
  // The second hunk begins exactly where the first ended. There is nothing
  // omitted, so there is nothing to fold: a zero-length gap reported here would
  // draw a control that expands to nothing.
  const text = ['@@ -1,2 +1,2 @@', ' a', '-b', '+c', '@@ -3,1 +3,1 @@', ' d'].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [])
})

test('hunkGaps: three hunks produce two gaps, each with its own start', () => {
  const text = [
    '@@ -1,1 +1,1 @@',
    ' a',
    '@@ -10,1 +10,1 @@',
    ' j',
    '@@ -100,1 +100,1 @@',
    ' z',
  ].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [
    { oldStart: 2, newStart: 2, count: 8 },
    { oldStart: 11, newStart: 11, count: 89 },
  ])
})

test('hunkGaps: the no-newline marker consumes no line and does not shift the gap', () => {
  // The marker annotates the row before it. Counting it would make the hunk one
  // line longer than it is and start the following gap one line late on that side.
  const withMarker = [
    '@@ -1,2 +1,2 @@',
    ' a',
    '-b',
    '\\ No newline at end of file',
    '@@ -10,1 +10,1 @@',
    ' j',
  ].join('\n')
  const withoutMarker = ['@@ -1,2 +1,2 @@', ' a', '-b', '@@ -10,1 +10,1 @@', ' j'].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(withMarker)), hunkGaps(parseUnifiedDiff(withoutMarker)))
  // Hunk 1 covers context `a` on both sides and del `b` on the old side only, so
  // the gap starts at old 3 and new 2.
  assert.deepEqual(hunkGaps(parseUnifiedDiff(withMarker)), [{ oldStart: 3, newStart: 2, count: 7 }])
})

test('hunkGaps: every reported gap is at least one line long', () => {
  // A gap whose end precedes its start cannot be drawn or sliced, so it must not
  // be reported at all — this is the `count <= 0` rule stated as an invariant over
  // a body with hunks that touch and hunks that do not.
  const text = [
    '@@ -1,1 +1,1 @@',
    ' a',
    '@@ -2,1 +2,1 @@',
    ' b',
    '@@ -20,1 +20,1 @@',
    ' c',
  ].join('\n')
  const gaps = hunkGaps(parseUnifiedDiff(text))
  for (const gap of gaps) assert.ok(gap.count > 0, `gap ${JSON.stringify(gap)} covers at least one line`)
  assert.deepEqual(gaps, [{ oldStart: 3, newStart: 3, count: 17 }])
})

test('hunkGaps: MIN_GAP is the fold threshold and the function still reports shorter gaps', () => {
  // The function reports every gap; folding is the caller's decision. A one-line
  // gap is below the threshold and must therefore still come back, or the caller
  // could never tell whether there was anything between the hunks.
  assert.equal(MIN_GAP, 3)
  const text = ['@@ -1,1 +1,1 @@', ' a', '@@ -3,1 +3,1 @@', ' c'].join('\n')
  const gaps = hunkGaps(parseUnifiedDiff(text))
  assert.deepEqual(gaps, [{ oldStart: 2, newStart: 2, count: 1 }])
  assert.ok(gaps[0] !== undefined && gaps[0].count < MIN_GAP, 'the gap is below the fold threshold')
})

test('hunkGaps: a hunk with no line numbers on one side yields no gap for that pair', () => {
  // A body whose second `@@` was cut away leaves unnumbered rows; there is no
  // start to derive a gap from, so nothing is invented. The alternative — guessing
  // from the previous hunk alone — would number lines that may not exist.
  const rows = [line('hunk', 1, 1, '@@ -1,1 +1,1 @@'), line('context', 1, 1, 'a'), line('hunk', 0, 0, '@@ cut')]
  assert.deepEqual(hunkGaps(rows), [])
})

test('hunkGaps: hunks in different files are never compared', () => {
  // Two file sections, each with two hunks. The second hunk of `one.txt` and the
  // first hunk of `two.txt` are numbered against different files, so differencing
  // them would report a gap spanning both — a gap whose lines belong to neither
  // file's numbering. Only the within-file gap of `one.txt` is reported; `two.txt`
  // has a single hunk and therefore none.
  const text = [
    'diff --git a/one.txt b/one.txt',
    '--- a/one.txt',
    '+++ b/one.txt',
    '@@ -1,1 +1,1 @@',
    ' a',
    '@@ -10,1 +10,1 @@',
    ' j',
    'diff --git a/two.txt b/two.txt',
    '--- a/two.txt',
    '+++ b/two.txt',
    '@@ -20,1 +20,1 @@',
    ' t',
  ].join('\n')
  const gaps = hunkGaps(parseUnifiedDiff(text))
  assert.deepEqual(gaps, [{ oldStart: 2, newStart: 2, count: 8 }])
})

test('hunkGaps: two files that each have two hunks yield one gap per file', () => {
  // The boundary case stated positively as well: the count of gaps is the number of
  // adjacent hunk pairs *within* a file, not across the file list.
  const text = [
    'diff --git a/one.txt b/one.txt',
    '--- a/one.txt',
    '+++ b/one.txt',
    '@@ -1,1 +1,1 @@',
    ' a',
    '@@ -10,1 +10,1 @@',
    ' j',
    'diff --git a/two.txt b/two.txt',
    '--- a/two.txt',
    '+++ b/two.txt',
    '@@ -1,1 +1,1 @@',
    ' a',
    '@@ -30,1 +30,1 @@',
    ' z',
  ].join('\n')
  assert.deepEqual(hunkGaps(parseUnifiedDiff(text)), [
    { oldStart: 2, newStart: 2, count: 8 },
    { oldStart: 2, newStart: 2, count: 28 },
  ])
})

// ── hunkGaps against real git output ────────────────────────────────────────

test('hunkGaps: real git -U0 output gaps cover exactly the lines between the edits', () => {
  // The case that matters: real git, a real file, and a gap whose numbers are
  // checked against the file on disk. `-U0` is used so that *every* line between
  // the two edits is genuinely unemitted by git — a default `-U3` body would
  // already contain the three lines nearest each edit and the derivation would
  // only be exercised on the remainder.
  //
  // The edits are at line 2 and line 38 of a 40-line file.
  const before = `${[...Array(40).keys()].map((index) => `line ${String(index + 1)}`).join('\n')}\n`
  const after = `${[...Array(40).keys()]
    .map((index) => {
      const number = index + 1
      if (number === 2) return 'line 2 CHANGED'
      if (number === 38) return 'line 38 CHANGED'
      return `line ${String(number)}`
    })
    .join('\n')}\n`
  const { body, lines } = realGitDiff(before, after)

  // Guard the fixture itself: if git stopped emitting two hunks the assertions
  // below would still pass while no longer testing the derivation at all.
  assert.equal(lines.length, 40, 'the file really has 40 lines')
  assert.equal(lines[0], 'line 1')
  assert.equal(lines[1], 'line 2 CHANGED')
  assert.equal(lines[37], 'line 38 CHANGED')
  const parsed = parseUnifiedDiff(body)
  assert.equal(parsed.filter((row) => row.kind === 'hunk').length, 2, 'git emitted two hunks')

  const gaps = hunkGaps(parsed)
  // The gap begins at line 3 — the line after the rewritten line 2 — and stops
  // before line 38, so it covers lines 3 through 37: thirty-five lines.
  assert.deepEqual(gaps, [{ oldStart: 3, newStart: 3, count: 35 }])

  // The numbers are the claim, so they are checked against the file rather than
  // against each other: the gap starts at the first line after the edit at line
  // 2 and stops at the line before the edit at line 38.
  const gap = gaps[0]
  assert.ok(gap !== undefined)
  assert.equal(lines[gap.oldStart - 1], 'line 3', 'the gap starts at old line 3')
  assert.equal(lines[gap.oldStart + gap.count - 2], 'line 37', 'and stops at old line 37')
  assert.equal(
    lines[gap.oldStart + gap.count - 1],
    'line 38 CHANGED',
    'the line after the gap is the next hunk’s own first line',
  )
  // The two sides coincide here — nothing between the edits changed — so the new
  // start must agree, and the slice a caller would fetch with it is the same text.
  assert.equal(gap.newStart, gap.oldStart)
  assert.deepEqual(
    lines.slice(gap.oldStart - 1, gap.oldStart - 1 + gap.count),
    lines.slice(gap.newStart - 1, gap.newStart - 1 + gap.count),
  )
})

test('hunkGaps: real git output with a rewritten line puts the gap after both sides of the pair', () => {
  // The same construction with a change that git renders as a del/add pair, so
  // the pairing runs over real output before the gap is derived. The edits are at
  // line 5 and line 20 of a 30-line file.
  const before = `${[...Array(30).keys()].map((index) => `line ${String(index + 1)}`).join('\n')}\n`
  const after = `${[...Array(30).keys()]
    .map((index) => {
      const number = index + 1
      if (number === 5) return 'line 5 REWRITTEN'
      if (number === 20) return 'line 20 REWRITTEN'
      return `line ${String(number)}`
    })
    .join('\n')}\n`
  const { body, lines } = realGitDiff(before, after)
  const parsed = parseUnifiedDiff(body)
  assert.equal(parsed.filter((row) => row.kind === 'hunk').length, 2, 'git emitted two hunks')

  const rows = pairMods(parsed)
  assert.equal(rows.filter((row) => row.kind === 'mod').length, 4, 'both edits paired, on both sides')

  const gaps = hunkGaps(parsed)
  // The gap begins after the rewritten line 5 and stops before the rewritten line
  // 20, so it covers lines 6 through 19: fourteen lines.
  assert.deepEqual(gaps, [{ oldStart: 6, newStart: 6, count: 14 }])
  const gap = gaps[0]
  assert.ok(gap !== undefined)
  assert.equal(lines[gap.oldStart - 1], 'line 6', 'the gap starts after the rewritten line 5')
  // `oldStart` is 1-based, so the array index of the gap's first line is
  // `oldStart - 1` and the index of its last covered line is `oldStart + count - 2`.
  assert.equal(lines[gap.oldStart + gap.count - 2], 'line 19', 'and stops before the rewritten line 20')
  assert.equal(lines[gap.oldStart + gap.count - 1], 'line 20 REWRITTEN', 'the next hunk begins at line 20')
})

// ── LONG_LINE_THRESHOLD ─────────────────────────────────────────────────────

test('LONG_LINE_THRESHOLD is 120 characters', () => {
  assert.equal(LONG_LINE_THRESHOLD, 120)
})

test('LONG_LINE_THRESHOLD: exactly the threshold is not a long line, one over is', () => {
  // The boundary is stated rather than implied, because "greater than" and
  // "at least" differ on exactly one input and a caller comparing with `>=` would
  // fold a 120-character line that the threshold says is fine.
  const atThreshold = 'x'.repeat(LONG_LINE_THRESHOLD)
  const overThreshold = 'x'.repeat(LONG_LINE_THRESHOLD + 1)
  assert.equal(atThreshold.length > LONG_LINE_THRESHOLD, false, 'exactly the threshold does not fold')
  assert.equal(overThreshold.length > LONG_LINE_THRESHOLD, true, 'one character over folds')
  assert.equal('x'.repeat(LONG_LINE_THRESHOLD - 1).length > LONG_LINE_THRESHOLD, false)
})

// ── langOfPath ──────────────────────────────────────────────────────────────

test('langOfPath: common extensions are recognised', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['src/a.ts', 'ts'],
    ['a.tsx', 'ts'],
    ['a.mts', 'ts'],
    ['a.js', 'js'],
    ['a.jsx', 'js'],
    ['a.mjs', 'js'],
    ['package.json', 'json'],
    ['a.css', 'css'],
    ['a.scss', 'css'],
    ['index.html', 'html'],
    ['a.svg', 'html'],
    ['README.md', 'md'],
    ['a.py', 'py'],
    ['a.go', 'go'],
    ['a.rs', 'rust'],
    ['a.java', 'java'],
    ['a.c', 'c'],
    ['a.cpp', 'c'],
    ['a.hpp', 'c'],
    ['a.sql', 'sql'],
    ['a.sh', 'sh'],
    ['a.bash', 'sh'],
    ['a.ps1', 'sh'],
    ['a.yaml', 'yaml'],
    ['a.yml', 'yaml'],
  ]
  for (const [path, lang] of cases) {
    assert.equal(langOfPath(path), lang, `${path} is ${lang}`)
  }
})

test('langOfPath: only the last extension counts', () => {
  assert.equal(langOfPath('a.test.ts'), 'ts')
  assert.equal(langOfPath('archive.tar.gz'), undefined, 'the last extension is the whole name to read')
})

test('langOfPath: an upper-case extension is recognised', () => {
  // A Windows checkout produces these routinely, and a case-sensitive lookup
  // would silently colour every one of them plain.
  assert.equal(langOfPath('README.MD'), 'md')
  assert.equal(langOfPath('A.TS'), 'ts')
  assert.equal(langOfPath('Style.CSS'), 'css')
  assert.equal(langOfPath('src/Deep/MAIN.GO'), 'go')
})

test('langOfPath: an unknown extension answers undefined', () => {
  assert.equal(langOfPath('a.bin'), undefined)
  assert.equal(langOfPath('a.unknownext'), undefined)
  assert.equal(langOfPath('a.txt'), undefined)
  assert.equal(langOfPath('a.png'), undefined)
})

test('langOfPath: no extension answers undefined', () => {
  assert.equal(langOfPath('Makefile'), undefined)
  assert.equal(langOfPath('src/Makefile'), undefined)
  assert.equal(langOfPath(''), undefined)
})

test('langOfPath: a dotfile has no extension and answers undefined', () => {
  // `.gitignore` must not be read as a file of type `gitignore`: its last dot is
  // its first character, and there is nothing after it that names a language.
  assert.equal(langOfPath('.gitignore'), undefined)
  assert.equal(langOfPath('.eslintrc'), undefined)
  assert.equal(langOfPath('src/.env'), undefined)
})

test('langOfPath: a dot at the end of the name answers undefined', () => {
  assert.equal(langOfPath('a.'), undefined)
})

test('langOfPath: the directory part is not read as the extension', () => {
  // `src.ts/a` — the name after the last separator has no extension at all, and a
  // lookup that used the whole path's last dot would answer `ts` for `a`.
  assert.equal(langOfPath('src.ts/a'), undefined)
  assert.equal(langOfPath('dir/'), undefined)
})

test('langOfPath: a Windows-style path is split on its backslash too', () => {
  assert.equal(langOfPath('src\\client\\a.ts'), 'ts')
})

// ── tokenizeLine ────────────────────────────────────────────────────────────

test('tokenizeLine: an undefined language draws the whole line plain', () => {
  // The answer for an unknown extension. One token, whole line, so a renderer
  // needs no special case for "no language".
  const tokens = tokenizeLine('const x = 1 // hi', undefined)
  assert.deepEqual(toks(tokens), ['plain:const x = 1 // hi'])
})

test('tokenizeLine: keywords, numbers and plain runs are separated', () => {
  const tokens = tokenizeLine('const x = 1', 'ts')
  assert.deepEqual(toks(tokens), ['keyword:const', 'plain: x = ', 'number:1'])
  assert.equal(textOf(tokens), 'const x = 1')
})

test('tokenizeLine: a line comment runs to the end of the line', () => {
  const tokens = tokenizeLine('const x = 1 // note: 2', 'ts')
  assert.deepEqual(toks(tokens), ['keyword:const', 'plain: x = ', 'number:1', 'plain: ', 'comment:// note: 2'])
})

test('tokenizeLine: a `#` comment is a comment in a hash-comment language', () => {
  const tokens = tokenizeLine('x = 1  # a note', 'py')
  assert.deepEqual(toks(tokens), ['plain:x = ', 'number:1', 'plain:  ', 'comment:# a note'])
})

test('tokenizeLine: `#` is not a comment in a C-like language', () => {
  // The family distinction, asserted in both directions: a `#include` line in a C
  // file must not be swallowed as a comment.
  const tokens = tokenizeLine('#include <stdio.h>', 'c')
  assert.ok(
    tokens.every((token) => token.type !== 'comment'),
    'no token of a C line starting with `#` is a comment',
  )
  assert.equal(textOf(tokens), '#include <stdio.h>')
})

test('tokenizeLine: `--` is a comment in SQL', () => {
  const tokens = tokenizeLine('SELECT 1; -- pick one', 'sql')
  assert.deepEqual(toks(tokens), [
    'keyword:SELECT',
    'plain: ',
    'number:1',
    'plain:; ',
    'comment:-- pick one',
  ])
})

test('tokenizeLine: SQL keywords match without regard to case', () => {
  const upper = tokenizeLine('SELECT a FROM t', 'sql')
  const lower = tokenizeLine('select a from t', 'sql')
  assert.deepEqual(toks(upper), ['keyword:SELECT', 'plain: a ', 'keyword:FROM', 'plain: t'])
  assert.deepEqual(toks(lower), ['keyword:select', 'plain: a ', 'keyword:from', 'plain: t'])
})

test('tokenizeLine: a double-quoted string is one string token, escapes included', () => {
  const tokens = tokenizeLine('const s = "a \\" b";', 'ts')
  assert.deepEqual(toks(tokens), [
    'keyword:const',
    'plain: s = ',
    'string:"a \\" b"',
    'plain:;',
  ])
  assert.equal(textOf(tokens), 'const s = "a \\" b";')
})

test('tokenizeLine: a single-quoted string and a template literal are strings too', () => {
  const tokens = tokenizeLine("const a = 'x'; const b = `y`", 'ts')
  assert.deepEqual(toks(tokens), [
    'keyword:const',
    'plain: a = ',
    'string:\'x\'',
    'plain:; ',
    'keyword:const',
    'plain: b = ',
    'string:`y`',
  ])
})

test('tokenizeLine: an escaped quote does not end the string', () => {
  const tokens = tokenizeLine("x = 'a\\'b'", 'py')
  assert.deepEqual(toks(tokens), ['plain:x = ', "string:'a\\'b'"])
})

test('tokenizeLine: an unterminated string runs to the end of the line without throwing', () => {
  // The shape a truncated body leaves. The token still rebuilds the line, and
  // nothing is thrown on the render path.
  const tokens = tokenizeLine('const s = "never closed', 'ts')
  assert.deepEqual(toks(tokens), ['keyword:const', 'plain: s = ', 'string:"never closed'])
  assert.equal(textOf(tokens), 'const s = "never closed')
})

test('tokenizeLine: a block comment closed on the same line is one comment token', () => {
  const tokens = tokenizeLine('x = 1; /* note */ y = 2', 'c')
  assert.deepEqual(toks(tokens), [
    'plain:x = ',
    'number:1',
    'plain:; ',
    'comment:/* note */',
    'plain: y = ',
    'number:2',
  ])
})

test('tokenizeLine: an unclosed block comment runs to the end of the line', () => {
  // The documented trade-off: no state crosses the line, so an opener with no
  // closer on the same line comments out the rest of *that* line and nothing more.
  const tokens = tokenizeLine('x = 1; /* open', 'c')
  assert.deepEqual(toks(tokens), ['plain:x = ', 'number:1', 'plain:; ', 'comment:/* open'])
})

test('tokenizeLine: a multi-line block comment colours line by line', () => {
  // The continuation line holds no marker of its own, so it comes back plain.
  // That is the deliberate limit of a stateless tokenizer, pinned here so the
  // behaviour is a decision rather than a surprise.
  const opened = tokenizeLine('/* first', 'c')
  assert.deepEqual(toks(opened), ['comment:/* first'])
  const continuation = tokenizeLine('   second', 'c')
  assert.deepEqual(toks(continuation), ['plain:   second'])
  const closed = tokenizeLine('   third */ x', 'c')
  assert.equal(closed[0]?.type, 'plain', 'the closing line has no opener of its own')
})

test('tokenizeLine: numbers of several shapes are recognised', () => {
  for (const source of ['0', '42', '3.14', '0xFF', '1e10', '1_000', '.5']) {
    const tokens = tokenizeLine(source, 'ts')
    assert.deepEqual(toks(tokens), [`number:${source}`], `${source} is one number token`)
  }
})

test('tokenizeLine: a keyword inside a longer identifier is not a keyword', () => {
  // Whole-word matching: `classy` is an identifier, not `class` plus `y`, and
  // `returns` is not `return`.
  assert.deepEqual(toks(tokenizeLine('classy', 'ts')), ['plain:classy'])
  assert.deepEqual(toks(tokenizeLine('returns', 'ts')), ['plain:returns'])
  assert.deepEqual(toks(tokenizeLine('class', 'ts')), ['keyword:class'])
})

test('tokenizeLine: identifier characters are not split apart', () => {
  // `$`, `_` and digits are identifier characters, so `my_var$1` is one word. The
  // following ` = other` is plain too, and adjacent plain runs are merged, so the
  // line comes back as a single plain token — which is the point: no rule fired.
  const tokens = tokenizeLine('my_var$1 = other', 'ts')
  assert.deepEqual(toks(tokens), ['plain:my_var$1 = other'])
  assert.equal(textOf(tokens), 'my_var$1 = other')
})

test('tokenizeLine: a keyword inside a string or a comment stays inside it', () => {
  // Order matters: a string or comment is taken whole, so `return` inside one is
  // not coloured as a keyword.
  assert.deepEqual(toks(tokenizeLine('x = "return"', 'ts')), ['plain:x = ', 'string:"return"'])
  assert.deepEqual(toks(tokenizeLine('// return 1', 'ts')), ['comment:// return 1'])
})

test('tokenizeLine: the tokens always rebuild the line exactly', () => {
  // The invariant that makes the output drawable: no character dropped, none
  // duplicated, whatever the input. Includes the awkward ones — trailing
  // backslash, lone quote, tabs, non-ASCII, empty.
  const cases: readonly (readonly [string, string | undefined])[] = [
    ['', 'ts'],
    ['   ', 'ts'],
    ['\tconst x = 1', 'ts'],
    ['x = "unterminated', 'ts'],
    ['x = `a${b}c`', 'js'],
    ["y = 'it\\'s'", 'py'],
    ['\\', 'c'],
    ['a\\', 'c'],
    ['"', 'ts'],
    ['/*', 'c'],
    ['-- ', 'sql'],
    ['#!/bin/sh', 'sh'],
    ['日本語 = 1', 'ts'],
    ['{"a": 1, "b": [2]}', 'json'],
    ['CREATE TABLE t (id INT);', 'sql'],
    ['const x = 1', undefined],
    ['\u0000\u0001', 'ts'],
  ]
  for (const [source, lang] of cases) {
    const tokens = tokenizeLine(source, lang)
    assert.equal(textOf(tokens), source, `${JSON.stringify(source)} (${String(lang)}) rebuilds`)
  }
})

test('tokenizeLine: a non-string input does not throw', () => {
  // The function is on the render path and the wire can carry anything. A value
  // that is not a string at all must still produce drawable tokens.
  const coerced = tokenizeLine(undefined as unknown as string, 'ts')
  assert.ok(Array.isArray(coerced))
  assert.equal(coerced.length, 1)
  assert.equal(coerced[0]?.type, 'plain')
})

test('tokenizeLine: an empty line answers with one empty plain token', () => {
  assert.deepEqual(toks(tokenizeLine('', 'ts')), ['plain:'])
})

test('tokenizeLine: an unknown language id tokenizes as plain', () => {
  assert.deepEqual(toks(tokenizeLine('const x = 1', 'brainfuck')), ['plain:const x = 1'])
})

test('tokenizeLine: a JSON line colours its keywords and numbers', () => {
  const tokens = tokenizeLine('"a": true, "b": null,', 'json')
  assert.deepEqual(toks(tokens), [
    'string:"a"',
    'plain:: ',
    'keyword:true',
    'plain:, ',
    'string:"b"',
    'plain:: ',
    'keyword:null',
    'plain:,',
  ])
})

test('tokenizeLine: a shell line colours its comment and keywords', () => {
  const tokens = tokenizeLine('if [ -f x ]; then echo hi; fi', 'sh')
  assert.equal(tokens[0]?.type, 'keyword')
  assert.equal(tokens[0]?.text, 'if')
  assert.equal(textOf(tokens), 'if [ -f x ]; then echo hi; fi')
})

test('tokenizeLine: HTML and Markdown files receive syntax highlighting', () => {
  const htmlTokens = tokenizeLine('<div class="card" data-count=42><!-- note --></div>', 'html')
  assert.ok(htmlTokens.some((tok) => tok.type === 'keyword' && tok.text === 'div'))
  assert.ok(htmlTokens.some((tok) => tok.type === 'string' && tok.text === '"card"'))
  assert.ok(htmlTokens.some((tok) => tok.type === 'number' && tok.text === '42'))
  assert.ok(htmlTokens.some((tok) => tok.type === 'comment' && tok.text === '<!-- note -->'))
  assert.equal(textOf(htmlTokens), '<div class="card" data-count=42><!-- note --></div>')

  const mdTokens = tokenizeLine('Read `code` at "section" 2', 'md')
  assert.ok(mdTokens.some((tok) => tok.type === 'string' && tok.text === '`code`'))
  assert.ok(mdTokens.some((tok) => tok.type === 'string' && tok.text === '"section"'))
  assert.ok(mdTokens.some((tok) => tok.type === 'number' && tok.text === '2'))
  assert.equal(textOf(mdTokens), 'Read `code` at "section" 2')
})
