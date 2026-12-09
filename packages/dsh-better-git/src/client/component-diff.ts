import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { GitCommitFileEntry } from '../shared/index.js'
import { parseUnifiedDiff } from './diff.js'
import { DIFF_VIRTUAL_THRESHOLD, DIFF_VIRTUAL_WINDOW_ROWS, hunkGaps, langOfPath, pairMods, type GitHunkGap } from './diff-view.js'
import { ErrorNotice } from './dialogs.js'
import { IconBack, IconDiscard, IconMinus, IconNext, IconPlus, IconPrev, IconWrap } from './icons.js'
import { type DiffPanelProps, computeInlineDiffs, prepareDiffRows, resolvePreparedRow, resolvePreparedRows, type DiffGapContext, diffLineRow, gapKey, gapRows } from './component-diff-rows.js'
import { h, dom, displayOf, safeMemo } from './component-common.js'
import { CommitFileSelect, moveActiveIndex } from './component-diff-select.js'
import { IconButton } from './component-controls.js'

const DIFF_ROW_ESTIMATE_PX = 18
const DIFF_OVERSCAN_ROWS = 14

type VirtualDiffItem =
  | { readonly kind: 'row'; readonly index: number }
  | { readonly kind: 'gap'; readonly gap: GitHunkGap; readonly key: string }

/**
 * Full-loop DiffPanel:
 * - File selector + Prev/Next stepper for both commit diffs and working-tree/staged diffs
 * - Inline Stage / Unstage / Discard actions on working-tree/staged files
 * - Soft Word Wrap toggle (disabling 120-char line truncation when active)
 * - Leading `diff --git` file-header meta lines tucked into a closed `<details>` summary
 */
