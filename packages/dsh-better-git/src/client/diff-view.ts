/**
 * The diff *presentation* model: rewrite pairing, intra-line diffs, the gaps
 * between hunks, and lightweight syntax colouring.
 *
 * {@link module:@local/dsh-git-scm/client/diff} answers "what lines did git
 * report, and where do they sit on either side". This module answers the four
 * questions a reader asks on top of that, and it answers them as pure data so
 * that every rule below is assertable without a DOM:
 *
 * 1. Which old lines and new lines are the *same* line rewritten, rather than an
 *    unrelated deletion followed by an unrelated addition?
 * 2. Inside such a rewritten pair, which characters actually changed?
 * 3. What lines did git *not* emit between two hunks, and what are their
 *    numbers?
 * 4. Which runs of a line are a comment, a string, a number or a keyword?
 *
 * ## Why rewritten lines are paired at all
 *
 * Unified diff is a line-level format with no notion of "modified": editing one
 * character of one line is reported as a deletion and an addition, and a viewer
 * that draws those as two independent rows tells the reader the line was
 * replaced when it was in fact altered. Pairing the two runs and marking the
 * overlap `mod` is what lets the renderer tint an alteration differently from a
 * wholesale replacement, and it is the precondition for the intra-line diff:
 * a character-level comparison is only meaningful between a line and *its*
 * successor, never between a deletion and some arbitrary later addition.
 *
 * ## Why the gap between two hunks needs no new Host call
 *
 * git emits a hunk only around changes and leaves the unchanged lines between
 * two hunks out of the body entirely — with the default three lines of context,
 * forty unchanged lines collapse to a single omitted stretch. Those lines exist
 * in the file and the reader may well want them, but nothing in the diff text
 * says what they are.
 *
 * Their *numbers*, however, are already known: the parser gives every hunk its
 * own start on both sides (`@@ -35,6 +35,6 @@` starts at 35), and the rows
 * inside a hunk say exactly how many lines it consumed on each side. The omitted
 * stretch therefore begins where the previous hunk's consumption ended and stops
 * where the next hunk's header starts. Deriving it here — instead of teaching
 * the diff route to emit `-U<large>` or a second "full file" body — is what keeps
 * this enhancement a drawing change: the *content* of a gap is only ever fetched
 * when the user actually expands it, through the existing show-file route, which
 * already returns a file's text at a revision.
 *
 * ## What this module deliberately does not do
 *
 * The colouring is a lightweight tokenizer, not a parser: it recognises the
 * four token classes that carry most of the visual benefit (comments, strings,
 * numbers, keywords) keyed on the file extension, and it holds no state across
 * lines, so a multi-line block comment or a template literal spanning several
 * lines is coloured line by line and the continuation lines may fall back to
 * `plain`. A full language grammar would be an order of magnitude more code for
 * a difference the reader rarely notices in a diff gutter, and it would have to
 * be right for every language to avoid colouring code wrongly. This trade-off is
 * taken knowingly: the tokenizer covers the common cases on one line and never
 * throws.
 * @module @local/dsh-git-scm/client/diff-view
 */

import type { GitDiffLine } from './diff.js'

/** Target visible-window size (rows) for virtualized diff rendering and lazy tokenization. */
export const DIFF_VIRTUAL_WINDOW_ROWS = 60
/** Row count above which DiffPanel enables windowed virtualization. */
export const DIFF_VIRTUAL_THRESHOLD = 160

const TOKEN_CACHE_MAX = 512
const TOKEN_LINE_CACHE = new Map<string, readonly GitCodeToken[]>()

/**
 * How one rendered diff row relates to the two sides.
 *
 * The parser's four content kinds plus `mod`: a `del` and an `add` that
 * {@link pairMods} decided are one line rewritten. `mod` is not a git
 * classification — it is this module's reading of a del/add pair — which is why
 * it exists here and not in the parser.
 */
export type GitDiffRowKind = 'meta' | 'hunk' | 'add' | 'del' | 'mod' | 'context'

/**
 * One rendered diff row.
 *
 * The shape mirrors {@link GitDiffLine} field for field, so a caller can hand
 * either to the same renderer and a row's line number means the same thing in
 * both: a `mod` row carries both numbers, because it exists on both sides.
 */
export interface GitDiffRow {
  readonly kind: GitDiffRowKind
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly text: string
  readonly modSide?: 'del' | 'add'
  readonly partnerIndex?: number
}

/** One run of characters inside a modified line. */
export interface GitInlineSegment {
  readonly text: string
  /** True when this run is the part that actually changed. */
  readonly changed: boolean
}

/**
 * The intra-line diff of one modified pair.
 *
 * `old` and `next` are separate arrays rather than one array of pairs because
 * the two sides rarely have the same number of segments: an insertion has
 * nothing on the old side to correspond to, and forcing a pairing would mean
 * inventing empty segments the renderer then has to special-case.
 */
