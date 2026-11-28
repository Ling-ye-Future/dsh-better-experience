/**
 * Unified-diff parsing: the rows a renderer draws, and the line number each row
 * carries on either side of the change.
 *
 * The Host returns a diff as one block of text produced by `git diff --no-color
 * --no-ext-diff --no-textconv` (or `diff-tree -p --root`), which means it carries
 * no ANSI escapes and no colour to interpret — only the plain unified format. The
 * panel used to put that whole block into a single `<pre>`, so every line looked
 * alike. Turning the block into rows is what lets each row be drawn with its own
 * gutter, marker and tint, and it is done here rather than inside a component for
 * the usual reason: a parser tested without a DOM is a parser whose edge cases can
 * actually be asserted.
 *
 * ## Why a hunk's declared line counts decide where the header rules apply
 *
 * The leading character of a unified-diff line is normally its classification —
 * `+` added, `-` deleted, ` ` context — *except* for the structural header lines,
 * and the file header is the trap: `--- a/x.txt` and `+++ b/x.txt` begin with the
 * deletion and addition markers. A parser that tested the markers first would draw
 * the old-file header as a removed line.
 *
 * The obvious repair — recognise the header prefixes before the markers — is
 * wrong, and wrong in a way that corrupts data rather than merely mislabelling it.
 * A deleted line of SQL or Lua content is `-- drop this comment`, which git renders
 * as `--- drop this comment`; an added line of Markdown content beginning with
 * `++` renders as `+++ …`. Those are *inside* a hunk, where a header cannot
 * appear, and a prefix test that ran there would swallow the line as `meta`,
 * advance no cursor, and shift every subsequent old-side line number by one. The
 * gutter would then disagree with the file the user is reading, which is worse than
 * an ugly row.
 *
 * So the header prefixes are consulted only where a header can actually occur:
 * *outside* a hunk. Where a hunk begins and ends is not guessed — the hunk header
 * `@@ -a,b +c,d @@` already declares that it contains exactly `b` old-side and `d`
 * new-side lines, so the parser tracks the two remaining counts and the hunk is
 * over the moment both reach zero. This is what the mature diff viewers do, and it
 * removes the ambiguity by construction instead of by guessing from prefixes.
 *
 * ## Why nothing here may throw
 *
 * The text arrives over a wire and is subject to a byte ceiling, so the last line
 * can be cut in half, a hunk header can be the last thing that survived, and the
 * body can end in the middle of a file section. A renderer that had to guard every
 * call would eventually forget to, and one thrown error would take down the whole
 * sidebar. Every input therefore produces an array; the worst case is a row drawn
 * as context with no line numbers, which is a cosmetic loss rather than a crash.
 *
 * ## Why the marker character is stripped from `text`
 *
 * The renderer draws the marker in its own gutter column, where it can be styled
 * as part of the gutter rather than as content. Leaving the marker in `text` would
 * put it inside the code, so the copy gesture and any future syntax highlighting
 * would carry a stray `+` that is not in the file. `meta` and `hunk` rows keep
 * their whole line, because for those rows the line *is* the content and there is
 * no marker to strip.
 * @module @local/dsh-git-scm/client/diff
 */

/** How one line of a unified diff relates to the two sides of the change. */
export type GitDiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'context'

/** One row of a parsed unified diff. */
export interface GitDiffLine {
  readonly kind: GitDiffLineKind
  /** The line's number on the old side, or `null` where that side has no line. */
  readonly oldLine: number | null
  /** The line's number on the new side, or `null` where that side has no line. */
  readonly newLine: number | null
  /** The line's content, WITHOUT its leading marker character. */
  readonly text: string
}

/**
 * The structural lines that carry no marker character.
 *
 * Every entry ends where git puts a separator — the space after the keyword, or
 * the keyword's own end for the two that take a free-form argument — so a line of
 * *content* that merely begins with one of these words is not swallowed. This list
 * is consulted only outside a hunk; see the module doc for why consulting it inside
 * one would corrupt line numbers.
 */
const META_PREFIXES: readonly string[] = [
  'diff --git ',
  'index ',
  // The two entries that look exactly like a deleted and an added line. They are
  // safe here because this list is never consulted inside a hunk, where such a
  // line is content by definition.
  '--- ',
  '+++ ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  'Binary files ',
  'GIT binary patch',
]

