/**
 * The panel's glyphs, drawn inline.
 *
 * DSH's icon set lives in `@deepseek-ai/dsh-client-ui-primitives`, which this
 * bundle may not import: the browser half's module table holds `react` and nothing
 * else, and `scripts/build-client.mjs` fails the build on any other request. These
 * are therefore hand-drawn SVG paths, sized to `currentColor` so they inherit the
 * theme without a token of their own.
 *
 * Every icon is decorative (`aria-hidden`); the accessible name belongs to the
 * control that carries it.
 *
 * ## Why these are `createElement` calls and not JSX
 *
 * The build script compiles the client half with `jsx: ReactJSX`, which emits
 * `require("react/jsx-runtime")` — a specifier the client module table does not
 * carry. JSX in this half would therefore fail the build, so every element here is
 * built with `createElement` from the one module the bundle does request.
 *
 * ## Why the elements go through {@link svg}
 *
 * `createElement`'s SVG overload is constrained to `SVGAttributes`, and the
 * overload it picks is decided by the tag-name argument. Routing every glyph
 * through one cast keeps that resolution in a single place instead of relying on
 * it per call site — and it keeps the props bag checkable by eye, since a glyph is
 * four attributes and a path list.
 * @module @local/dsh-git-scm/client/icons
 */

import { createElement, type FunctionComponent, type ReactNode } from 'react'

/** Props shared by every glyph. */
export interface GitScmIconProps {
  /** Rendered edge length in pixels. Defaults to 14. */
  readonly size?: number
}

/** One SVG element's attribute bag. */
type SvgProps = Readonly<Record<string, unknown>>

/**
 * The one cast in this module: `createElement` narrowed to SVG elements.
 *
 * See the module doc — React's SVG attribute interface is reachable only through
 * JSX, and this file cannot use JSX.
 */
const createSvgElement = createElement as unknown as (
  type: string,
  props: SvgProps | null,
  ...children: ReactNode[]
) => ReactNode

/**
 * Build one SVG element.
 * @param type - the tag name.
 * @param props - its attributes.
 * @param children - its children.
 * @returns the element.
 */
function svg(type: string, props: SvgProps, ...children: ReactNode[]): ReactNode {
  return createSvgElement(type, props, ...children)
}

/**
 * Wrap a path set in one consistent SVG box.
 * @param paths - the `d` attributes to draw.
 * @returns the glyph component.
 */
function glyph(paths: readonly string[]): FunctionComponent<GitScmIconProps> {
  return function GitScmGlyph(props: GitScmIconProps) {
    const size = props.size ?? 14
    return svg(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      paths.map((d, index) => svg('path', { key: `${String(index)}:${d}`, d })),
    )
  }
}

/** Refresh: a circular arrow. */
export const IconRefresh = glyph(['M13.5 8a5.5 5.5 0 1 1-1.9-4.2', 'M13.6 2.2v3.4h-3.4'])

/** More actions: three dots. */
export const IconMore: FunctionComponent<GitScmIconProps> = (props) => {
  const size = props.size ?? 14
  return svg(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'currentColor',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    [2, 8, 14].map((cx) => svg('circle', { key: String(cx), cx, cy: 8, r: 1.3 })),
  )
}

/** Expanded/collapsed disclosure: a right-pointing chevron. */
export const IconChevron = glyph(['M6 3.5 10.5 8 6 12.5'])

/** Stage one path: a plus. */
export const IconPlus = glyph(['M8 3.5v9', 'M3.5 8h9'])

/** Unstage one path: a minus. */
export const IconMinus = glyph(['M3.5 8h9'])

/** Discard one path: a revert arrow. */
export const IconDiscard = glyph(['M2.5 8a5.5 5.5 0 1 0 1.9-4.2', 'M2.4 2.2v3.4h3.4'])

/** Back out of the diff panel: a left-pointing arrow. */
export const IconBack = glyph(['M10 3.5 5.5 8l4.5 4.5'])

/** Expand every section: a plus in a frame. */
export const IconExpandAll = glyph(['M4 6V4h2', 'M12 6V4h-2', 'M4 10v2h2', 'M12 10v2h-2'])

/** Collapse every section: a minus in a frame. */
export const IconCollapseAll = glyph(['M4 6h2', 'M12 6h-2', 'M4 10h2', 'M12 10h-2'])

/** Fetch from remote: downward arrow to a base line. */
export const IconFetch = glyph(['M8 2.5v7.5', 'M5 7l3 3 3-3', 'M3 13h10'])

/** Pull into current branch: downward arrow into a commit dot. */
export const IconPull = glyph([
  'M8 2.5v7',
  'M5 6.5 8 9.5l3-3',
  'M6.25 12.5a1.75 1.75 0 1 0 3.5 0 1.75 1.75 0 1 0-3.5 0',
])

/** Push to remote: upward arrow from a base line. */
export const IconPush = glyph(['M8 10.5V3', 'M5 6l3-3 3 3', 'M3 13h10'])

/** Push and set upstream: upward arrow to an anchor bar. */
export const IconPushUpstream = glyph(['M8 13V5.5', 'M5 8.5l3-3 3 3', 'M3.5 3h9'])

/** Pull from explicit remote branch: top bar with downward arrow. */
export const IconPullFrom = glyph(['M3.5 3h9', 'M8 3v8', 'M5 8l3 3 3-3'])