export interface GitInlineDiff {
  readonly old: readonly GitInlineSegment[]
  readonly next: readonly GitInlineSegment[]
}

/** A gap between two hunks: git emitted no rows for these lines. */
export interface GitHunkGap {
  /** First old-side line number the gap covers. */
  readonly oldStart: number
  /** First new-side line number the gap covers. */
  readonly newStart: number
  /** How many lines the gap covers (same count on both sides for an unchanged run). */
  readonly count: number
}

/**
 * Pair each run of del rows with the run of add rows that follows it into
 * `mod` rows, so a rewritten line is drawn as one alteration rather than as a
 * removal plus an unrelated insertion.
 *
 * ## How the pairing is bounded
 *
 * A run of consecutive `del` rows is paired against the run of consecutive `add`
 * rows immediately after it, and only the overlap — `min(deletions, additions)`
 * rows on each side, in order — becomes `mod`. Whatever is left over on the
 * longer side keeps its original `del` or `add` kind, because a run that
 * genuinely grew or shrank has lines that were only added or only removed and
 * calling those "modified" would claim a correspondence that does not exist.
 * Position is the whole claim being made: pairing the *n*-th deletion with the
 * *n*-th addition asserts they are the same line.
 *
 * ## Why a hunk boundary, a context row or a meta row ends the search
 *
 * The pairing stops at anything that is not a `del` or an `add`. That is not a
 * detail of the implementation but the correctness condition:
 *
 * - A `hunk` row begins a different, independently numbered region of the file,
 *   so a deletion at the end of one hunk and an addition at the start of the
 *   next are separated by an unknown number of unchanged lines and are almost
 *   never the same line. Pairing across the boundary would draw an intra-line
 *   diff between two lines that have nothing to do with each other.
 * - A `context` row between them means the deletion and the addition are not
 *   adjacent in the file: git would have emitted `-x`/`+y` back to back for a
 *   line it considered rewritten.
 * - A `meta` row (`\ No newline at end of file`) sits between the two runs in
 *   one very common case — changing the last line of a file that had no trailing
 *   newline. Treating it as transparent would be tempting and is wrong: the
 *   marker is emitted for *one* of the two runs, so the rows on either side of it
 *   do not line up pairwise, and pairing across it would shift every subsequent
 *   correspondence by one.
 *
 * ## Why the order is unchanged
 *
 * Paired rows stay exactly where they were: the del run first, the add run after
 * it. The renderer's job is to draw them; a function that also reordered them
 * would be making a layout decision here, where it cannot be tested as one.
 * @param rows - the parser's rows, in file order.
 * @returns fresh rows in the same order, with the overlapping del/add rows
 *   marked `mod`; empty for empty input.
 */
export function pairMods(rows: readonly GitDiffLine[]): readonly GitDiffRow[] {
  const out: GitDiffRow[] = rows.map((row) => ({
    kind: row.kind,
    oldLine: row.oldLine,
    newLine: row.newLine,
    text: row.text,
  }))

  let index = 0
  while (index < out.length) {
    if (out[index]?.kind !== 'del') {
      index += 1
      continue
    }
    const delStart = index
    while (index < out.length && out[index]?.kind === 'del') index += 1
    const addStart = index
    while (index < out.length && out[index]?.kind === 'add') index += 1
    const pairs = Math.min(addStart - delStart, index - addStart)
    for (let offset = 0; offset < pairs; offset += 1) {
      const removedIndex = delStart + offset
      const addedIndex = addStart + offset
      const removed = out[removedIndex]
      const added = out[addedIndex]
      // Both rows are known to exist: `pairs` is bounded by the two run lengths.
      // The guards keep the compiler's `noUncheckedIndexedAccess` honest without
      // an assertion, and a missing row simply ends the pairing loop early rather
      // than throwing on the render path.
      if (removed === undefined || added === undefined) break
      out[removedIndex] = { ...removed, kind: 'mod', modSide: 'del', partnerIndex: addedIndex }
      out[addedIndex] = { ...added, kind: 'mod', modSide: 'add', partnerIndex: removedIndex }
    }
  }

  return out
}

