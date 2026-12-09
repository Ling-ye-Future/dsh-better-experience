import { type ReactNode } from 'react'
import type { GitCommitFileEntry, GitShowFileValue } from '../shared/index.js'
import { LONG_LINE_THRESHOLD, MIN_GAP, inlineDiff, tokenizeLine, type GitDiffRow, type GitHunkGap, type GitInlineDiff, type GitInlineSegment } from './diff-view.js'
import { showFileKey, type GitScmDiffState, type GitShowFileState } from './store.js'
import { type GitScmTranslate, dom } from './component-common.js'

// ── Diff panel & file selector ───────────────────────────────────────────────

export interface DiffPanelProps {
  readonly t: GitScmTranslate
  readonly diff: GitScmDiffState
  readonly onBack: () => void
  readonly onSelectFile: ((path: string) => void) | undefined
  readonly onExpandGap?: ((rev: string, parent: string | null, path: string) => void) | undefined
  readonly showFiles?: Readonly<Record<string, GitShowFileState>> | undefined
  readonly expandedGaps?: readonly string[] | undefined
  /** Optional sibling file list for working-tree/staged diffs. */
  readonly siblingFiles?: readonly GitCommitFileEntry[] | undefined
  /** Controlled soft word-wrap flag. */
  readonly wordWrap?: boolean | undefined
  readonly onToggleWordWrap?: (() => void) | undefined
  readonly busy?: boolean | undefined
  /** Inline working-tree / staged review actions. */
  readonly onStage?: (() => void) | undefined
  readonly onUnstage?: (() => void) | undefined
  readonly onDiscard?: (() => void) | undefined
}

export function gapKey(rev: string, path: string, gap: GitHunkGap): string {
  return [rev, path, String(gap.oldStart), String(gap.newStart), String(gap.count)].join('\u0000')
}

const SHOW_FILE_LINES_CACHE =
  typeof WeakMap === 'function' ? new WeakMap<GitShowFileValue, readonly string[]>() : null

function linesOfShowFile(file: GitShowFileValue): readonly string[] {
  const cached = SHOW_FILE_LINES_CACHE?.get(file)
  if (cached !== undefined) return cached
  const lines = file.text.split('\n')
  SHOW_FILE_LINES_CACHE?.set(file, lines)
  return lines
}

function gapSlices(
  gap: GitHunkGap,
  before: GitShowFileValue,
  after: GitShowFileValue,
): { readonly old: readonly string[]; readonly next: readonly string[] } | null {
  if (before.truncated || after.truncated) return null
  const old = linesOfShowFile(before).slice(gap.oldStart - 1, gap.oldStart - 1 + gap.count)
  const next = linesOfShowFile(after).slice(gap.newStart - 1, gap.newStart - 1 + gap.count)
  if (old.length < gap.count || next.length < gap.count) return null
  return { old, next }
}

export function gapRows(gap: GitHunkGap, key: string, context: DiffGapContext): readonly ReactNode[] {
  const rev = context.rev
  if (rev === null) return []
  if (gap.count < MIN_GAP) return []

  const before = context.files[showFileKey(context.revBefore ?? rev, context.path)]
  const after = context.files[showFileKey(rev, context.path)]
  const state = gapChipState(before, after, gap.count, context.t)
  const expanded = context.expanded.has(key)
  const slices = gapSliceOf(state, before, after, gap)
  const clickable = gapClickable(state)

  const rows: ReactNode[] = []
  if (expanded && slices !== null) {
    for (let offset = 0; offset < gap.count; offset += 1) {
      rows.push(
        gapLineRow(
          slices.old[offset] ?? slices.next[offset] ?? '',
          gap.oldStart + offset,
          gap.newStart + offset,
          `${key}\u0000${String(offset)}`,
        ),
      )
    }
  }
  rows.push(
    dom(
      'button',
      {
        key: `${key}\u0000chip`,
        type: 'button',
        className: 'git-scm-diff-gap',
        disabled: !clickable,
        title: state.label,
        onClick: clickable
          ? () => {
              context.onToggle(key)
            }
          : undefined,
      },
      dom('span', { className: 'git-scm-diff-gap-label' }, state.label),
    ),
  )
  return rows
}

type GapChipState =
  | { readonly kind: 'expandable'; readonly label: string }
  | { readonly kind: 'busy'; readonly label: string }
  | { readonly kind: 'inert'; readonly label: string }
  | { readonly kind: 'expanded'; readonly label: string }