export function DiffPanel(props: DiffPanelProps): ReactNode {
  const { t, diff } = props
  const [localWrap, setLocalWrap] = useState(false)
  const wordWrap = props.wordWrap ?? localWrap
  const toggleWrap = props.onToggleWordWrap ?? (() => setLocalWrap((prev) => !prev))

  const context =
    diff.commit !== null
      ? t('diff.commit', { hash: diff.commit.slice(0, 8) })
      : diff.area === 'staged'
        ? t('diff.area.staged')
        : t('diff.area.worktree')
  const value = diff.value
  const isBinary = value !== null && value.binary
  const isEmpty = value !== null && !value.binary && value.text.trim() === ''
  const truncated = value !== null && !value.binary && value.truncated
  const notice =
    diff.phase === 'loading'
      ? t('diff.loading')
      : diff.phase === 'failed'
        ? null
        : isBinary
          ? t('diff.binary')
          : isEmpty
            ? t('diff.empty')
            : null

  const activeFiles: readonly GitCommitFileEntry[] =
    diff.commit !== null
      ? diff.commitFiles
      : (props.siblingFiles ?? [])

  const showSelector =
    (diff.commit !== null && diff.commitFiles.length > 0) ||
    (diff.commit === null && activeFiles.length > 0)

  const headerPath = showSelector
    ? h(CommitFileSelect, {
        t,
        files: activeFiles,
        path: diff.path,
        onSelectFile: props.onSelectFile,
      })
    : dom('span', { className: 'git-scm-diff-path', title: diff.path }, diff.path)

  const currentFileIdx = activeFiles.findIndex((entry) => entry.path === diff.path)
  const canStep = activeFiles.length > 1 && props.onSelectFile !== undefined
  const stepFile = (delta: number): void => {
    if (!canStep) return
    const nextIdx = moveActiveIndex(currentFileIdx, delta, activeFiles.length)
    const target = activeFiles[nextIdx]
    if (target !== undefined) props.onSelectFile?.(target.path)
  }

  const lang = langOfPath(diff.path)
  const rev = diff.commit
  const revBefore = value !== null && 'parent' in value && typeof value.parent === 'string' ? value.parent : null
  const parsed = useMemo(() => {
    const lines = value !== null && !value.binary ? parseUnifiedDiff(value.text) : []
    const rows = pairMods(lines)
    const gaps = truncated || rev === null ? [] : hunkGaps(rows)
    const inlineDiffs = computeInlineDiffs(rows)
    let addedCount = 0
    let deletedCount = 0
    for (const line of lines) {
      if (line.kind === 'add') addedCount += 1
      else if (line.kind === 'del') deletedCount += 1
    }
    const starts: number[] = gaps.map((gap) => {
      const wanted = gap.oldStart + gap.count
      return rows.findIndex((row) => row.kind === 'hunk' && row.oldLine === wanted)
    })
    const ordered = gaps
      .map((gap, position) => ({ gap, position, at: starts[position] ?? -1 }))
      .filter((entry) => entry.at >= 0)
      .sort((left, right) => left.at - right.at)
    return { lines, rows, gaps, inlineDiffs, addedCount, deletedCount, ordered }
  }, [value, truncated, rev])

  const { lines, rows, inlineDiffs, addedCount, deletedCount, ordered } = parsed

  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(() => new Set<number>())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(props.expandedGaps ?? []))

  const onToggleFold = useCallback((index: number): void => {
    setUnfolded((previous) => {
      const next = new Set(previous)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }, [])

  const onGapToggle = (key: string): void => {
    if (expanded.has(key)) {
      setExpanded((previous) => {
        const next = new Set(previous)
        next.delete(key)
        return next
      })
      return
    }
    setExpanded((previous) => new Set(previous).add(key))
    if (rev !== null) props.onExpandGap?.(rev, revBefore, diff.path)
  }

  const preparedRows = useMemo(
    () => prepareDiffRows(rows, inlineDiffs, lang, t),
    [rows, inlineDiffs, lang, t],
  )
  const rowContext = useMemo(
    () => ({ lang, wordWrap, unfolded, onToggleFold, t }),
    [lang, wordWrap, unfolded, onToggleFold, t],
  )

  const scrollBodyRef = useRef<HTMLDivElement | null>(null)
  const scrollRafRef = useRef(0)
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 600 })

  useEffect(() => {
    setViewport((prev) => (prev.scrollTop === 0 ? prev : { ...prev, scrollTop: 0 }))
    if (scrollBodyRef.current) scrollBodyRef.current.scrollTop = 0
  }, [diff.path, diff.commit])

  useEffect(
    () => () => {
      if (scrollRafRef.current !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current)
      }
    },
    [],
  )

  const handleDiffScroll = useCallback((event: { currentTarget: HTMLDivElement }): void => {
    const el = event.currentTarget
    if (scrollRafRef.current !== 0) return
    const flush = (): void => {
      scrollRafRef.current = 0
      const nextTop = el.scrollTop
      const nextH = el.clientHeight || 600
      setViewport((prev) =>
        Math.abs(prev.scrollTop - nextTop) < DIFF_ROW_ESTIMATE_PX && prev.height === nextH
          ? prev
          : { scrollTop: nextTop, height: nextH },
      )
    }
    if (typeof requestAnimationFrame === 'function') {
      scrollRafRef.current = requestAnimationFrame(flush)
    } else {
      flush()
    }
  }, [])

  const useVirtual = !wordWrap && preparedRows.length > DIFF_VIRTUAL_THRESHOLD
  const rendered = useMemo(
    () => (useVirtual ? [] : resolvePreparedRows(preparedRows, rowContext)),
    [useVirtual, preparedRows, rowContext],
  )
  const gapContext: DiffGapContext = {
    t,
    rev,
    revBefore,
    path: diff.path,
    expanded,
    files: props.showFiles ?? {},
    onToggle: onGapToggle,
  }

  // Collapse leading file-header `meta` rows (`diff --git`, `index`, `---`, `+++`)
  // into a closed `<details>` summary so code hunks appear immediately at line 1.
  let leadingMetaCount = 0
  while (leadingMetaCount < preparedRows.length && preparedRows[leadingMetaCount]?.kind === 'meta') {
    leadingMetaCount += 1
  }

  const virtualItems = useMemo<readonly VirtualDiffItem[]>(() => {
    if (!useVirtual) return []
    const items: VirtualDiffItem[] = []
    let cursorIdx = leadingMetaCount
    for (const entry of ordered) {
      for (let i = cursorIdx; i < entry.at; i += 1) {
        items.push({ kind: 'row', index: i })
      }
      items.push({ kind: 'gap', gap: entry.gap, key: gapKey(rev ?? '', diff.path, entry.gap) })
      cursorIdx = entry.at
    }
    for (let i = cursorIdx; i < preparedRows.length; i += 1) {
      items.push({ kind: 'row', index: i })
    }
    return items
  }, [useVirtual, leadingMetaCount, ordered, preparedRows.length, rev, diff.path])

  const pushHunkBlocks = (target: ReactNode[], startIdx: number, endIdx: number): void => {
    if (startIdx >= endIdx) return
    let sliceStart = startIdx
    for (let idx = startIdx + 1; idx < endIdx; idx += 1) {
      if (rendered[idx]?.kind === 'hunk') {
        target.push(
          dom(
            'div',
            { className: 'git-scm-hunk', key: `hunk-${sliceStart}` },
            rendered.slice(sliceStart, idx).map(diffLineRow),
          ),
        )
        sliceStart = idx
      }
    }
    target.push(
      dom(
        'div',
        { className: 'git-scm-hunk', key: `hunk-${sliceStart}` },
        rendered.slice(sliceStart, endIdx).map(diffLineRow),
      ),
    )
  }

  const body: ReactNode[] = []
  if (leadingMetaCount > 0) {
    const metaNodes: ReactNode[] = []
    for (let i = 0; i < leadingMetaCount; i += 1) {
      const item = preparedRows[i]
      if (item !== undefined) metaNodes.push(diffLineRow(resolvePreparedRow(item, rowContext)))
    }
    body.push(
      dom(
        'details',
        { className: 'git-scm-diff-meta-details', key: 'meta-header' },
        dom('summary', {}, t('diff.metaSummary', { count: leadingMetaCount })),
        metaNodes,
      ),
    )
  }

  if (useVirtual) {
    const total = virtualItems.length
    const visibleCount = Math.max(DIFF_VIRTUAL_WINDOW_ROWS - DIFF_OVERSCAN_ROWS * 2, Math.ceil(viewport.height / DIFF_ROW_ESTIMATE_PX))
    const start = Math.max(0, Math.floor(viewport.scrollTop / DIFF_ROW_ESTIMATE_PX) - DIFF_OVERSCAN_ROWS)
    const end = Math.min(total, start + visibleCount + DIFF_OVERSCAN_ROWS * 2)
    const topPx = start * DIFF_ROW_ESTIMATE_PX
    const bottomPx = Math.max(0, (total - end) * DIFF_ROW_ESTIMATE_PX)
    if (topPx > 0) {
      body.push(dom('div', { key: 'vtop', 'aria-hidden': 'true', style: { height: `${String(topPx)}px` } }))
    }
    const sliceNodes: ReactNode[] = []
    for (let i = start; i < end; i += 1) {
      const vItem = virtualItems[i]
      if (vItem === undefined) continue
      if (vItem.kind === 'gap') {
        sliceNodes.push(...gapRows(vItem.gap, vItem.key, gapContext))
      } else {
        const prepared = preparedRows[vItem.index]
        if (prepared !== undefined) {
          sliceNodes.push(diffLineRow(resolvePreparedRow(prepared, rowContext)))
        }
      }
    }
    body.push(dom('div', { className: 'git-scm-hunk', key: 'virtual-window' }, sliceNodes))
    if (bottomPx > 0) {
      body.push(dom('div', { key: 'vbot', 'aria-hidden': 'true', style: { height: `${String(bottomPx)}px` } }))
    }
  } else {
    let cursor = leadingMetaCount
    for (const entry of ordered) {
      const { gap, at } = entry
      const key = gapKey(rev ?? '', diff.path, gap)
      pushHunkBlocks(body, cursor, at)
      body.push(...gapRows(gap, key, gapContext))
      cursor = at
    }
    pushHunkBlocks(body, cursor, rendered.length)
  }

  const actionBusy = props.busy === true

  return dom(
    'div',
    { className: 'git-scm-diff' },
    dom(
      'div',
      { className: 'git-scm-diff-header' },
      h(IconButton, { label: t('action.back'), glyph: IconBack, onClick: props.onBack }),
      headerPath,
      canStep
        ? dom(
            'span',
            { className: 'git-scm-diff-nav' },
            h(IconButton, {
              label: t('diff.prevFile'),
              glyph: IconPrev,
              size: 13,
              onClick: () => stepFile(-1),
            }),
            h(IconButton, {
              label: t('diff.nextFile'),
              glyph: IconNext,
              size: 13,
              onClick: () => stepFile(1),
            }),
          )
        : null,
      dom(
        'span',
        { className: 'git-scm-diff-tools' },
        !isBinary && lines.length > 0
          ? dom(
              'span',
              {
                className: 'git-scm-file-counts',
                'aria-hidden': 'true',
                title: t('history.files.counts', { additions: addedCount, deletions: deletedCount }),
              },
              dom('span', { className: 'git-scm-file-counts-add' }, `+${addedCount}`),
              dom('span', { className: 'git-scm-file-counts-del' }, `−${deletedCount}`),
            )
          : null,
        h(IconButton, {
          label: t('diff.wordWrap'),
          glyph: IconWrap,
          size: 13,
          active: wordWrap,
          pressed: wordWrap,
          onClick: toggleWrap,
        }),
        props.onStage !== undefined
          ? h(IconButton, {
              label: `${t('action.stage')}: ${diff.path}`,
              glyph: IconPlus,
              size: 13,
              disabled: actionBusy,
              onClick: props.onStage,
            })
          : null,
        props.onUnstage !== undefined
          ? h(IconButton, {
              label: `${t('action.unstage')}: ${diff.path}`,
              glyph: IconMinus,
              size: 13,
              disabled: actionBusy,
              onClick: props.onUnstage,
            })
          : null,
        props.onDiscard !== undefined
          ? h(IconButton, {
              label: `${t('action.discard')}: ${diff.path}`,
              glyph: IconDiscard,
              size: 13,
              danger: true,
              disabled: actionBusy,
              onClick: props.onDiscard,
            })
          : null,
        dom('span', { className: 'git-scm-repo-branch' }, context),
      ),
    ),
    dom(
      'div',
      {
        className: 'git-scm-diff-body',
        ref: scrollBodyRef,
        onScroll: useVirtual ? handleDiffScroll : undefined,
      },
      diff.phase === 'failed' ? h(ErrorNotice, { display: displayOf(diff.error), t }) : null,
      notice === null ? null : dom('div', { className: 'git-scm-notice' }, notice),
      truncated ? dom('div', { className: 'git-scm-notice' }, t('diff.truncated')) : null,
      rows.length === 0
        ? null
        : dom(
            'div',
            { className: wordWrap ? 'git-scm-diff-lines git-scm-diff-lines--wrap' : 'git-scm-diff-lines' },
            body,
          ),
    ),
  )
}

export const MemoDiffPanel = safeMemo(DiffPanel)