/**
 * Common-prefix/suffix character diff of one modified pair.
 *
 * The shared leading characters and the shared trailing characters stay
 * unchanged and only the middle is marked changed on both sides. That is enough
 * to make a one-character edit inside a two-hundred-character line obvious
 * without a full edit-distance computation, which would be both slower and — for
 * a single line — no more useful: a reader comparing two near-identical lines
 * looks at where they diverge, and prefix/suffix finds exactly that.
 *
 * ## Why the suffix may not overlap the prefix
 *
 * The suffix scan is bounded by `minLength - prefix` rather than by
 * `minLength`. Without that bound, a line that is a *prefix* of the other
 * (`abc` → `abcd`) would let the suffix scan consume the characters the prefix
 * scan already claimed, and the two would overlap — marking `abc` as unchanged
 * and the empty middle as the change, i.e. reporting that nothing changed in a
 * line that grew. With the bound, the change is the appended `d`, which is the
 * truth. The same guard is what makes an unchanged pair produce no `changed`
 * segment at all.
 *
 * Never throws and never indexes out of range: empty inputs, one empty side, and
 * two identical strings are all ordinary cases with a defined answer.
 * @param oldText - the old side's line text, without its diff marker.
 * @param newText - the new side's line text, without its diff marker.
 * @returns each side's runs; the middle run of each is `changed: true`. A side
 *   that contributes nothing produces a single segment holding an empty string,
 *   so a renderer can always map over the arrays.
 */
export function inlineDiff(oldText: string, newText: string): GitInlineDiff {
  const shortest = Math.min(oldText.length, newText.length)

  let prefix = 0
  while (prefix < shortest && oldText[prefix] === newText[prefix]) prefix += 1

  // See the function doc: the bound is `shortest - prefix`, not `shortest`.
  let suffix = 0
  while (
    suffix < shortest - prefix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) {
    suffix += 1
  }

  /**
   * Split one side into its unchanged head, changed middle and unchanged tail.
   * @param text - the side's full text.
   * @returns at least one segment, so the array is never empty.
   */
  const segmentsOf = (text: string): readonly GitInlineSegment[] => {
    const middleEnd = text.length - suffix
    const head = text.slice(0, prefix)
    const middle = text.slice(prefix, middleEnd)
    const tail = text.slice(middleEnd)
    const segments: GitInlineSegment[] = []
    if (head !== '') segments.push({ text: head, changed: false })
    if (middle !== '') segments.push({ text: middle, changed: true })
    if (tail !== '') segments.push({ text: tail, changed: false })
    // Two empty sides — or a pair in which one side is empty and contributes
    // nothing at all — would otherwise answer with an empty array, and an empty
    // array is indistinguishable from "not computed". One empty segment keeps
    // "there is no text here" a positive answer.
    if (segments.length === 0) segments.push({ text: '', changed: false })
    return segments
  }

  return { old: segmentsOf(oldText), next: segmentsOf(newText) }
}

/**
 * Merge adjacent segments that share `changed`, so spans are minimal.
 *
 * A renderer wraps each `changed` run in one element, so N adjacent segments
 * that agree produce N nested-or-sibling spans for one visual run — wasted DOM
 * and, worse, boundaries a text selection can catch on. Dropping empty segments
 * belongs to the same job: an empty span is invisible but still occupies a node,
 * and a caller that has concatenated results from several pairs would otherwise
 * accumulate them.
 * @param segments - segments in draw order.
 * @returns merged segments, in order; empty for empty input.
 */
export function coalesceInline(segments: readonly GitInlineSegment[]): readonly GitInlineSegment[] {
  const out: GitInlineSegment[] = []
  for (const segment of segments) {
    if (segment.text === '') continue
    const last = out[out.length - 1]
    if (last !== undefined && last.changed === segment.changed) {
      out[out.length - 1] = { text: last.text + segment.text, changed: segment.changed }
      continue
    }
    out.push({ text: segment.text, changed: segment.changed })
  }
  return out
}

/**
 * A gap shorter than this many lines is drawn as-is rather than folded.
 *
 * Three is the same threshold git uses to decide how much context to emit, and
 * the reason is the same: two or three unchanged lines cost less to read than
 * the control that would hide them, so folding them trades a row the reader
 * wanted for a click. The constant lives here, next to the gaps it describes,
 * while the *decision* to fold belongs to the renderer — this module reports
 * every gap and takes no view on which ones are worth collapsing.
 */
export const MIN_GAP = 3

/**
 * A line longer than this many characters folds to one row until expanded.
 *
 * The count is characters, not bytes or display columns: a minified bundle or a
 * long JSON line is one line that would otherwise force the whole panel into a
 * horizontal scroll, and the fold is about how much text one row puts on screen.
 */
export const LONG_LINE_THRESHOLD = 120

/**
 * Count the lines one hunk consumes on each side.
 *
 * ## Why `mod` is counted from its line numbers, not from its kind
 *
 * A `mod` is not one row: {@link pairMods} turns a rewritten line into **two**
 * rows, one carrying the old-side number and one carrying the new-side number,
 * so that each keeps the gutter it came from. Counting every `mod` row as one
 * line on *both* sides would therefore count a one-line rewrite as two old lines
 * and two new lines, and the gap after that hunk would start one line too late
 * on each side — every number in the gap out by one.
 *
 * The line numbers already say which side a row occupies, and they say it for
 * `del`, `add` and `context` too: the parser sets `oldLine` only where the row
 * exists on the old side. Counting by presence of the number is therefore one
 * rule that is right for all four kinds, and it cannot drift from the pairing
 * because it reads the same fields the renderer draws. `context` rows carry both
 * numbers and are counted once for each side, which is what the fall-through
 * gives them.
 * @param rows - the rows of one hunk, its own header row excluded.
 * @returns how many old-side and new-side lines the hunk covers.
 */