function gapClickable(state: GapChipState): boolean {
  return state.kind === 'expandable' || state.kind === 'expanded'
}

function gapSliceOf(
  state: GapChipState,
  before: GitShowFileState | undefined,
  after: GitShowFileState | undefined,
  gap: GitHunkGap,
): { readonly old: readonly string[]; readonly next: readonly string[] } | null {
  if (state.kind === 'inert') return null
  const one = before?.value
  const other = after?.value
  if (before?.phase !== 'ready' || after?.phase !== 'ready') return null
  if (one === null || one === undefined || other === null || other === undefined) return null
  if (one.missing || other.missing || one.binary || other.binary) return null
  return gapSlices(gap, one, other)
}

function gapChipState(
  before: GitShowFileState | undefined,
  after: GitShowFileState | undefined,
  count: number,
  t: GitScmTranslate,
): GapChipState {
  const label = t('diff.gap', { count })
  if (isUnasked(before) && isUnasked(after)) return { kind: 'expandable', label }
  if (before?.phase === 'loading' || after?.phase === 'loading') return { kind: 'busy', label: t('diff.gapLoading') }
  if (before?.phase === 'failed' || after?.phase === 'failed') return { kind: 'inert', label: t('diff.gapFailed') }
  const one = before?.value
  const other = after?.value
  if (one === null || other === null || one === undefined || other === undefined) {
    return { kind: 'inert', label: t('diff.gapFailed') }
  }
  if (one.missing || other.missing) return { kind: 'inert', label: t('diff.gapMissing') }
  if (one.binary || other.binary) return { kind: 'inert', label: t('diff.gapFailed') }
  return { kind: 'expanded', label }
}

function isUnasked(state: GitShowFileState | undefined): boolean {
  return state === undefined || state.phase === 'idle'
}

function gapLineRow(text: string, oldLine: number, newLine: number, key: string): ReactNode {
  return dom(
    'div',
    { className: 'git-scm-diff-line git-scm-diff-line--gap', key },
    dom(
      'span',
      { className: 'git-scm-diff-gutter' },
      dom('span', { className: 'git-scm-diff-line-number--del' }, String(oldLine)),
      dom('span', { className: 'git-scm-diff-line-number--add' }, String(newLine)),
    ),
    dom('span', { className: 'git-scm-diff-marker' }, ' '),
    dom('span', { className: 'git-scm-diff-content' }, text),
  )
}

function diffMarker(kind: GitDiffRow['kind']): string {
  if (kind === 'add') return '+'
  if (kind === 'del') return '-'
  if (kind === 'context') return ' '
  if (kind === 'mod') return '!'
  return ''
}

interface RenderedDiffRow {
  readonly key: string
  readonly kind: GitDiffRow['kind']
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly marker: string
  readonly body: ReactNode
}

function tokenClass(type: string): string | undefined {
  if (type === 'comment') return 'git-scm-tok-comment'
  if (type === 'string') return 'git-scm-tok-string'
  if (type === 'number') return 'git-scm-tok-number'
  if (type === 'keyword') return 'git-scm-tok-keyword'
  return undefined
}

function syntaxNodes(text: string, lang: string | undefined): ReactNode {
  const tokens = tokenizeLine(text, lang)
  if (tokens.length === 1 && tokens[0]?.type === 'plain') return text
  return tokens.map((token, index) => {
    const className = tokenClass(token.type)
    return className === undefined
      ? token.text
      : dom('span', { key: index, className }, token.text)
  })
}

interface DiffRowContext {
  readonly lang: string | undefined
  readonly wordWrap: boolean
  readonly unfolded: ReadonlySet<number>
  readonly onToggleFold: (index: number) => void
  readonly t: GitScmTranslate
}

function pairedSegments(
  segments: readonly GitInlineSegment[],
  index: number,
  context: DiffRowContext,
): { readonly nodes: readonly ReactNode[]; readonly folded: boolean; readonly text: string } {
  const text = segments.map((segment) => segment.text).join('')
  const long = !context.wordWrap && text.length > LONG_LINE_THRESHOLD
  const folded = long && !context.unfolded.has(index)
  const visible = folded ? LONG_LINE_THRESHOLD : text.length
  let remaining = visible
  const nodes: ReactNode[] = []
  for (const [position, segment] of segments.entries()) {
    if (remaining <= 0) break
    const run = segment.text.slice(0, remaining)
    remaining -= run.length
    nodes.push(
      segment.changed
        ? dom('span', { key: position, className: 'git-scm-diff-inline-change' }, syntaxNodes(run, context.lang))
        : dom('span', { key: position }, syntaxNodes(run, context.lang)),
    )
  }
  return { nodes, folded, text }
}

