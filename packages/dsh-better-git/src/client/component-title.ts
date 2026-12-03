import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { IconCollapseAll, IconExpandAll, IconMore, IconRefresh } from './icons.js'
import { GIT_SCM_REFRESH_INTERVALS, intervalKey } from './interval.js'
import { type GitScmStoreState } from './store.js'
import { type GitScmTranslate, dom, type GitScmGlyph, renderIcon, h } from './component-common.js'
import { IconButton } from './component-controls.js'

/** Props of the title bar. */
interface TitleBarProps {
  readonly t: GitScmTranslate
  readonly busy: boolean
  readonly live: boolean
  readonly workspaceRoot?: string
  readonly onRefresh: () => void
  readonly onExpandAll: () => void
  readonly onCollapseAll: () => void
  readonly treeActionsApply: boolean
  readonly refreshIntervalMs: number
  readonly onRefreshInterval: (ms: number) => void
}

export function panelBusy(state: GitScmStoreState): boolean {
  const browse = state.browse
  return (
    state.discovering ||
    browse.historyPhase === 'loading' ||
    browse.refsPhase === 'loading' ||
    browse.outputPhase === 'loading' ||
    browse.stashPhase === 'loading'
  )
}

export interface RefreshIntervalFieldProps {
  readonly t: GitScmTranslate
  readonly refreshIntervalMs: number
  readonly onSelect: (ms: number) => void
  readonly onChosen?: () => void
}

export function RefreshIntervalField(props: RefreshIntervalFieldProps): ReactNode {
  const { t } = props
  return dom(
    'span',
    { className: 'git-scm-menu-field' },
    dom('span', { className: 'git-scm-field-label' }, t('interval.label')),
    dom(
      'select',
      {
        className: 'git-scm-select',
        value: String(props.refreshIntervalMs),
        'aria-label': t('interval.label'),
        onChange: (event: ChangeEvent<HTMLSelectElement>) => {
          props.onSelect(Number(event.target.value))
          props.onChosen?.()
        },
      },
      GIT_SCM_REFRESH_INTERVALS.map((ms) =>
        dom('option', { key: String(ms), value: String(ms) }, t(intervalKey(ms))),
      ),
    ),
  )
}

export function TitleBar(props: TitleBarProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const container = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!menuOpen) return
    const node = container.current
    if (node === null) return
    const onPointerDown = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && node.contains(target)) return
      setMenuOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const doc = node.ownerDocument
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  const item = (label: string, run: () => void, key: string, glyph: GitScmGlyph): ReactNode =>
    dom(
      'li',
      { key, role: 'none' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-menu-item',
          role: 'menuitem',
          onClick: () => {
            setMenuOpen(false)
            run()
          },
        },
        dom('span', { className: 'git-scm-menu-icon', 'aria-hidden': 'true' }, renderIcon(glyph, 12)),
        label,
      ),
    )

  const entries: ReactNode[] = [item(props.t('action.refresh'), props.onRefresh, 'refresh', IconRefresh)]
  if (props.treeActionsApply) {
    entries.push(item(props.t('action.expandAll'), props.onExpandAll, 'expand', IconExpandAll))
    entries.push(item(props.t('action.collapseAll'), props.onCollapseAll, 'collapse', IconCollapseAll))
  }
  entries.push(
    dom(
      'li',
      { key: 'interval', role: 'none' },
      h(RefreshIntervalField, {
        t: props.t,
        refreshIntervalMs: props.refreshIntervalMs,
        onSelect: props.onRefreshInterval,
        onChosen: () => {
          setMenuOpen(false)
        },
      }),
    ),
  )

  const headingTitle =
    props.workspaceRoot !== undefined && props.workspaceRoot !== ''
      ? props.t('state.workspace', { path: props.workspaceRoot })
      : props.t('panel.heading')

  return dom(
    'div',
    { className: 'git-scm-titlebar' },
    dom('h2', { className: 'git-scm-titlebar-heading', title: headingTitle }, props.t('panel.heading')),
    props.live
      ? dom(
          'span',
          {
            className: 'git-scm-live',
            role: 'status',
            title: props.t('state.live'),
          },
          dom('span', { className: 'git-scm-live-dot', 'aria-hidden': 'true' }),
          props.t('state.live'),
        )
      : null,
    props.refreshIntervalMs > 0
      ? dom(
          'span',
          {
            className: 'git-scm-auto',
            role: 'status',
            title: props.t('state.autoRefresh', {
              interval: props.t(intervalKey(props.refreshIntervalMs)),
            }),
          },
          props.t('state.autoRefresh', { interval: props.t(intervalKey(props.refreshIntervalMs)) }),
        )
      : null,
    h(IconButton, {
      label: props.t('action.refresh'),
      glyph: IconRefresh,
      spinning: props.busy,
      disabled: props.busy,
      onClick: props.onRefresh,
    }),
    dom(
      'div',
      { className: 'git-scm-menu', ref: container },
      h(IconButton, {
        label: props.t('action.more'),
        glyph: IconMore,
        hasPopup: true,
        expanded: menuOpen,
        onClick: () => {
          setMenuOpen((open) => !open)
        },
      }),
      menuOpen ? dom('ul', { className: 'git-scm-menu-list', role: 'menu' }, entries) : null,
    ),
  )
}