function consumedBy(rows: readonly (GitDiffLine | GitDiffRow)[]): { readonly old: number; readonly next: number } {
  let old = 0
  let next = 0
  for (const row of rows) {
    // `meta` and `hunk` rows carry neither number and so contribute nothing: a
    // `\ No newline at end of file` marker annotates the row before it and
    // occupies no line of its own.
    if (row.oldLine !== null) old += 1
    if (row.newLine !== null) next += 1
  }
  return { old, next }
}

/**
 * Derive the unemitted gaps between hunks from a parsed diff.
 *
 * A gap starts where the previous hunk's last line ended on each side and stops
 * just before the next hunk's first line. Because git omits an unchanged stretch
 * only when it is longer than the context it already emitted, both sides cover
 * the same lines and the two counts should agree.
 *
 * ## When the two sides disagree
 *
 * They can, on a body whose hunk counts are not self-consistent — a truncated
 * body, or a hand-written fixture. The old side is the one whose numbering the
 * reader is following, so `oldStart` is taken as the anchor and the count is the
 * **smaller** of the two differences. Taking the smaller is the conservative
 * choice: it can under-report a gap by a line or two, which draws a slightly
 * short fold the user can still expand, whereas taking the larger would claim
 * lines that belong to the next hunk and overlap the numbering of rows already
 * drawn.
 *
 * ## Why this returns every gap
 *
 * Folding is a presentation decision with its own threshold
 * ({@link MIN_GAP}), and a caller may want the ranges for other purposes —
 * prefetching, or a count in a summary. Making this function filter would put
 * that policy in two places at once.
 * @param lines - the parser's rows (or paired rows) for one file.
 * @returns one gap per adjacent hunk pair that actually omits lines, in order;
 *   `[]` for no hunks or a single hunk.
 */
export function hunkGaps(lines: readonly (GitDiffLine | GitDiffRow)[]): readonly GitHunkGap[] {
  const gaps: GitHunkGap[] = []

  // The hunks are collected per *file section* before any gap is derived, because
  // a gap only ever exists between two hunks of the same file. Two hunks of
  // different files are numbered against different files, so differencing their
  // line numbers would report a gap that spans both — the bug this grouping
  // exists to prevent rather than to patch over.
  //
  // `hunkSpans` and `consumedBy` only inspect `kind === 'meta' | 'hunk'` and
  // `oldLine`/`newLine`, which `pairMods` never alters, so running directly on
  // `lines` avoids a redundant clone + pairing pass.
  let section: HunkSpan[] = []
  for (const span of hunkSpans(lines)) {
    if (span.startsSection && section.length > 0) {
      gaps.push(...gapsWithin(section))
      section = []
    }
    section.push(span)
  }
  gaps.push(...gapsWithin(section))
  return gaps
}

/**
 * One hunk located in the row list: its header and the rows it covers.
 *
 * `body` excludes the header row and stops before the next hunk header, so a
 * `meta` row such as `\ No newline at end of file` that sits inside the hunk is
 * part of its body and is counted as occupying no line.
 */
interface HunkSpan {
  readonly header: GitDiffLine | GitDiffRow
  readonly body: readonly (GitDiffLine | GitDiffRow)[]
  /** True when a new file section begins at or before this hunk. */
  readonly startsSection: boolean
}

/**
 * Locate every hunk in a row list, in order.
 *
 * A hunk begins a new file section when a file-section header (`diff --git …`)
 * appears between it and the previous hunk. That is read from the rows rather
 * than from a separate parse because the header rows are already in the list:
 * the parser classifies them `meta`, and `diff --git ` is the one meta line that
 * starts a file.
 * @param rows - the parsed or paired rows.
 * @returns one span per hunk, each flagged with whether it starts a file section.
 */
function hunkSpans(rows: readonly (GitDiffLine | GitDiffRow)[]): readonly HunkSpan[] {
  const spans: HunkSpan[] = []
  let sectionSeen = false
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row === undefined) continue
    if (row.kind === 'meta' && isFileSection(row.text)) {
      sectionSeen = true
      continue
    }
    if (row.kind !== 'hunk') continue
    let bodyEnd = index + 1
    while (bodyEnd < rows.length && rows[bodyEnd]?.kind !== 'hunk') {
      const candidate = rows[bodyEnd]
      // A file section that begins before the next hunk closes this hunk's file.
      if (candidate !== undefined && candidate.kind === 'meta' && isFileSection(candidate.text)) break
      bodyEnd += 1
    }
    spans.push({ header: row, body: rows.slice(index + 1, bodyEnd), startsSection: sectionSeen })
    sectionSeen = false
    index = bodyEnd - 1
  }
  return spans
}