function pairedContent(
  segments: readonly GitInlineSegment[],
  index: number,
  className: string,
  context: DiffRowContext,
): ReactNode {
  const half = pairedSegments(segments, index, context)
  const nodes: ReactNode[] = [...half.nodes]
  if (half.folded) nodes.push(dom('span', { key: 'fold', className: 'git-scm-diff-fold' }, '…'))
  return dom(
    'span',
    {
      className,
      title: half.folded ? half.text : context.t('diff.mod'),
      'aria-label': context.t('diff.mod'),
      onClick: half.folded
        ? () => {
            context.onToggleFold(index)
          }
        : undefined,
    },
    nodes,
  )
}

function diffContent(text: string, index: number, context: DiffRowContext): ReactNode {
  const long = !context.wordWrap && text.length > LONG_LINE_THRESHOLD
  const folded = long && !context.unfolded.has(index)
  const visible = folded ? text.slice(0, LONG_LINE_THRESHOLD) : text
  const nodes: ReactNode[] = [syntaxNodes(visible, context.lang)]
  if (folded) nodes.push(dom('span', { key: 'fold', className: 'git-scm-diff-fold' }, '…'))
  return dom(
    'span',
    {
      className: 'git-scm-diff-content',
      title: long ? text : undefined,
      'aria-label': long ? context.t('diff.foldLine') : undefined,
      onClick: folded
        ? () => {
            context.onToggleFold(index)
          }
        : undefined,
    },
    nodes,
  )
}

function partnerOf(rows: readonly GitDiffRow[], index: number): number {
  const row = rows[index]
  if (row?.kind !== 'mod') return -1
  if (row.partnerIndex !== undefined) {
    return row.partnerIndex >= 0 && row.partnerIndex < rows.length && rows[row.partnerIndex]?.kind === 'mod'
      ? row.partnerIndex
      : -1
  }
  for (let cursor = index + 1; cursor < rows.length; cursor += 1) {
    const kind = rows[cursor]?.kind
    if (kind === 'mod') return cursor
    if (kind !== 'del' && kind !== 'add') break
  }
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const kind = rows[cursor]?.kind
    if (kind === 'mod') return cursor
    if (kind !== 'del' && kind !== 'add') break
  }
  return -1
}

/**
 * Compute intra-line diffs once per modified pair, keyed by the pair's lower
 * row index so the deleted and added halves share a single `inlineDiff` call.
 */
export function computeInlineDiffs(
  rows: readonly GitDiffRow[],
  diffFn: (oldText: string, newText: string) => GitInlineDiff = inlineDiff,
): ReadonlyMap<number, GitInlineDiff> {
  const out = new Map<number, GitInlineDiff>()
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row === undefined || row.kind !== 'mod') continue
    const partner = partnerOf(rows, index)
    if (partner < 0) continue
    const pairKey = index < partner ? index : partner
    if (out.has(pairKey)) continue
    const isDelSide = row.modSide !== undefined ? row.modSide === 'del' : index < partner
    const removed = isDelSide ? row : rows[partner]
    const added = isDelSide ? rows[partner] : row
    if (removed === undefined || added === undefined) continue
    out.set(pairKey, diffFn(removed.text, added.text))
  }
  return out
}

export interface PreparedDiffRow {
  readonly key: string
  readonly index: number
  readonly kind: GitDiffRow['kind']
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly marker: string
  readonly text: string
  readonly long: boolean
  readonly segments: readonly GitInlineSegment[] | null
  readonly contentClass: string
  /** Lazily populated body for short lines (`!long`), tokenized only when resolved. */
  staticBody: ReactNode | null
  /** Lazy cache for long lines keyed by mode (`folded` | `unfolded` | `wrapped`). */
  readonly variants: {
    folded?: ReactNode
    unfolded?: ReactNode
    wrapped?: ReactNode
  } | null
}