/** Pull & Push sync: two opposing horizontal arrows. */
export const IconSync = glyph(['M3.5 5.75h9L10 3.25', 'M12.5 10.25h-9L6 12.75'])

/** Git branch fork. */
export const IconBranch = glyph([
  'M5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3',
  'M5 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3',
  'M11 4.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3',
  'M5 6v4',
  'M11 7.5c0 2-2 2.5-6 2.5',
])

/** Create new branch: branch fork with a plus mark. */
export const IconNewBranch = glyph([
  'M4.5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3',
  'M4.5 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3',
  'M4.5 6v4',
  'M4.5 9c2.5 0 4-.5 4-2.5',
  'M11.5 9v4',
  'M9.5 11h4',
])

/** Tag badge glyph. */
export const IconTag = glyph(['M2.5 8.5V3.5h5l6 6-5 5-6-6Z', 'M5.5 6h.01'])

/** Remote globe glyph. */
export const IconRemote = glyph([
  'M2.5 8a5.5 5.5 0 1 0 11 0 5.5 5.5 0 1 0-11 0',
  'M2.5 8h11',
  'M8 2.5c1.8 1.6 1.8 9.4 0 11',
  'M8 2.5c-1.8 1.6-1.8 9.4 0 11',
])

/** Clone repository box with inward arrow. */
export const IconClone = glyph([
  'M4 2.5h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 12 13.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5Z',
  'M8 5v5',
  'M5.8 7.8 8 10l2.2-2.2',
])

/** Stash changes into archive tray. */
export const IconStash = glyph([
  'M2.5 9.5v3a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3',
  'M8 2.5v7',
  'M5.5 7 8 9.5 10.5 7',
])

/** Pop stash out of archive tray. */
export const IconStashPop = glyph([
  'M2.5 9.5v3a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3',
  'M8 9.5v-7',
  'M5.5 5 8 2.5 10.5 5',
])

/** Checkout branch: check inside a circle. */
export const IconCheckout = glyph([
  'M2.5 8a5.5 5.5 0 1 0 11 0 5.5 5.5 0 1 0-11 0',
  'M5.5 8.2 7.2 10l3.5-4',
])

/** AI sparkles. */
export const IconSparkles = glyph([
  'M7.5 2.5 8.8 6.2 12.5 7.5 8.8 8.8 7.5 12.5 6.2 8.8 2.5 7.5 6.2 6.2Z',
  'M12.5 2v2.5',
  'M11.25 3.25h2.5',
])

/** Edit / rename pencil. */
export const IconEdit = glyph(['M10.8 2.8a1.4 1.4 0 0 1 2 2L5.5 12.1 2.5 13l.9-3Z'])

/** Delete trash bin. */
export const IconTrash = glyph([
  'M3 4.5h10',
  'M6 4.5V3a.5.5 0 0 1 .5-.5h3a.5.5 0 0 1 .5.5v1.5',
  'M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2',
])

/** Copy two sheets. */
export const IconCopy = glyph([
  'M6 5.5h6.5a1 1 0 0 1 1 1V13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6.5a1 1 0 0 1 1-1Z',
  'M3.5 10.5H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v.5',
])

/** Check mark. */
export const IconCheck = glyph(['M3.2 8.5 6.5 11.8 12.8 4.5'])

/** Clear / close X mark. */
export const IconClear = glyph(['M4.5 4.5l7 7', 'M11.5 4.5l-7 7'])

/** Info circle. */
export const IconInfo = glyph([
  'M2.5 8a5.5 5.5 0 1 0 11 0 5.5 5.5 0 1 0-11 0',
  'M8 7.5v3.5',
  'M8 5h.01',
])

/** Flat list rows. */
export const IconList = glyph(['M3 4.5h10', 'M3 8h10', 'M3 11.5h10'])

/** Directory tree hierarchy. */
export const IconTree = glyph([
  'M3 3.5h5',
  'M4.5 3.5v8h3.5',
  'M4.5 7.5h3.5',
  'M9.5 7.5h3.5',
  'M9.5 11.5h3.5',
])

/** Closed folder. */
export const IconFolder = glyph([
  'M2.5 4.5a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1Z',
])

/** Open folder. */
export const IconFolderOpen = glyph([
  'M2.5 11.5V4.5a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v1.5',
  'M2.5 11.5l1.3-4h9.7l-1.3 4Z',
])

/** Word wrap return arrow. */
export const IconWrap = glyph([
  'M3 4h10',
  'M3 8h7.5a2 2 0 1 1 0 4H7.5',
  'M9 10.5 7 12l2 1.5',
  'M3 12h2',
])

/** Previous item chevron. */
export const IconPrev = glyph(['M9.5 4 5.5 8l4 4'])

/** Next item chevron. */
export const IconNext = glyph(['M6.5 4l4 4-4 4'])

/** Search magnifying glass. */
export const IconSearch = glyph(['M7 3a4 4 0 1 0 0 8 4 4 0 1 0 0-8', 'M10 10l3 3'])

/** Sort descending bars + down arrow. */
export const IconSortDesc = glyph([
  'M3 4.5h6',
  'M3 8h4.5',
  'M3 11.5h3',
  'M11.5 4.5v7',
  'M9.5 9.5l2 2 2-2',
])

/** Sort ascending bars + up arrow. */
export const IconSortAsc = glyph([
  'M3 4.5h3',
  'M3 8h4.5',
  'M3 11.5h6',
  'M11.5 11.5v-7',
  'M9.5 6.5l2-2 2 2',
])