/**
 * Whether a meta row is the one that begins a file section.
 * @param text - the row's text.
 * @returns whether it is a `diff --git` line.
 */
function isFileSection(text: string): boolean {
  return text.startsWith('diff --git ')
}

/**
 * Derive the gaps between the adjacent hunks of one file.
 * @param spans - that file's hunks, in order.
 * @returns one gap per adjacent pair that actually omits lines.
 */
function gapsWithin(spans: readonly HunkSpan[]): readonly GitHunkGap[] {
  const gaps: GitHunkGap[] = []
  for (let index = 1; index < spans.length; index += 1) {
    const previous = spans[index - 1]
    const next = spans[index]
    if (previous === undefined || next === undefined) continue
    const consumed = consumedBy(previous.body)
    // The gap begins at the line after the last line the previous hunk covered.
    // A hunk whose header starts at 0 — a pure addition, `@@ -0,0 +1,N @@` — has
    // no old-side line to follow, and `0 + consumed.old` is 0 there, which is the
    // correct "no old-side gap" answer rather than a negative one.
    const oldStart = (previous.header.oldLine ?? 0) + consumed.old
    const newStart = (previous.header.newLine ?? 0) + consumed.next
    const oldNext = next.header.oldLine
    const newNext = next.header.newLine
    // A hunk whose header carries no start number has no position to derive a gap
    // from, so nothing is invented for it.
    if (oldNext === null || newNext === null) continue
    const oldCount = oldNext - oldStart
    const newCount = newNext - newStart
    // See the function doc: the smaller of the two, so a malformed body can never
    // make the gap overlap the hunk that follows.
    const count = Math.min(oldCount, newCount)
    if (count > 0) gaps.push({ oldStart, newStart, count })
  }
  return gaps
}

/**
 * The languages whose keywords this module knows, by the id
 * {@link langOfPath} answers with.
 *
 * Only the keyword lists are per-language; the comment, string and number rules
 * are shared and selected by a small family flag, because the differences that
 * matter for a diff gutter are "does `#` start a comment" and "is `//` a
 * comment", not the full lexical grammar of each language.
 */
const KEYWORDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'ts',
    new Set([
      'abstract', 'any', 'as', 'async', 'await', 'boolean', 'break', 'case', 'catch', 'class', 'const',
      'continue', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
      'finally', 'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface',
      'keyof', 'let', 'new', 'null', 'number', 'of', 'private', 'protected', 'public', 'readonly', 'return',
      'satisfies', 'static', 'string', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof',
      'undefined', 'unknown', 'var', 'void', 'while', 'yield',
    ]),
  ],
  [
    'js',
    new Set([
      'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
      'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'get',
      'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'set', 'static', 'super',
      'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
    ]),
  ],
  [
    'py',
    new Set([
      'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
      'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None',
      'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield',
    ]),
  ],
  [
    'go',
    new Set([
      'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for',
      'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'nil', 'package', 'range', 'return',
      'select', 'struct', 'switch', 'type', 'var',
    ]),
  ],
  [
    'rust',
    new Set([
      'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
      'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub',
      'ref', 'return', 'self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use',
      'where', 'while',
    ]),
  ],
  [
    'java',
    new Set([
      'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
      'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
      'for', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new',
      'null', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
      'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'true', 'false', 'try',
      'void', 'volatile', 'while',
    ]),
  ],
  [
    'c',
    new Set([
      'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
      'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'restrict', 'return',
      'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void',
      'volatile', 'while',
    ]),
  ],
  [
    'sql',
    new Set([
      'ALTER', 'AND', 'AS', 'ASC', 'BEGIN', 'BY', 'CASE', 'CAST', 'COMMIT', 'CREATE', 'DELETE', 'DESC',
      'DISTINCT', 'DROP', 'ELSE', 'END', 'EXISTS', 'FROM', 'GROUP', 'HAVING', 'IN', 'INDEX', 'INNER',
      'INSERT', 'INTO', 'IS', 'JOIN', 'LEFT', 'LIKE', 'LIMIT', 'NOT', 'NULL', 'OFFSET', 'ON', 'OR',
      'ORDER', 'OUTER', 'PRIMARY', 'RIGHT', 'ROLLBACK', 'SELECT', 'SET', 'TABLE', 'THEN', 'UNION',
      'UPDATE', 'VALUES', 'WHEN', 'WHERE',
    ]),
  ],
  [
    'sh',
    new Set([
      'case', 'do', 'done', 'elif', 'else', 'esac', 'exit', 'export', 'fi', 'for', 'function', 'if',
      'in', 'local', 'readonly', 'return', 'set', 'then', 'unset', 'until', 'while',
    ]),
  ],
  [
    'css',
    new Set(['important', 'inherit', 'initial', 'unset']),
  ],
  [
    'json',
    new Set(['false', 'null', 'true']),
  ],
  [
    'yaml',
    new Set(['false', 'no', 'null', 'true', 'yes']),
  ],
  [
    'html',
    new Set([
      'doctype', 'html', 'head', 'body', 'meta', 'link', 'title', 'script', 'style', 'svg', 'path',
      'g', 'circle', 'rect', 'line', 'div', 'span', 'section', 'article', 'header', 'footer', 'main',
      'nav', 'button', 'input', 'form', 'label', 'select', 'option', 'textarea', 'table', 'thead',
      'tbody', 'tr', 'th', 'td', 'ul', 'ol', 'li', 'a', 'p', 'pre', 'code', 'img', 'canvas', 'iframe',
      'template', 'dialog', 'details', 'summary',
    ]),
  ],
  [
    'md',
    new Set<string>(),
  ],
])

