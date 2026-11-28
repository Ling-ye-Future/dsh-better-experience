/**
 * Tests for the unified-diff parser: how each line of a diff is classified, and
 * the old/new line number each row carries.
 *
 * The rules under test are the ones a reader would notice on screen and a type
 * checker cannot see at all — that the `---`/`+++` file headers are not mistaken
 * for a deletion and an addition, that the two gutters advance independently
 * through a hunk, and that a second hunk renumbers from its own header rather than
 * continuing the first. The parser is pure, so it is driven directly, with no DOM
 * and no Host.
 *
 * ## Why the ambiguity tests are the important ones
 *
 * A deleted line of SQL or Lua content is `-- drop this comment`, which git renders
 * as `--- drop this comment`; an added line beginning with `++` renders as
 * `+++ …`. Those look exactly like the `--- a/x` / `+++ b/x` file headers, and a
 * parser that resolved the collision by prefix alone would classify them as `meta`,
 * advance no cursor, and shift every later old-side line number by one — a wrong
 * gutter, not merely an ugly row. The tests below pin that with exact numbers, and
 * three of them run **real git** so the input is git's own output rather than a
 * hand-written approximation of it.
 *
 * The other inputs are written as real `git diff --no-color` output too, rather
 * than as hand-simplified fragments: a fragment that omits the header lines would
 * not exercise the classification order at all, and that order is the part of this
 * module most likely to break.
 * @module @local/dsh-git-scm/test/client/diff
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { parseUnifiedDiff, type GitDiffLine } from '#lib/client/diff.js'

/**
 * Render rows as `kind|old|new|text` lines.
 *
 * One flat string per row makes a whole expected parse expressible as a single
 * readable array, so a failure prints the row that differs instead of a deep
 * object diff. The fields are separated by `|` rather than `:` so that the `-`
 * standing for a `null` line number cannot be confused with the separator itself.
 * @param lines - the parsed rows.
 * @returns one string per row.
 */
function render(lines: readonly GitDiffLine[]): readonly string[] {
  return lines.map((line) => {
    const old = line.oldLine === null ? '-' : String(line.oldLine)
    const next = line.newLine === null ? '-' : String(line.newLine)
    return `${line.kind}|${old}|${next}|${line.text}`
  })
}

/** Just the kinds of a parse, for the cases where only the classification matters. */
function kinds(lines: readonly GitDiffLine[]): readonly string[] {
  return lines.map((line) => line.kind)
}

/**
 * Produce a real `git diff` body for one file, by running git.
 *
 * This is the same seam `test/host/helpers.ts` uses: real git in a real temporary
 * repository, with the identity and `core.autocrlf` pinned inside the repository so
 * the result does not depend on the developer's global config. Running git rather
 * than transcribing its output is what makes these cases evidence about the parser
 * instead of evidence about the fixture.
 * @param label - a prefix making a failure easy to attribute.
 * @param before - the file's committed content.
 * @param after - the file's content after the edit.
 * @returns git's `--no-color` diff of the one file.
 */
