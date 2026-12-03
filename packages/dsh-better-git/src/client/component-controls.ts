import { type ReactNode } from 'react'
import { type GitScmGlyph, dom, renderIcon } from './component-common.js'

/** Props of one icon button. */
interface IconButtonProps {
  readonly label: string
  readonly onClick: () => void
  readonly glyph: GitScmGlyph
  readonly disabled?: boolean
  readonly spinning?: boolean
  readonly active?: boolean
  readonly danger?: boolean
  readonly expanded?: boolean
  readonly pressed?: boolean
  readonly hasPopup?: boolean
  readonly size?: number
}

export function IconButton(props: IconButtonProps): ReactNode {
  const classes = ['git-scm-iconbutton']
  if (props.spinning === true) classes.push('git-scm-iconbutton--spinning')
  if (props.active === true) classes.push('git-scm-iconbutton--active')
  if (props.danger === true) classes.push('git-scm-iconbutton--danger')
  const attributes: Record<string, unknown> = {
    type: 'button',
    className: classes.join(' '),
    'aria-label': props.label,
    title: props.label,
    onClick: props.onClick,
  }
  if (props.disabled === true) attributes['disabled'] = true
  if (props.expanded !== undefined) attributes['aria-expanded'] = props.expanded
  if (props.pressed !== undefined) attributes['aria-pressed'] = props.pressed
  if (props.hasPopup === true) attributes['aria-haspopup'] = 'menu'
  return dom('button', attributes, renderIcon(props.glyph, props.size))
}