export function prepareDiffRows(
  rows: readonly GitDiffRow[],
  inlineDiffs: ReadonlyMap<number, GitInlineDiff>,
  _lang: string | undefined,
  _t: GitScmTranslate,
): readonly PreparedDiffRow[] {
  const out: PreparedDiffRow[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row === undefined) continue
    const partner = partnerOf(rows, index)
    if (row.kind !== 'mod' || partner < 0) {
      const long = row.text.length > LONG_LINE_THRESHOLD
      out.push({
        key: String(index),
        index,
        kind: row.kind,
        oldLine: row.oldLine,
        newLine: row.newLine,
        marker: diffMarker(row.kind),
        text: row.text,
        long,
        segments: null,
        contentClass: 'git-scm-diff-content',
        staticBody: null,
        variants: long ? {} : null,
      })
      continue
    }
    const isDelSide = row.modSide !== undefined ? row.modSide === 'del' : index < partner
    const pairKey = index < partner ? index : partner
    const diff = inlineDiffs.get(pairKey)
    if (diff === undefined) continue
    const segments = isDelSide ? diff.old : diff.next
    const text = segments.map((segment) => segment.text).join('')
    const long = text.length > LONG_LINE_THRESHOLD
    const contentClass = isDelSide ? 'git-scm-diff-content' : 'git-scm-diff-content git-scm-diff-content--add'
    out.push({
      key: String(index),
      index,
      kind: isDelSide ? 'mod' : 'add',
      oldLine: row.oldLine,
      newLine: row.newLine,
      marker: isDelSide ? diffMarker('mod') : '+',
      text,
      long,
      segments,
      contentClass,
      staticBody: null,
      variants: long ? {} : null,
    })
  }
  return out
}

const EMPTY_NUMBER_SET: ReadonlySet<number> = new Set<number>()
const NOOP_FOLD = (_index: number): void => {
  /* static short rows never fold */
}

export function resolvePreparedRow(
  item: PreparedDiffRow,
  context: DiffRowContext,
): RenderedDiffRow {
  let body: ReactNode
  if (!item.long) {
    if (item.staticBody === null) {
      const staticCtx: DiffRowContext = {
        lang: context.lang,
        wordWrap: false,
        unfolded: EMPTY_NUMBER_SET,
        onToggleFold: NOOP_FOLD,
        t: context.t,
      }
      item.staticBody =
        item.segments !== null
          ? pairedContent(item.segments, item.index, item.contentClass, staticCtx)
          : diffContent(item.text, item.index, staticCtx)
    }
    body = item.staticBody
  } else {
    const variantKey: 'wrapped' | 'unfolded' | 'folded' = context.wordWrap
      ? 'wrapped'
      : context.unfolded.has(item.index)
        ? 'unfolded'
        : 'folded'
    const cached = item.variants?.[variantKey]
    if (cached !== undefined) {
      body = cached
    } else {
      body =
        item.segments !== null
          ? pairedContent(item.segments, item.index, item.contentClass, context)
          : diffContent(item.text, item.index, context)
      if (item.variants !== null) item.variants[variantKey] = body
    }
  }
  return {
    key: item.key,
    kind: item.kind,
    oldLine: item.oldLine,
    newLine: item.newLine,
    marker: item.marker,
    body,
  }
}

export function resolvePreparedRows(
  prepared: readonly PreparedDiffRow[],
  context: DiffRowContext,
): readonly RenderedDiffRow[] {
  const out: RenderedDiffRow[] = []
  for (const item of prepared) {
    out.push(resolvePreparedRow(item, context))
  }
  return out
}

export function diffLineRow(row: RenderedDiffRow): ReactNode {
  return dom(
    'div',
    { className: `git-scm-diff-line git-scm-diff-line--${row.kind}`, key: row.key },
    dom(
      'span',
      { className: 'git-scm-diff-gutter' },
      dom('span', { className: 'git-scm-diff-line-number--del' }, row.oldLine === null ? '' : String(row.oldLine)),
      dom('span', { className: 'git-scm-diff-line-number--add' }, row.newLine === null ? '' : String(row.newLine)),
    ),
    dom('span', { className: 'git-scm-diff-marker' }, row.marker),
    row.body,
  )
}

export interface DiffGapContext {
  readonly t: GitScmTranslate
  readonly rev: string | null
  readonly revBefore?: string | null
  readonly path: string
  readonly expanded: ReadonlySet<string>
  readonly files: Readonly<Record<string, GitShowFileState>>
  readonly onToggle: (key: string) => void
}