function realGitDiff(label: string, before: string, after: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-git-scm-diff-${label}-`))
  try {
    const run = (args: readonly string[]): string =>
      execFileSync('git', [...args], { cwd: dir, encoding: 'utf8', windowsHide: true })
    run(['init', '--quiet'])
    run(['config', 'user.email', 'test@example.invalid'])
    run(['config', 'user.name', 'DSH Test'])
    // Disabled so the body is byte-comparable on Windows rather than converted.
    run(['config', 'core.autocrlf', 'false'])
    run(['config', 'commit.gpgsign', 'false'])
    writeFileSync(join(dir, 'f.txt'), before, 'utf8')
    run(['add', 'f.txt'])
    run(['commit', '--quiet', '-m', 'init'])
    writeFileSync(join(dir, 'f.txt'), after, 'utf8')
    return run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'f.txt'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * A complete one-file modification diff, in the shape the Host returns it.
 *
 * The counts are self-consistent — three old-side lines and three new-side lines,
 * which is what `@@ -1,3 +1,3 @@` declares — because the parser closes a hunk when
 * its declared lines are spent, and a fixture that over-declared would leave the
 * hunk open past its own end and hide that.
 */
const ONE_FILE_DIFF = [
  'diff --git a/a.txt b/a.txt',
  'index 1234567..89abcde 100644',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1,3 +1,3 @@',
  ' context line',
  '-removed line',
  '+added line',
  ' another context',
].join('\n')

test('an empty body parses to no rows', () => {
  assert.deepEqual(parseUnifiedDiff(''), [])
})

test('a whitespace-only body parses to no rows', () => {
  // A body that is only newlines has no line to draw, and the panel already
  // reports that state as "no changes"; returning rows here would put an empty
  // gutter on screen next to a notice saying there is nothing to show.
  assert.deepEqual(parseUnifiedDiff('\n'), [])
  assert.deepEqual(parseUnifiedDiff('\n\n\n'), [])
  assert.deepEqual(parseUnifiedDiff('   '), [])
})

test('each kind of line is classified as itself', () => {
  const lines = parseUnifiedDiff(ONE_FILE_DIFF)
  assert.deepEqual(kinds(lines), ['meta', 'meta', 'meta', 'meta', 'hunk', 'context', 'del', 'add', 'context'])
})

test('the file headers are meta, not a deleted and an added line', () => {
  // This is the trap the module exists to avoid. `--- a/a.txt` and `+++ b/a.txt`
  // begin with the deletion and addition markers, so a parser that tested for the
  // markers first would draw the old-file header as a removed line and the
  // new-file header as an added line whose text starts with `++`. Neither is a
  // type error, and both are visible on screen, so the order is asserted here on
  // purpose rather than left to the implementation's shape.
  const lines = parseUnifiedDiff(ONE_FILE_DIFF)
  const oldHeader = lines[2]
  const newHeader = lines[3]
  assert.equal(oldHeader?.kind, 'meta', '`--- a/a.txt` is a header')
  assert.equal(newHeader?.kind, 'meta', '`+++ b/a.txt` is a header')
  assert.equal(oldHeader?.text, '--- a/a.txt', 'a meta row keeps the whole line, marker included')
  assert.equal(newHeader?.text, '+++ b/a.txt', 'a meta row keeps the whole line, marker included')
  assert.equal(oldHeader?.oldLine, null)
  assert.equal(oldHeader?.newLine, null)
  assert.equal(newHeader?.oldLine, null)
  assert.equal(newHeader?.newLine, null)
  assert.equal(
    lines.filter((line) => line.kind === 'del').length,
    1,
    'exactly one deletion in this diff: the content line, not the header',
  )
  assert.equal(
    lines.filter((line) => line.kind === 'add').length,
    1,
    'exactly one addition in this diff: the content line, not the header',
  )
})

test('the whole file header block is meta', () => {
  const lines = parseUnifiedDiff(ONE_FILE_DIFF)
  assert.deepEqual(render(lines.slice(0, 4)), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|index 1234567..89abcde 100644',
    'meta|-|-|--- a/a.txt',
    'meta|-|-|+++ b/a.txt',
  ])
})

test('a hunk header is its own kind and carries its start line numbers', () => {
  const lines = parseUnifiedDiff(ONE_FILE_DIFF)
  const header = lines[4]
  assert.equal(header?.kind, 'hunk')
  assert.equal(header?.text, '@@ -1,3 +1,3 @@', 'a hunk row keeps the whole line')
  assert.equal(header?.oldLine, 1, 'the header sits at the hunk start on the old side')
  assert.equal(header?.newLine, 1, 'and at the hunk start on the new side')
})

test('both gutters advance through a hunk of interleaved context, deletions and additions', () => {
  // The exact numbers are the point: a context line advances both sides, a
  // deletion advances only the old side and an addition only the new side. If the
  // two cursors were advanced together the gutters would drift apart at the first
  // change and every number after it would be wrong.
  assert.deepEqual(render(parseUnifiedDiff(ONE_FILE_DIFF)), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|index 1234567..89abcde 100644',
    'meta|-|-|--- a/a.txt',
    'meta|-|-|+++ b/a.txt',
    'hunk|1|1|@@ -1,3 +1,3 @@',
    'context|1|1|context line',
    'del|2|-|removed line',
    'add|-|2|added line',
    'context|3|3|another context',
  ])
})

test('an added row has no old line, a deleted row has no new line, a context row has both', () => {
  const lines = parseUnifiedDiff(ONE_FILE_DIFF)
  const added = lines[7]
  const removed = lines[6]
  const context = lines[5]
  assert.equal(added?.oldLine, null, 'an added line does not exist on the old side')
  assert.equal(typeof added?.newLine, 'number', 'but it does have a new-side number')
  assert.equal(removed?.newLine, null, 'a deleted line does not exist on the new side')
  assert.equal(typeof removed?.oldLine, 'number', 'but it does have an old-side number')
  assert.notEqual(context?.oldLine, null, 'a context line exists on both sides')
  assert.notEqual(context?.newLine, null, 'a context line exists on both sides')
})

test('the text of a marker row omits the marker', () => {
  // The renderer draws the marker in its own gutter column, so a marker left in
  // `text` would end up inside the code the user copies.
  const lines = parseUnifiedDiff(['@@ -1,3 +1,3 @@', ' x', '-x', '+x'].join('\n'))
  assert.deepEqual(render(lines.slice(1)), ['context|1|1|x', 'del|2|-|x', 'add|-|2|x'])
})

test('a marker row strips only the first character, never the indentation after it', () => {
  // Leading whitespace inside a line is code, not formatting: stripping it would
  // silently reindent the file the user is reading.
  const lines = parseUnifiedDiff(
    ['@@ -1,3 +1,3 @@', '     indented context', '-    indented del', '+    indented add'].join('\n'),
  )
  assert.deepEqual(render(lines.slice(1)), [
    'context|1|1|    indented context',
    'del|2|-|    indented del',
    'add|-|2|    indented add',
  ])
})

test('a second hunk renumbers from its own header instead of continuing the first', () => {
  // The gap between two hunks is not present in the body, so nothing but the
  // second `@@` line can say where it starts. A parser that carried the first
  // hunk's cursors forward would number the second hunk's lines as if the omitted
  // stretch were three lines long.
  const text = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+c',
    '@@ -10,2 +10,3 @@',
    ' d',
    '+e',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|--- a/a.txt',
    'meta|-|-|+++ b/a.txt',
    'hunk|1|1|@@ -1,3 +1,3 @@',
    'context|1|1|a',
    'del|2|-|b',
    'add|-|2|c',
    'hunk|10|10|@@ -10,2 +10,3 @@',
    'context|10|10|d',
    'add|-|11|e',
  ])
})

test('a hunk header with omitted counts still yields both start line numbers', () => {
  // git omits a count of one, so a single-line hunk is written `@@ -5 +5,2 @@`.
  // The start numbers are the only part the parser reads for numbering, and they
  // must survive the omission; the omitted count is also what bounds that side, so
  // it is read as one.
  const lines = parseUnifiedDiff(['@@ -5 +5,2 @@', ' five', '+six'].join('\n'))
  assert.deepEqual(render(lines), ['hunk|5|5|@@ -5 +5,2 @@', 'context|5|5|five', 'add|-|6|six'])
})

test('a hunk header may carry a function context after the closing @@', () => {
  // git appends the enclosing function to a hunk header, and that text belongs to
  // the header line rather than being a row of its own.
  const lines = parseUnifiedDiff(['@@ -1,3 +1,4 @@ function foo() {', ' a'].join('\n'))
  assert.equal(lines[0]?.kind, 'hunk')
  assert.equal(lines[0]?.text, '@@ -1,3 +1,4 @@ function foo() {')
  assert.deepEqual(render(lines.slice(1)), ['context|1|1|a'])
})

test('a pure addition numbers the new side from 1 and leaves every old number unset', () => {
  const text = [
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    'index 0000000..e69de29',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1,2 @@',
    '+one',
    '+two',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/new.txt b/new.txt',
    'meta|-|-|new file mode 100644',
    'meta|-|-|index 0000000..e69de29',
    'meta|-|-|--- /dev/null',
    'meta|-|-|+++ b/new.txt',
    'hunk|0|1|@@ -0,0 +1,2 @@',
    'add|-|1|one',
    'add|-|2|two',
  ])
})

test('a pure deletion numbers the old side and leaves every new number unset', () => {
  const text = [
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-one',
    '-two',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/gone.txt b/gone.txt',
    'meta|-|-|deleted file mode 100644',
    'meta|-|-|--- a/gone.txt',
    'meta|-|-|+++ /dev/null',
    'hunk|1|0|@@ -1,2 +0,0 @@',
    'del|1|-|one',
    'del|2|-|two',
  ])
})

test('a rename header block is entirely meta', () => {
  const text = [
    'diff --git a/old.txt b/new.txt',
    'similarity index 95%',
    'rename from old.txt',
    'rename to new.txt',
    'index 1234567..89abcde 100644',
    '--- a/old.txt',
    '+++ b/new.txt',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n')
  assert.deepEqual(kinds(parseUnifiedDiff(text)), [
    'meta',
    'meta',
    'meta',
    'meta',
    'meta',
    'meta',
    'meta',
    'hunk',
    'del',
    'add',
  ])
})

test('a copy header block and a mode-only change are entirely meta', () => {
  const text = [
    'diff --git a/a.txt b/b.txt',
    'similarity index 100%',
    'copy from a.txt',
    'copy to b.txt',
    'diff --git a/mode.txt b/mode.txt',
    'old mode 100644',
    'new mode 100755',
  ].join('\n')
  assert.deepEqual(kinds(parseUnifiedDiff(text)), [
    'meta',
    'meta',
    'meta',
    'meta',
    'meta',
    'meta',
    'meta',
  ])
})

test('a binary file section is meta', () => {
  const text = [
    'diff --git a/logo.png b/logo.png',
    'index 1234567..89abcde 100644',
    'Binary files a/logo.png and b/logo.png differ',
  ].join('\n')
  assert.deepEqual(kinds(parseUnifiedDiff(text)), ['meta', 'meta', 'meta'])
})

test('a literal binary patch body is not read as content', () => {
  // The `GIT binary patch` payload is base64 whose lines may begin with `+` or
  // `-`. Classifying those as content would draw a wall of nonsense in the diff
  // gutter, so the section marker is structural; the payload lines that carry no
  // marker fall through to the unnumbered fallback rather than to `add`/`del`.
  const text = [
    'diff --git a/logo.png b/logo.png',
    'GIT binary patch',
    'literal 1234',
    'zcmZQzU|?VY0RR91',
  ].join('\n')
  const lines = parseUnifiedDiff(text)
  assert.equal(lines[0]?.kind, 'meta')
  assert.equal(lines[1]?.kind, 'meta', 'the section marker is meta')
  assert.equal(lines[2]?.kind, 'context', 'an unmarked payload line falls back to context')
  assert.equal(lines[2]?.oldLine, null, 'and carries no line number')
  assert.equal(lines[3]?.kind, 'context')
})

test('the no-newline marker is meta', () => {
  const text = [
    '@@ -1,2 +1,2 @@',
    ' a',
    '-b',
    '\\ No newline at end of file',
    '+c',
    '\\ No newline at end of file',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'hunk|1|1|@@ -1,2 +1,2 @@',
    'context|1|1|a',
    'del|2|-|b',
    'meta|-|-|\\ No newline at end of file',
    'add|-|2|c',
    'meta|-|-|\\ No newline at end of file',
  ])
})

test('the no-newline marker does not consume the hunk line it describes', () => {
  // The marker annotates the line before it rather than occupying one of its own,
  // so it must not be counted against either side. This is the shape real git emits
  // when the old file lacked a trailing newline: the deleted line is marked, and the
  // replacement continues. If the marker wrongly drew down a count, the hunk would
  // be declared spent one line early and `+d` below would lose its number. The
  // fixture is verbatim git output for exactly that edit, asserted first so the
  // case cannot silently stop describing it.
  const body = realGitDiff('nonewline', 'a\nb', 'a\nc\nd\n')
  assert.match(body, /\n\\ No newline at end of file\r?\n/, 'git emitted the marker')
  const rows = parseUnifiedDiff(body).filter((line) => line.kind !== 'meta' || line.text.startsWith('\\'))
  assert.deepEqual(render(rows), [
    'hunk|1|1|@@ -1,2 +1,3 @@',
    'context|1|1|a',
    'del|2|-|b',
    'meta|-|-|\\ No newline at end of file',
    'add|-|2|c',
    'add|-|3|d',
  ])
})

test('marker lines outside any hunk are classified but carry no line numbers', () => {
  // A body whose hunk header was cut away still has to render. The text is known
  // and the position is not, so the numbers are left unset rather than invented —
  // a wrong number in the gutter is worse than an empty one.
  const text = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '+added with no hunk',
    '-removed with no hunk',
    ' context with no hunk',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|--- a/a.txt',
    'meta|-|-|+++ b/a.txt',
    'add|-|-|added with no hunk',
    'del|-|-|removed with no hunk',
    'context|-|-|context with no hunk',
  ])
})

test('a hunk closes once its declared lines are spent, without needing a new file section', () => {
  // This is the count-based boundary on its own, with no `diff --git` to fall back
  // on: the header declares one line on each side, so after ` a` the hunk is over
  // and the following `-` line is outside it. That line must therefore be
  // unnumbered — a parser that closed hunks only on `diff --git` would number it 2.
  const text = ['@@ -1,1 +1,1 @@', ' a', '-orphan after the hunk'].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'hunk|1|1|@@ -1,1 +1,1 @@',
    'context|1|1|a',
    'del|-|-|orphan after the hunk',
  ])
})

test('a hunk that closed by count is reopened by the next hunk header', () => {
  const text = ['@@ -1,1 +1,1 @@', ' a', '@@ -20,1 +20,1 @@', ' t'].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'hunk|1|1|@@ -1,1 +1,1 @@',
    'context|1|1|a',
    'hunk|20|20|@@ -20,1 +20,1 @@',
    'context|20|20|t',
  ])
})

test('a new file section ends the previous hunk so its lines are not renumbered', () => {
  // The second file has no hunk header of its own in this body, which is the shape
  // a truncated read leaves. Its `+` line must not continue the first file's new
  // cursor: numbering it as line 3 of a file it is not part of would be a lie
  // dressed as a feature.
  const text = [
    'diff --git a/one.txt b/one.txt',
    '--- a/one.txt',
    '+++ b/one.txt',
    '@@ -1,2 +1,2 @@',
    ' a',
    '+b',
    'diff --git a/two.txt b/two.txt',
    '--- a/two.txt',
    '+++ b/two.txt',
    '+orphan',
  ].join('\n')
  const lines = parseUnifiedDiff(text)
  assert.deepEqual(render(lines.slice(3, 6)), [
    'hunk|1|1|@@ -1,2 +1,2 @@',
    'context|1|1|a',
    'add|-|2|b',
  ])
  const orphan = lines[lines.length - 1]
  assert.equal(orphan?.kind, 'add')
  assert.equal(orphan?.newLine, null, 'the next file section reset the hunk state')
  assert.equal(orphan?.text, 'orphan')
})

test('a body truncated mid-hunk keeps the rows it did deliver', () => {
  // A byte ceiling can cut the body anywhere, including the middle of the last
  // line. The rows before the cut must be exactly what a complete body would have
  // produced, and the fragment must come back as a row rather than as an error.
  const truncated = ['@@ -1,4 +1,4 @@', ' one', '-two', '+TWO', ' thr'].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(truncated)), [
    'hunk|1|1|@@ -1,4 +1,4 @@',
    'context|1|1|one',
    'del|2|-|two',
    'add|-|2|TWO',
    'context|3|3|thr',
  ])
  // The same text with the fragment completed differs only in that last row, which
  // is what "the rows before the cut are unchanged" means.
  const completed = `${truncated}ee`
  assert.deepEqual(render(parseUnifiedDiff(completed)).slice(0, 4), render(parseUnifiedDiff(truncated)).slice(0, 4))
  assert.equal(parseUnifiedDiff(completed)[4]?.text, 'three')
})

test('a body truncated inside a hunk header does not throw', () => {
  // `@@ -1,4 +1` is not a hunk header by the grammar — it has no closing `@@` —
  // so it falls through to the fallback rather than setting cursors from a number
  // that was never finished.
  const lines = parseUnifiedDiff(
    ['diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1,4 +1'].join('\n'),
  )
  assert.deepEqual(render(lines), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|--- a/a.txt',
    'meta|-|-|+++ b/a.txt',
    'context|-|-|@@ -1,4 +1',
  ])
})

test('a body truncated immediately after a file header renders its header and nothing else', () => {
  const lines = parseUnifiedDiff('diff --git a/a.txt b/a.txt')
  assert.deepEqual(render(lines), ['meta|-|-|diff --git a/a.txt b/a.txt'])
})

test('a lone hunk header with no body parses to the header row alone', () => {
  assert.deepEqual(render(parseUnifiedDiff('@@ -1,3 +1,4 @@')), ['hunk|1|1|@@ -1,3 +1,4 @@'])
})

test('a CRLF body has its line terminators stripped and its content preserved', () => {
  // A Windows working copy can hand the body back with CRLF endings. A trailing
  // `\r` left on the text would render as a stray glyph at the end of every row
  // and would also break the equality a copy gesture produces.
  const crlf = ONE_FILE_DIFF.split('\n').join('\r\n')
  const lines = parseUnifiedDiff(crlf)
  assert.deepEqual(render(lines), render(parseUnifiedDiff(ONE_FILE_DIFF)))
  for (const line of lines) {
    assert.ok(!line.text.includes('\r'), `no carriage return survives in ${JSON.stringify(line.text)}`)
  }
})

test('a CRLF body with no trailing newline is still fully parsed', () => {
  const lines = parseUnifiedDiff(['@@ -1,2 +1,2 @@', ' a', '-b', '+c'].join('\r\n'))
  assert.deepEqual(render(lines), [
    'hunk|1|1|@@ -1,2 +1,2 @@',
    'context|1|1|a',
    'del|2|-|b',
    'add|-|2|c',
  ])
})

test('a CRLF body does not leave a carriage return on a meta or hunk row either', () => {
  // The strip happens before classification, so it applies to the structural rows
  // too. A `\r` left on a hunk header would break the header regex and silently
  // cost every line number in that hunk.
  const lines = parseUnifiedDiff(ONE_FILE_DIFF.split('\n').join('\r\n'))
  assert.equal(lines[4]?.kind, 'hunk', 'the hunk header was still recognised')
  assert.equal(lines[4]?.text, '@@ -1,3 +1,3 @@')
  assert.equal(lines[2]?.text, '--- a/a.txt')
})

test('a blank line inside a body becomes an unnumbered context row', () => {
  // The blank line is not a context line — a context line always begins with a
  // space — so it has no place in either numbering sequence. It is kept as a row
  // so the body's line count still matches what was read.
  const lines = parseUnifiedDiff(['@@ -1,2 +1,2 @@', ' a', '', ' b'].join('\n'))
  assert.deepEqual(render(lines), [
    'hunk|1|1|@@ -1,2 +1,2 @@',
    'context|1|1|a',
    'context|-|-|',
    'context|2|2|b',
  ])
})

test('a trailing newline does not produce a phantom row', () => {
  // git terminates its last line, so the split leaves one empty segment that is
  // not a line of the diff. Only that one is dropped: the blank line *inside* a
  // body above is a real row and must survive.
  const withNewline = `${ONE_FILE_DIFF}\n`
  assert.equal(parseUnifiedDiff(withNewline).length, parseUnifiedDiff(ONE_FILE_DIFF).length)
})

test('unrecognised input is returned as rows instead of throwing', () => {
  // The parser is on the render path, so it must survive anything the wire can
  // carry: one thrown error here would take the whole sidebar down.
  const junk = ['@@', '@@ @@', 'not a diff at all', '\u0000\u0001', '§¶', '@@ -x +y @@']
  for (const text of junk) {
    const lines = parseUnifiedDiff(text)
    assert.ok(Array.isArray(lines), `${JSON.stringify(text)} produced an array`)
    assert.equal(lines.length, 1)
    assert.equal(lines[0]?.oldLine, null)
    assert.equal(lines[0]?.newLine, null)
  }
})

// ── the `---`/`+++` collision: content that looks like a file header ─────────

test('a deleted line whose content starts with `-- ` is a deletion, and the line after it keeps its number', () => {
  // The collision that the count-based boundary exists to resolve. git renders the
  // deleted SQL comment `-- drop this comment` as `--- drop this comment`, which is
  // character-for-character the shape of an old-file header. Classifying it as
  // `meta` would not only mislabel the row: it would advance no cursor, so every
  // later old-side number would be one too low. The trailing context line is
  // therefore asserted by number, not merely by kind.
  const text = [
    'diff --git a/q.sql b/q.sql',
    'index aff9ff4..68c34f6 100644',
    '--- a/q.sql',
    '+++ b/q.sql',
    '@@ -1,3 +1,2 @@',
    ' select 1;',
    '--- drop this comment',
    ' select 3;',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/q.sql b/q.sql',
    'meta|-|-|index aff9ff4..68c34f6 100644',
    'meta|-|-|--- a/q.sql',
    'meta|-|-|+++ b/q.sql',
    'hunk|1|1|@@ -1,3 +1,2 @@',
    'context|1|1|select 1;',
    'del|2|-|-- drop this comment',
    'context|3|2|select 3;',
  ])
})

test('a deleted line whose content starts with `++ ` is still a deletion', () => {
  // The old side can lose a line whose content begins with `++`. git prepends the
  // deletion marker, so this renders as `-++ was here` — it does not collide with
  // the `+++ ` header the way a deletion starting with `-- ` collides with `--- `.
  // The case is kept because it is the near-miss: it is one character away from the
  // collision, and a parser that matched the marker too loosely would take it.
  const text = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,2 +1,1 @@',
    ' keep',
    '-++ was here',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|--- a/a.txt',
    'meta|-|-|+++ b/a.txt',
    'hunk|1|1|@@ -1,2 +1,1 @@',
    'context|1|1|keep',
    'del|2|-|++ was here',
  ])
})

test('an added line whose content starts with `++ ` is an addition, and the line after it keeps its number', () => {
  // git renders the added Markdown content `++ increment` as `+++ increment`. The
  // new-side cursor must advance, or every later new-side number is one too low.
  const text = [
    'diff --git a/r.txt b/r.txt',
    'index e584f07..f5b3266 100644',
    '--- a/r.txt',
    '+++ b/r.txt',
    '@@ -1,2 +1,3 @@',
    ' alpha',
    '+++ increment',
    ' omega',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/r.txt b/r.txt',
    'meta|-|-|index e584f07..f5b3266 100644',
    'meta|-|-|--- a/r.txt',
    'meta|-|-|+++ b/r.txt',
    'hunk|1|1|@@ -1,2 +1,3 @@',
    'context|1|1|alpha',
    'add|-|2|++ increment',
    'context|2|3|omega',
  ])
})

test('an added line whose content starts with `-- ` is an addition, not a deletion', () => {
  // `+-- x` begins with `+`, so it is an addition whose text is `-- x`. This case
  // was already classified correctly before the hunk boundary existed; it is kept
  // as a regression guard that the fix did not move it.
  const text = ['@@ -1,1 +1,2 @@', ' a', '+-- added comment'].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'hunk|1|1|@@ -1,1 +1,2 @@',
    'context|1|1|a',
    'add|-|2|-- added comment',
  ])
})

test('a file header after a hunk that closed by count is meta, not a deletion', () => {
  // The second file has no hunk of its own here, so its `--- a/two.txt` can only be
  // recognised as a header if the first hunk was already closed by its own counts.
  const text = [
    'diff --git a/one.txt b/one.txt',
    '--- a/one.txt',
    '+++ b/one.txt',
    '@@ -1,2 +1,2 @@',
    ' a',
    ' b',
    'diff --git a/two.txt b/two.txt',
    '--- a/two.txt',
    '+++ b/two.txt',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/one.txt b/one.txt',
    'meta|-|-|--- a/one.txt',
    'meta|-|-|+++ b/one.txt',
    'hunk|1|1|@@ -1,2 +1,2 @@',
    'context|1|1|a',
    'context|2|2|b',
    'meta|-|-|diff --git a/two.txt b/two.txt',
    'meta|-|-|--- a/two.txt',
    'meta|-|-|+++ b/two.txt',
  ])
})

// ── real git output, end to end ──────────────────────────────────────────────

test('real git: a deleted line rendered as `--- …` parses as a deletion with the next line numbered correctly', () => {
  const body = realGitDiff('sql', 'select 1;\n-- drop this comment\nselect 3;\n', 'select 1;\nselect 3;\n')
  // Guard the fixture itself: if a future git rendered this line some other way the
  // assertion below would still pass while no longer testing the collision at all.
  assert.match(body, /\n--- drop this comment\r?\n/, 'git rendered the deletion as `--- …`')

  // Only the hunk onward is compared, because the `index` line carries a hash that
  // is not stable across repositories.
  const rows = parseUnifiedDiff(body).filter((line) => line.kind !== 'meta')
  assert.deepEqual(render(rows), [
    'hunk|1|1|@@ -1,3 +1,2 @@',
    'context|1|1|select 1;',
    'del|2|-|-- drop this comment',
    'context|3|2|select 3;',
  ])
})

test('real git: an added line rendered as `+++ …` parses as an addition with the next line numbered correctly', () => {
  const body = realGitDiff('md', 'alpha\nomega\n', 'alpha\n++ increment\nomega\n')
  assert.match(body, /\n\+\+\+ increment\r?\n/, 'git rendered the addition as `+++ …`')

  const rows = parseUnifiedDiff(body).filter((line) => line.kind !== 'meta')
  assert.deepEqual(render(rows), [
    'hunk|1|1|@@ -1,2 +1,3 @@',
    'context|1|1|alpha',
    'add|-|2|++ increment',
    'context|2|3|omega',
  ])
})

test('real git: a whole multi-hunk body parses with every content line numbered', () => {
  // Two hunks far enough apart that git emits them separately, with an ambiguous
  // deletion in each, so the second hunk's own counts and start are exercised
  // against real output rather than a transcription of it.
  const lines = ['a', '-- one', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', '-- two', 'm']
  const before = `${lines.join('\n')}\n`
  const after = `${lines.filter((line) => !line.startsWith('-- ')).join('\n')}\n`
  const body = realGitDiff('multi', before, after)
  const rows = parseUnifiedDiff(body).filter((line) => line.kind !== 'meta')
  assert.equal(rows.filter((line) => line.kind === 'hunk').length, 2, 'git emitted two hunks')
  // Every ambiguous deletion keeps its exact old-side number, and every context
  // line keeps both of its numbers.
  assert.deepEqual(
    rows.filter((line) => line.kind === 'del').map((line) => `${String(line.oldLine)}:${line.text}`),
    ['2:-- one', '14:-- two'],
  )
  for (const row of rows) {
    if (row.kind !== 'context') continue
    assert.equal(typeof row.oldLine, 'number', `context ${JSON.stringify(row.text)} has an old number`)
    assert.equal(typeof row.newLine, 'number', `context ${JSON.stringify(row.text)} has a new number`)
  }
})

test('every row of a realistic multi-file diff is accounted for', () => {
  // The end-to-end shape: two file sections, two hunks, a rename, and a
  // no-newline marker, checked as one value so a regression in any single rule
  // shows up as the row that moved.
  const text = [
    'diff --git a/a.txt b/a.txt',
    'index 1234567..89abcde 100644',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-drop',
    '+add',
    '\\ No newline at end of file',
    'diff --git a/old.txt b/new.txt',
    'similarity index 90%',
    'rename from old.txt',
    'rename to new.txt',
    '--- a/old.txt',
    '+++ b/new.txt',
    '@@ -5,2 +5,2 @@',
    ' x',
    '-y',
    '+z',
  ].join('\n')
  assert.deepEqual(render(parseUnifiedDiff(text)), [
    'meta|-|-|diff --git a/a.txt b/a.txt',
    'meta|-|-|index 1234567..89abcde 100644',
    'meta|-|-|--- a/a.txt',
    'meta|-|-|+++ b/a.txt',
    'hunk|1|1|@@ -1,2 +1,2 @@',
    'context|1|1|keep',
    'del|2|-|drop',
    'add|-|2|add',
    'meta|-|-|\\ No newline at end of file',
    'meta|-|-|diff --git a/old.txt b/new.txt',
    'meta|-|-|similarity index 90%',
    'meta|-|-|rename from old.txt',
    'meta|-|-|rename to new.txt',
    'meta|-|-|--- a/old.txt',
    'meta|-|-|+++ b/new.txt',
    'hunk|5|5|@@ -5,2 +5,2 @@',
    'context|5|5|x',
    'del|6|-|y',
    'add|-|6|z',
  ])
})