/** Precomputed lowercase keyword sets for case-insensitive languages (SQL, YAML, HTML). */
const KEYWORDS_LOWER: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [...KEYWORDS.entries()].map(([lang, words]) => [
    lang,
    new Set([...words].map((word) => word.toLowerCase())),
  ]),
)

/** The token classes lightweight coloring distinguishes. */
export type GitTokenType = 'plain' | 'comment' | 'string' | 'number' | 'keyword'

/** A token of a syntax-colored line. */
export interface GitCodeToken {
  readonly text: string
  readonly type: GitTokenType
}

/**
 * How a language's comments and strings are written.
 *
 * A family rather than a per-language flag set, because the combinations that
 * occur are few: `//`-style, `#`-style, `--`-style (SQL and Lua), and the
 * markup case where there is no line comment at all.
 */
type LangFamily = 'c' | 'hash' | 'sql' | 'markup'

/** Extension (lower-case, without the dot) to language id. */
const EXTENSION_LANGUAGE: ReadonlyMap<string, string> = new Map([
  ['ts', 'ts'],
  ['mts', 'ts'],
  ['cts', 'ts'],
  ['tsx', 'ts'],
  ['js', 'js'],
  ['mjs', 'js'],
  ['cjs', 'js'],
  ['jsx', 'js'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['css', 'css'],
  ['scss', 'css'],
  ['less', 'css'],
  ['html', 'html'],
  ['htm', 'html'],
  ['xml', 'html'],
  ['svg', 'html'],
  ['md', 'md'],
  ['markdown', 'md'],
  ['py', 'py'],
  ['pyi', 'py'],
  ['go', 'go'],
  ['rs', 'rust'],
  ['java', 'java'],
  ['kt', 'java'],
  ['kts', 'java'],
  ['scala', 'java'],
  ['c', 'c'],
  ['h', 'c'],
  ['cc', 'c'],
  ['cpp', 'c'],
  ['cxx', 'c'],
  ['hpp', 'c'],
  ['hxx', 'c'],
  ['cs', 'java'],
  ['sql', 'sql'],
  ['sh', 'sh'],
  ['bash', 'sh'],
  ['zsh', 'sh'],
  ['ksh', 'sh'],
  ['ps1', 'sh'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
])

/** Language id to comment/string family, for the ids that are not `c`-like. */
const LANGUAGE_FAMILY: ReadonlyMap<string, LangFamily> = new Map([
  ['py', 'hash'],
  ['sh', 'hash'],
  ['yaml', 'hash'],
  ['sql', 'sql'],
  ['css', 'c'],
  ['md', 'markup'],
  ['html', 'markup'],
])

/**
 * The language ids {@link tokenizeLine} can actually colour.
 *
 * Derived from {@link KEYWORDS} so the two cannot disagree: an id is colourable
 * exactly when this module has a keyword set for it. The keyword-less languages
 * (`md`, `html`, `css`) are in the table with the small sets their syntax has,
 * which is what puts them here; an id that is absent is drawn plain.
 */
const KNOWN_LANGUAGES: ReadonlySet<string> = new Set(KEYWORDS.keys())

/**
 * Syntax language id from a path's extension, or `undefined` when unknown.
 *
 * Only the last extension is consulted, and the comparison is case-insensitive
 * because a Windows checkout happily produces `README.MD`. A dotfile whose whole
 * name is an extension-shaped string (`.gitignore`) has no extension to read:
 * its last dot is its first character, so it answers `undefined` rather than
 * being mistaken for a file of type `gitignore`. An unknown or absent extension
 * is a normal answer, not an error — the renderer draws such a line plain.
 * @param path - a repository-relative path, or a bare file name.
 * @returns the language id, or `undefined` when the extension is unknown.
 */
export function langOfPath(path: string): string | undefined {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  // `dot <= 0` covers both "no dot at all" and a leading dot, where the name has
  // no extension but begins with the character an extension would start with.
  if (dot <= 0) return undefined
  return EXTENSION_LANGUAGE.get(name.slice(dot + 1).toLowerCase())
}

const COMMENT_HASH = { line: ['#'] as readonly string[], block: false } as const
const COMMENT_SQL = { line: ['--'] as readonly string[], block: true } as const
const COMMENT_MARKUP = { line: [] as readonly string[], block: false } as const
const COMMENT_C = { line: ['//'] as readonly string[], block: true } as const

/**
 * The comment markers and string quotes one family uses.
 * @param family - the language's family.
 * @returns the line-comment markers, and whether C-style block comments apply.
 */
function commentsOf(family: LangFamily): { readonly line: readonly string[]; readonly block: boolean } {
  switch (family) {
    case 'hash':
      return COMMENT_HASH
    case 'sql':
      return COMMENT_SQL
    case 'markup':
      return COMMENT_MARKUP
    default:
      return COMMENT_C
  }
}

/**
 * Tokenize one line for lightweight coloring.
 *
 * ## What is recognised
 *
 * The scan walks the line once and, at each position, takes the first rule that
 * matches: a line comment (to the end of the line), a block-comment opener (to
 * the end of the line, or to its closer when the closer is on the same line —
 * see the module doc for why no state survives the line), a quoted string
 * including a template literal (with `\` escapes honoured so an escaped quote
 * does not end it), a number, an identifier that is a keyword for the language,
 * or one plain character.
 *
 * ## Why the keyword test is case-sensitive for most languages but not SQL
 *
 * SQL keywords are conventionally upper-case and its identifiers are not, but a
 * file may write them in either case, so SQL matches case-insensitively. The
 * C-like languages are case-sensitive: `Class` is not `class`, and treating it
 * as one would colour a name that is not a keyword.
 *
 * ## Never throws
 *
 * The function is on the render path. Any input at all — an unknown language, an
 * unterminated string, a lone backslash at the end of the line, astral
 * characters — produces tokens whose text concatenates back to the input. The
 * worst case is one `plain` token holding the whole line.
 * @param line - one line's text, without its diff marker.
 * @param lang - the language id from {@link langOfPath}, or `undefined` to draw
 *   the line plain.
 * @returns the line's tokens, in order, concatenating back to `line`.
 */
export function tokenizeLine(line: string, lang: string | undefined): readonly GitCodeToken[] {
  try {
    // An unknown language has no rules to apply, so the whole line is one plain
    // token. This is the answer a caller gets for a `.bin` file or no extension.
    if (typeof line !== 'string') return [{ text: String(line), type: 'plain' }]
    if (line === '') return [{ text: '', type: 'plain' }]

    // A language this module does not know — `undefined` from {@link langOfPath},
    // or any other id a caller invented — has no rules to apply, so the whole
    // line is one plain token. Falling back to a C-like rule set instead would
    // colour the line by rules its language may not follow, and a wrong colour
    // reads as a claim about the code.
    if (lang === undefined || !KNOWN_LANGUAGES.has(lang)) return [{ text: line, type: 'plain' }]

    const cacheable = line.length <= 256
    const cacheKey = cacheable ? `${lang}\0${line}` : ''
    if (cacheable) {
      const hit = TOKEN_LINE_CACHE.get(cacheKey)
      if (hit !== undefined) return hit
    }

    const family = LANGUAGE_FAMILY.get(lang) ?? 'c'
    const comments = commentsOf(family)
    const caseInsensitive = lang === 'sql' || lang === 'yaml' || lang === 'html'
    const keywords = caseInsensitive ? KEYWORDS_LOWER.get(lang) : KEYWORDS.get(lang)
    const tokens: GitCodeToken[] = []
    let plainStart = -1

    /** Flush any accumulated plain slice before pushing a non-plain token or finishing. */
    const flushPlain = (end: number): void => {
      if (plainStart < 0) return
      const text = line.slice(plainStart, end)
      plainStart = -1
      if (text === '') return
      const last = tokens[tokens.length - 1]
      if (last !== undefined && last.type === 'plain') {
        tokens[tokens.length - 1] = { text: last.text + text, type: 'plain' }
      } else {
        tokens.push({ text, type: 'plain' })
      }
    }

    /** Append one token, merging with the previous when the type is the same. */
    const push = (text: string, type: GitTokenType, at: number): void => {
      if (text === '') return
      flushPlain(at)
      const last = tokens[tokens.length - 1]
      if (last !== undefined && last.type === type) {
        tokens[tokens.length - 1] = { text: last.text + text, type }
        return
      }
      tokens.push({ text, type })
    }

    let index = 0
    while (index < line.length) {
      // Comments first: inside a comment nothing else applies, which is the
      // whole reason comment colouring is worth having.
      let matchedLineComment = false
      for (const candidate of comments.line) {
        if (line.startsWith(candidate, index)) {
          push(line.slice(index), 'comment', index)
          matchedLineComment = true
          break
        }
      }
      if (matchedLineComment) break

      if (comments.block && line.startsWith('/*', index)) {
        const close = line.indexOf('*/', index + 2)
        // An unclosed opener runs to the end of the line. No state crosses into
        // the next line (module doc), so a subsequent line inside the same
        // comment is tokenized on its own and usually comes back plain.
        const end = close === -1 ? line.length : close + 2
        push(line.slice(index, end), 'comment', index)
        index = end
        continue
      }

      if (family === 'markup' && line.startsWith('<!--', index)) {
        const close = line.indexOf('-->', index + 4)
        const end = close === -1 ? line.length : close + 3
        push(line.slice(index, end), 'comment', index)
        index = end
        continue
      }

      const character = line[index] ?? ''
      if (character === '"' || character === "'" || character === '`') {
        let cursor = index + 1
        while (cursor < line.length) {
          const inner = line[cursor]
          if (inner === '\\') {
            cursor += 2
            continue
          }
          if (inner === character) {
            cursor += 1
            break
          }
          cursor += 1
        }
        const end = Math.min(cursor, line.length)
        push(line.slice(index, end), 'string', index)
        index = end
        continue
      }

      if (isDigit(character) || (character === '.' && isDigit(line[index + 1] ?? ''))) {
        let cursor = index
        while (cursor < line.length && isNumberCharacter(line[cursor] ?? '')) cursor += 1
        push(line.slice(index, cursor), 'number', index)
        index = cursor
        continue
      }

      if (isIdentifierStart(character)) {
        let cursor = index
        while (cursor < line.length && isIdentifierPart(line[cursor] ?? '')) cursor += 1
        const word = line.slice(index, cursor)
        const matches =
          keywords !== undefined &&
          keywords.size > 0 &&
          keywords.has(caseInsensitive ? word.toLowerCase() : word)
        if (matches) {
          push(word, 'keyword', index)
        } else if (plainStart < 0) {
          plainStart = index
        }
        index = cursor
        continue
      }

      if (plainStart < 0) plainStart = index
      index += 1
    }

    flushPlain(line.length)

    // Every character was consumed by exactly one token, so the tokens rebuild
    // the line. An empty result is impossible for a non-empty line; the guard
    // covers a line the loop somehow skipped, which would otherwise reach a
    // renderer as "nothing to draw".
    const result: readonly GitCodeToken[] = tokens.length === 0 ? [{ text: line, type: 'plain' }] : tokens
    if (cacheable) {
      if (TOKEN_LINE_CACHE.size >= TOKEN_CACHE_MAX) {
        const oldest = TOKEN_LINE_CACHE.keys().next().value
        if (oldest !== undefined) TOKEN_LINE_CACHE.delete(oldest)
      }
      TOKEN_LINE_CACHE.set(cacheKey, result)
    }
    return result
  } catch {
    // See the function doc: the render path may not throw. Anything unexpected
    // degrades to one plain token, which is exactly what an unknown language
    // produces, so the caller needs no special case for it.
    return [{ text: line, type: 'plain' }]
  }
}

/**
 * Whether a character may begin a number literal.
 * @param character - one character.
 * @returns whether it is a decimal digit.
 */
function isDigit(character: string): boolean {
  return character >= '0' && character <= '9'
}

/**
 * Whether a character may continue a number literal.
 *
 * Letters are included so `0xFF`, `1e10`, `1_000` and `10px` each scan as one
 * run rather than breaking into number-plus-identifier pieces. The cost is that
 * a hypothetical `12abc` colours wholly as a number, which no real language
 * writes.
 * @param character - one character.
 * @returns whether it continues a number.
 */
function isNumberCharacter(character: string): boolean {
  return (
    isDigit(character) ||
    character === '.' ||
    character === '_' ||
    (character >= 'a' && character <= 'z') ||
    (character >= 'A' && character <= 'Z')
  )
}

/**
 * Whether a character may begin an identifier.
 *
 * `$` and `_` are included because they begin identifiers in every language
 * this module knows; a non-ASCII letter is included so an identifier written in
 * another script is not chopped into single plain characters.
 * @param character - one character.
 * @returns whether it may start an identifier.
 */
function isIdentifierStart(character: string): boolean {
  return (
    (character >= 'a' && character <= 'z') ||
    (character >= 'A' && character <= 'Z') ||
    character === '_' ||
    character === '$' ||
    character > '\u007f'
  )
}

/**
 * Whether a character may continue an identifier.
 * @param character - one character.
 * @returns whether it may appear after the first character.
 */
function isIdentifierPart(character: string): boolean {
  return isIdentifierStart(character) || isDigit(character)
}
