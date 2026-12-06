import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { GitCommitFileEntry } from '../shared/index.js'
import { statusLetter } from './changes.js'
import { commitFileKey, fileCounts } from './commit-files.js'
import { dom, type GitScmTranslate } from './component-common.js'

export interface CommitFileSelectState {
  readonly open: boolean
  readonly activeIndex: number
  readonly path: string
}

export type CommitFileSelectAction =
  | { readonly kind: 'toggle' }
  | { readonly kind: 'close' }
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'pick'; readonly path: string }

export interface CommitFileSelectOutcome {
  readonly state: CommitFileSelectState
  readonly chosen: string | null
}

export function closedCommitFileSelectState(path: string): CommitFileSelectState {
  return { open: false, activeIndex: -1, path }
}

function fileIndexOf(files: readonly GitCommitFileEntry[], path: string): number {
  return files.findIndex((entry) => entry.path === path)
}

export function moveActiveIndex(index: number, delta: number, count: number): number {
  if (count === 0) return -1
  if (index < 0) return delta > 0 ? 0 : count - 1
  return (index + delta + count) % count
}

export function commitFileSelectStep(
  state: CommitFileSelectState,
  action: CommitFileSelectAction,
  files: readonly GitCommitFileEntry[],
): CommitFileSelectOutcome {
  switch (action.kind) {
    case 'toggle':
      return {
        state: state.open
          ? closedCommitFileSelectState(state.path)
          : { open: true, activeIndex: fileIndexOf(files, state.path), path: state.path },
        chosen: null,
      }
    case 'close':
      return { state: closedCommitFileSelectState(state.path), chosen: null }
    case 'pick':
      return state.open
        ? { state: closedCommitFileSelectState(state.path), chosen: action.path }
        : { state, chosen: null }
    case 'key': {
      if (!state.open) return { state, chosen: null }
      if (action.key === 'Escape') {
        return { state: closedCommitFileSelectState(state.path), chosen: null }
      }
      if (action.key === 'ArrowDown' || action.key === 'ArrowUp') {
        return {
          state: {
            open: true,
            activeIndex: moveActiveIndex(
              state.activeIndex,
              action.key === 'ArrowDown' ? 1 : -1,
              files.length,
            ),
            path: state.path,
          },
          chosen: null,
        }
      }
      if (action.key === 'Enter' || action.key === ' ') {
        const entry = files[state.activeIndex]
        return entry === undefined
          ? { state, chosen: null }
          : { state: closedCommitFileSelectState(state.path), chosen: entry.path }
      }
      return { state, chosen: null }
    }
  }
}

function commitFileCountsNode(entry: GitCommitFileEntry): ReactNode {
  const counts = fileCounts(entry)
  if (counts === null) return null
  return dom(
    'span',
    { className: 'git-scm-file-option-counts' },
    dom('span', { className: 'git-scm-file-counts-add' }, `+${counts.additions}`),
    dom('span', { className: 'git-scm-file-counts-del' }, `−${counts.deletions}`),
  )
}

function commitFileRowText(entry: GitCommitFileEntry): string {
  return `${statusLetter(entry.status)} ${entry.path}`
}

export interface CommitFileSelectViewProps {
  readonly t: GitScmTranslate
  readonly files: readonly GitCommitFileEntry[]
  readonly path: string
  readonly open: boolean
  readonly activeIndex: number
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly onToggle: () => void
  readonly onSelect: (path: string) => void
}

export function commitFileSelectView(props: CommitFileSelectViewProps): ReactNode {
  const { t, files, path, open } = props
  const shown = files.find((entry) => entry.path === path)
  const triggerText = shown === undefined ? path : commitFileRowText(shown)
  return dom(
    'div',
    { className: 'git-scm-diff-file', ref: props.containerRef },
    dom(
      'button',
      {
        type: 'button',
        className: 'git-scm-diff-file-trigger',
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-label': t('diff.fileSelect'),
        title: triggerText,
        onClick: props.onToggle,
      },
      dom('span', { className: 'git-scm-file-option-label' }, triggerText),
    ),
    open
      ? dom(
          'ul',
          {
            className: 'git-scm-file-option-list',
            role: 'listbox',
            'aria-label': t('diff.fileSelect'),
          },
          files.map((entry, index) => {
            const counts = fileCounts(entry)
            const status = statusLetter(entry.status)
            return dom(
              'li',
              {
                key: commitFileKey(entry),
                className:
                  index === props.activeIndex
                    ? 'git-scm-file-option git-scm-file-option--active'
                    : 'git-scm-file-option',
                role: 'option',
                'aria-selected': entry.path === path,
                'aria-label':
                  counts === null
                    ? t('diff.fileOptionPlain', { status, path: entry.path })
                    : t('diff.fileOption', {
                        status,
                        path: entry.path,
                        additions: counts.additions,
                        deletions: counts.deletions,
                      }),
              },
              dom(
                'button',
                {
                  type: 'button',
                  className: 'git-scm-file-option-button',
                  tabIndex: -1,
                  onClick: () => {
                    props.onSelect(entry.path)
                  },
                },
                dom('span', { className: 'git-scm-file-option-label' }, commitFileRowText(entry)),
                commitFileCountsNode(entry),
              ),
            )
          }),
        )
      : null,
  )
}

export function commitFileSelectFollow(
  state: CommitFileSelectState,
  path: string,
): CommitFileSelectState {
  return state.path === path ? state : closedCommitFileSelectState(path)
}

export function commitFileSelectDispatch(
  state: CommitFileSelectState,
  action: CommitFileSelectAction,
  files: readonly GitCommitFileEntry[],
  onSelectFile: ((path: string) => void) | undefined,
): CommitFileSelectState {
  const outcome = commitFileSelectStep(state, action, files)
  if (outcome.chosen !== null) onSelectFile?.(outcome.chosen)
  return outcome.state
}

export interface CommitFileSelectProps {
  readonly t: GitScmTranslate
  readonly files: readonly GitCommitFileEntry[]
  readonly path: string
  readonly onSelectFile: ((path: string) => void) | undefined
}

export function CommitFileSelect(props: CommitFileSelectProps): ReactNode {
  const { files, path, t } = props
  const onSelectFile = props.onSelectFile
  const [state, setState] = useState<CommitFileSelectState>(() => closedCommitFileSelectState(path))
  const container = useRef<HTMLDivElement | null>(null)

  const run = useCallback(
    (action: CommitFileSelectAction): void => {
      setState((previous) => commitFileSelectDispatch(previous, action, files, onSelectFile))
    },
    [files, onSelectFile],
  )

  useEffect(() => {
    setState((previous) => commitFileSelectFollow(previous, path))
  }, [path])

  useEffect(() => {
    if (!state.open) return
    const node = container.current
    if (node === null) return
    const onPointerDown = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && node.contains(target)) return
      run({ kind: 'close' })
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Enter' ||
        event.key === ' '
      ) {
        event.preventDefault()
      }
      run({ kind: 'key', key: event.key })
    }
    const doc = node.ownerDocument
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [state.open, run])

  return commitFileSelectView({
    t,
    files,
    path,
    open: state.open,
    activeIndex: state.activeIndex,
    containerRef: container,
    onToggle: () => {
      run({ kind: 'toggle' })
    },
    onSelect: (chosen: string) => {
      run({ kind: 'pick', path: chosen })
    },
  })
}