/**
 * `diff --git ` is the one line that starts a new file section.
 *
 * It is therefore a hard boundary: it ends any hunk still open and resets the
 * parser to header interpretation. The hunk's own counts normally close it first,
 * so this is the defensive path — it is what keeps a body whose counts never
 * exhausted, because a truncation cut the hunk short, from numbering the next
 * file's lines as a continuation of this one.
 */
const FILE_SECTION_PREFIX = 'diff --git '

/**
 * A hunk header: `@@ -oldStart[,oldCount] +newStart[,newCount] @@`.
 *
 * Both the start numbers and the counts are read, because the counts are what
 * bound the hunk. The counts are optional — git omits a count of one, writing
 * `@@ -5 +5,2 @@` — and the trailing ` @@` is not required to be the end of the
 * line, because git may append the enclosing function's name to a C-style hunk
 * header and that text is part of the header, not a separate line.
 */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * Read a start line number out of a hunk header.
 *
 * The regex guarantees the group is present, but the type system cannot know that
 * and a `NaN` cursor would silently poison every line number after it, so the
 * value is validated rather than asserted. `0` is a legitimate start — a pure
 * addition is `@@ -0,0 +1,N @@` — which is why the fallback is a number and not
 * `null`.
 * @param value - the captured digit string.
 * @returns the number, or `0` if the capture was somehow absent.
 */
function startLine(value: string | undefined): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Read a hunk's declared line count off one side.
 *
 * An omitted count means that side has exactly one line, which is how git writes a
 * single-line side. The value is never negative and never `NaN`, so the countdown
 * that bounds the hunk cannot run past zero or stall.
 * @param value - the captured digit string, or `undefined` when git omitted it.
 * @returns the count, at least `0`.
 */
function hunkCount(value: string | undefined): number {
  if (value === undefined) return 1
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 1
  return Math.max(0, parsed)
}

/**
 * Whether a line is one of the structural header lines that carry no marker.
 *
 * Only meaningful outside a hunk; inside one these prefixes are content.
 * @param line - one line of the diff, with its line ending already removed.
 * @returns whether it should be drawn as `meta`.
 */
function isMetaLine(line: string): boolean {
  for (const prefix of META_PREFIXES) {
    if (line.startsWith(prefix)) return true
  }
  return false
}

/**
 * Parse a unified diff body into the rows a renderer draws.
 *
 * The returned rows are in file order and carry no state: a caller may hold them,
 * filter them, or memoize them against the text's identity without coordinating
 * with anything else.
 *
 * Line numbers are reconstructed from the hunk headers, not from position in the
 * text, so a multi-hunk diff numbers correctly across the gaps between hunks —
 * each `@@` resets both cursors to its own start. A `+` row advances only the new
 * side and a `-` row only the old side, which is what makes the two gutters
 * disagree exactly where the file changed.
 *
 * Which rule set applies to a line depends on whether a hunk is open, and the
 * hunk's own declared counts decide that: see the module doc for why the header
 * prefixes must not be consulted inside one.
 *
 * Marker lines that appear outside any hunk — before the first `@@`, or after a
 * `diff --git` that starts the next file — are still classified as `add`, `del` or
 * `context`, but with both line numbers `null`: their text is known and their
 * position is not, and inventing a number there would be worse than admitting the
 * gap. That is the state a body truncated after a file header leaves behind, and
 * it must render rather than fail.
 * @param text - the diff body, as the Host returned it. ANSI escapes are not
 *   expected and are not stripped; the Host is invoked with `--no-color`.
 * @returns one row per line of input, in order; empty for empty input.
 */
export function parseUnifiedDiff(text: string): readonly GitDiffLine[] {
  // A body that is only whitespace has no rows to draw. This is also the state the
  // panel already reports as "no changes", so returning nothing keeps the parser
  // and the notice from disagreeing about whether there is anything to show.
  if (text.trim() === '') return []

  const rawLines = text.split('\n')
  // git terminates its last line, so the split leaves one trailing empty segment
  // that is not a line of the diff. Dropping exactly one — rather than trimming
  // every empty line — keeps a genuinely blank line inside the body, which is a
  // real context line, intact.
  if (rawLines[rawLines.length - 1] === '') rawLines.pop()

  const lines: GitDiffLine[] = []
  /** Whether a hunk header has been seen and its declared lines are not yet spent. */
  let inHunk = false
  /** The next line number on the old side, valid only while {@link inHunk}. */
  let oldCursor = 0
  /** The next line number on the new side, valid only while {@link inHunk}. */
  let newCursor = 0
  /** Old-side lines the open hunk still declares and has not yet been given. */
  let oldRemaining = 0
  /** New-side lines the open hunk still declares and has not yet been given. */
  let newRemaining = 0

  for (const raw of rawLines) {
    // A Windows working copy can hand the body back with CRLF endings. Only the
    // terminator is removed: indentation is part of the code, so no other
    // whitespace is touched. This happens before classification so a `\r` cannot
    // break the hunk-header match and silently cost a whole hunk its numbers.
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw

    // `\ No newline at end of file`. Content lines always begin with ` `, `+` or
    // `-`, so a backslash in column 0 can only be this marker — inside a hunk or
    // out of one, and including the partial marker a truncated body leaves behind.
    // It describes the line before it rather than occupying one of its own, so it
    // consumes neither count.
    if (line.startsWith('\\')) {
      lines.push({ kind: 'meta', oldLine: null, newLine: null, text: line })
      continue
    }

    // A hunk header resets the cursors *and* the counts. Checking it before the
    // marker rules is safe — `@` is not a marker — and it is what lets a second
    // hunk start correctly even when the first one's counts never exhausted
    // because a truncation cut its body short.
    const hunk = HUNK_HEADER.exec(line)
    if (hunk !== null) {
      oldCursor = startLine(hunk[1])
      newCursor = startLine(hunk[3])
      oldRemaining = hunkCount(hunk[2])
      newRemaining = hunkCount(hunk[4])
      inHunk = true
      lines.push({ kind: 'hunk', oldLine: oldCursor, newLine: newCursor, text: line })
      continue
    }

    // A new file section closes whatever hunk was open. A content line can never
    // begin with this prefix — it would have to be `+diff --git …` or similar —
    // so recognising it here cannot swallow content.
    if (line.startsWith(FILE_SECTION_PREFIX)) {
      inHunk = false
      lines.push({ kind: 'meta', oldLine: null, newLine: null, text: line })
      continue
    }

    // Outside a hunk the structural lines are recognised first, which is the only
    // place `--- a/x` and `+++ b/x` are headers rather than content. Inside a hunk
    // this test is skipped entirely, so a deleted SQL comment rendered as
    // `--- drop this comment` stays a deletion and keeps its line number.
    if (!inHunk && isMetaLine(line)) {
      lines.push({ kind: 'meta', oldLine: null, newLine: null, text: line })
      continue
    }

    // The marker rules. They are shared between the two states; `inHunk` only
    // decides whether there is a number to give and whether the hunk's remaining
    // counts are drawn down.
    if (line.startsWith('+')) {
      lines.push({ kind: 'add', oldLine: null, newLine: inHunk ? newCursor : null, text: line.slice(1) })
      if (inHunk) {
        newCursor += 1
        // Clamped so a malformed header — `@@ -0,0 +0,0 @@`, which declares no
        // lines at all — cannot drive a count negative and leave the hunk open.
        newRemaining = Math.max(0, newRemaining - 1)
        if (oldRemaining === 0 && newRemaining === 0) inHunk = false
      }
      continue
    }

    if (line.startsWith('-')) {
      lines.push({ kind: 'del', oldLine: inHunk ? oldCursor : null, newLine: null, text: line.slice(1) })
      if (inHunk) {
        oldCursor += 1
        oldRemaining = Math.max(0, oldRemaining - 1)
        if (oldRemaining === 0 && newRemaining === 0) inHunk = false
      }
      continue
    }

    if (line.startsWith(' ')) {
      lines.push({
        kind: 'context',
        oldLine: inHunk ? oldCursor : null,
        newLine: inHunk ? newCursor : null,
        text: line.slice(1),
      })
      if (inHunk) {
        oldCursor += 1
        newCursor += 1
        oldRemaining = Math.max(0, oldRemaining - 1)
        newRemaining = Math.max(0, newRemaining - 1)
        if (oldRemaining === 0 && newRemaining === 0) inHunk = false
      }
      continue
    }

    // Everything else — a blank line, a truncated fragment, a `\r`-only line, a
    // stray `@@` with no numbers after it, a binary-patch payload line, or a marker
    // line outside any hunk. It is drawn as context with no numbers rather than
    // dropped or thrown over: the row is what the reader needs to see that
    // something is there, and this is the branch that guarantees the function
    // always returns.
    lines.push({ kind: 'context', oldLine: null, newLine: null, text: line })
  }

  return lines
}
