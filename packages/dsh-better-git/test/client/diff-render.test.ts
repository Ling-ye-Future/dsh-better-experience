/**
 * Render tests for the diff panel's line-by-line body and its changed-file
 * selector.
 *
 * The parser is covered on its own in `./diff.test.ts`; what is not covered there
 * is the half that turns its rows into elements — which class each kind of row
 * gets, that the two line-number cells stay in their own columns when one side has
 * no number, and that the commit diff's selector appears exactly where a commit's
 * file list exists. Those are all things a reader sees on screen and a type checker
 * cannot see at all, so they are asserted against the real rendered markup with
 * `react-dom/server`, the same way `./browse-render.test.ts` drives the browse
 * views.
 *
 * ## Why the selector's open list is rendered from `commitFileSelectView`
 *
 * The selector used to be a native `<select>`, whose markup a single
 * `renderToString` could show in full. It is now a drawn listbox, and that changes
 * what one server render can observe: the list is closed until the user opens it,
 * `renderToString` mounts nothing, and no effect runs — so rendering
 * {@link CommitFileSelect} can only ever produce the closed trigger, and no
 * assertion written against that markup could ever reach a row.
 *
 * The control is therefore split into three pure pieces, and each is driven
 * directly at the layer where it is observable:
 *
 * - {@link commitFileSelectView} is the component's own render function, called by
 *   the component with `open: state.open`. Rendering it with `open: true` produces
 *   exactly the markup the component would produce in that state, so the rows, the
 *   counts and the selection can be read out of real HTML.
 * - {@link commitFileSelectStep} is the state machine: what a click, a key or a
 *   new path does to `open` and to the highlight.
 * - {@link commitFileSelectDispatch} is the wiring between them and the panel's
 *   callback, which is what a chosen row ultimately reaches.
 * - {@link commitFileSelectFollow} is the control following its props: what a
 *   switch to another file does to an open list.
 *
 * A test that clicked a rendered row would be exercising a DOM this suite does not
 * have; these cover the same ground without pretending otherwise. What the
 * DiffPanel-level assertions pin is the part that only exists once the panel is
 * assembled: that the selector is drawn exactly where a commit's file list exists,
 * and that the panel hands it that list and its own `onSelectFile`.
 * @module @local/dsh-git-scm/test/client/diff-render
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToString } from 'react-dom/server'

import {
  CommitFileSelect,
  DiffPanel,
  closedCommitFileSelectState,
  commitFileSelectDispatch,
  commitFileSelectFollow,
  commitFileSelectStep,
  commitFileSelectView,
  gapKey,
  type CommitFileSelectProps,
  type CommitFileSelectViewProps,
  type DiffPanelProps,
} from '#lib/client/components.js'
import { LONG_LINE_THRESHOLD, MIN_GAP } from '#lib/client/diff-view.js'
import { GitScmClientError } from '#lib/client/errors.js'
import type { GitScmLocaleKey } from '#lib/client/locales.js'
import type { GitScmDiffState, GitShowFileState } from '#lib/client/store.js'
import type { GitCommitFileEntry, GitShowFileValue } from '#lib/shared/index.js'

/** A translate that returns the key, so assertions can name what rendered. */
const t = (key: GitScmLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`

/**
 * React's server renderer escapes text and attribute values, so a composed string
 * is compared in that form. The selector's row labels are composed through `t`
 * with a params object, whose quotes arrive in the markup as entities.
 * @param text - the text as the component composed it.
 * @returns the text as it appears in the rendered HTML.
 */
const escaped = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')

/**
 * A complete two-hunk diff of one file, in the shape the Host returns it.
 *
 * Two hunks rather than one because the second hunk's numbers are reconstructed
 * from its own header, so the rendered gutters prove the panel drew the parse
 * rather than the text. The counts are self-consistent with each hunk's body.
 *
 * Each hunk's deletion and addition are separated by a line of context, which is
 * the shape git emits when the lines between them are unchanged — and it is what
 * keeps the two of them *unpaired*: the renderer pairs a deletion with the
 * addition that immediately follows it, so a deletion and an addition with a
 * context row between them stay the two independent rows they are. That makes
 * this fixture the panel's plain `del`/`add` case, while the rewrite fixtures
 * below are its paired case.
 */
const TWO_HUNK_DIFF = [
  'diff --git a/a.txt b/a.txt',
  'index 1234567..89abcde 100644',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1,4 +1,4 @@',
  ' context line',
  '-removed line',
  ' unchanged between',
  '+added line',
  '@@ -10,3 +10,3 @@',
  ' tenth line',
  '-old tenth',
  ' still unchanged',
  '+new tenth',
].join('\n')

/** The diff panel's state, with only the fields under test spelled out. */
function diffState(overrides: Partial<GitScmDiffState> = {}): GitScmDiffState {
  return {
    repoId: 'a',
    path: 'a.txt',
    area: 'worktree',
    commit: null,
    commitFiles: [],
    phase: 'ready',
    value: { path: 'a.txt', area: 'worktree', text: TWO_HUNK_DIFF, truncated: false, binary: false },
    error: null,
    ...overrides,
  }
}

/** One changed file of a commit, with only the fields under test spelled out. */
function changedFile(path: string, overrides: Partial<GitCommitFileEntry> = {}): GitCommitFileEntry {
  return { path, status: 'modified', ...overrides }
}

/**
 * Render the panel and return the markup.
 *
 * The element is built through `createElement` rather than by calling the
 * component, because the panel now holds the fold and gap expansion as React
 * state: a direct call would run `useState` outside a renderer and throw. The
 * renderer is what supplies the hooks.
 */
function render(diff: GitScmDiffState, onSelectFile?: (path: string) => void): string {
  return renderToString(createElement(DiffPanel, panelProps(diff, onSelectFile)))
}

/**
 * The panel's returned element tree for one diff state, with the props to render.
 *
 * `createElement(DiffPanel, …)` produces an *unresolved* element: its children do
 * not exist until React renders it, and the panel's own state means its body can
 * only be produced inside a render. A wrapper component calls it exactly as the
 * seat does, so the tree a caller walks is the tree the panel really returned —
 * handlers, component elements and all.
 */
function panelTree(props: DiffPanelProps): ReactElement {
  let captured: ReactElement | undefined
  const Wrapper = (): ReactNode => {
    captured = DiffPanel(props) as ReactElement
    return captured
  }
  renderToString(createElement(Wrapper))
  assert.ok(captured !== undefined, 'the panel must return an element')
  return captured
}

/** The panel's props for one diff state, with only what is under test spelled out. */
function panelProps(diff: GitScmDiffState, onSelectFile?: (path: string) => void): DiffPanelProps {
  return {
    t,
    diff,
    onBack: () => {},
    onSelectFile: onSelectFile ?? undefined,
  }
}

/**
 * The panel's element for one diff state, for walking its tree without rendering.
 *
 * Kept for the callers that only need the element's own props — a component
 * element's props are written by its parent and readable without a render — which
 * is what the selector wiring test reads. Anything that needs the panel's
 * *children* goes through {@link panelTree}, because those exist only after a
 * render.
 */
function element(diff: GitScmDiffState, onSelectFile?: (path: string) => void): ReactElement {
  return createElement(DiffPanel, panelProps(diff, onSelectFile)) as ReactElement
}

/** The selector's props, taken from a diff state the way the panel takes them. */
function selectProps(
  diff: GitScmDiffState,
  onSelectFile?: (path: string) => void,
): CommitFileSelectProps {
  return { t, files: diff.commitFiles, path: diff.path, onSelectFile: onSelectFile ?? undefined }
}

/**
 * Render the selector the way the panel does, which is always closed.
 *
 * Built through `createElement` rather than by calling the component, because the
 * component holds React state: a direct call would run `useState` outside a
 * renderer and throw. The renderer is what supplies the hooks.
 */
function renderSelect(diff: GitScmDiffState, onSelectFile?: (path: string) => void): string {
  return renderToString(createElement(CommitFileSelect, selectProps(diff, onSelectFile)))
}

/** The view props for one diff state, with the list open unless told otherwise. */
function viewProps(
  diff: GitScmDiffState,
  overrides: { open?: boolean; activeIndex?: number; onSelect?: (path: string) => void } = {},
): CommitFileSelectViewProps {
  return {
    t,
    files: diff.commitFiles,
    path: diff.path,
    open: overrides.open ?? true,
    activeIndex: overrides.activeIndex ?? -1,
    containerRef: { current: null },
    onToggle: () => {},
    onSelect: overrides.onSelect ?? (() => {}),
  }
}

/**
 * The selector's markup with its list open.
 *
 * `commitFileSelectView` is the component's own render function, so this is the
 * markup the component draws once the list is open — the one state a server
 * render of the component itself cannot reach.
 */
function openSelectHtml(
  diff: GitScmDiffState,
  overrides: { activeIndex?: number; onSelect?: (path: string) => void } = {},
): string {
  return renderToString(
    commitFileSelectView(viewProps(diff, overrides)) as Parameters<typeof renderToString>[0],
  )
}

/** One drawn row of the open list, as the markup states it. */
interface RenderedOption {
  /** True when the row is the file currently on screen. */
  readonly selected: boolean
  /** The row's accessible name, still escaped. */
  readonly label: string
  /** The row's own class attribute. */
  readonly className: string
}

/**
 * The open list's rows, read out of the markup.
 *
 * Each attribute is extracted on its own rather than matched in one pattern, so a
 * failure names the attribute that differs instead of the whole `<li>`.
 * @param html - the rendered markup.
 * @returns one entry per row that carries `role="option"`.
 */
function optionRows(html: string): readonly RenderedOption[] {
  const out: RenderedOption[] = []
  for (const match of html.matchAll(/<li ([^>]*)>/g)) {
    const attributes = match[1] ?? ''
    if (!attributes.includes('role="option"')) continue
    out.push({
      selected: /aria-selected="true"/.test(attributes),
      label: /aria-label="([^"]*)"/.exec(attributes)?.[1] ?? '',
      className: /class="([^"]*)"/.exec(attributes)?.[1] ?? '',
    })
  }
  return out
}

/**
 * The first element in a tree whose `className` contains a fragment.
 *
 * `renderToString` runs the bodies but mounts nothing, so a handler can only be
 * reached through the element objects the component returned. This walks them.
 * @param node - the tree to search.
 * @param fragment - a substring of the `className` being looked for.
 * @returns the element's props, or `undefined` when nothing matched.
 */
function findByClass(node: ReactNode, fragment: string): Record<string, unknown> | undefined {
  return collectByClass(node, fragment)[0]
}

/**
 * Every element in a tree whose `className` contains a fragment.
 *
 * The selector's rows share one class, so the first match is not enough to reach
 * a particular file's row: the caller needs them all, in draw order.
 * @param node - the tree to search.
 * @param fragment - a substring of the `className` being looked for.
 * @returns the matching elements' props, in tree order.
 */
function collectByClass(node: ReactNode, fragment: string): readonly Record<string, unknown>[] {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) {
    return (node as readonly ReactNode[]).flatMap((child) => collectByClass(child, fragment))
  }
  const element = node as ReactElement & { readonly props?: Record<string, unknown> }
  const props = element.props
  if (props === undefined) return []
  const here =
    typeof props['className'] === 'string' && (props['className'] as string).includes(fragment)
      ? [props]
      : []
  return [...here, ...collectByClass(props['children'] as ReactNode, fragment)]
}

/**
 * The first element in a tree whose `type` is a given component.
 *
 * The selector is a component, so it appears in the panel's element tree as one
 * element whose props the panel wrote — which is what pins that the panel wired
 * the list and the callback through, rather than merely drawing a class.
 * @param node - the tree to search.
 * @param type - the component to look for.
 * @returns the element's props, or `undefined` when nothing matched.
 */
function findByType(node: ReactNode, type: unknown): Record<string, unknown> | undefined {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node as readonly ReactNode[]) {
      const found = findByType(child, type)
      if (found !== undefined) return found
    }
    return undefined
  }
  const element = node as ReactElement & { readonly props?: Record<string, unknown> }
  const props = element.props
  if (props === undefined) return undefined
  if (element.type === type) return props
  return findByType(props['children'] as ReactNode, type)
}

/**
 * The panel's rows, one flat string per row, as `class|old|new|marker|content`.
 *
 * A whole row per string is what makes a failure name the row that differs
 * instead of printing one long markup diff. The cells are read out of the markup
 * by their own class names, so the assertion is about what was rendered rather
 * than about the order the attributes happen to be written in. A row contains no
 * nested `div` — its three cells are `span`s — so the non-greedy match to the
 * next `</div>` ends at the row's own close.
 * @param html - the rendered markup.
 * @returns one string per row element.
 */
/**
 * The panel's rows, one flat string per row, as `class|old|new|marker|content`.
 *
 * A whole row per string is what makes a failure name the row that differs
 * instead of printing one long markup diff. The cells are read out of the markup
 * by their own class names, so the assertion is about what was rendered rather
 * than about the order the attributes happen to be written in. A row contains no
 * nested `div` — its three cells are `span`s — so the non-greedy match to the
 * next `</div>` ends at the row's own close.
 *
 * The content cell's own text is taken with the tags inside it stripped, because
 * the syntax colouring and the intra-line marks both wrap parts of it in spans;
 * what a caller wants from this helper is the text the reader sees.
 * @param html - the rendered markup.
 * @returns one string per row element.
 */
function rows(html: string): readonly string[] {
  const out: string[] = []
  const rowPattern = /<div class="git-scm-diff-line git-scm-diff-line--([a-z]+)">(.*?)<\/div>/g
  for (const match of html.matchAll(rowPattern)) {
    const body = match[2] ?? ''
    const gutter = /<span class="git-scm-diff-gutter">(.*?)<\/span><span class="git-scm-diff-marker">/.exec(body)?.[1] ?? ''
    // The two number cells carry a class of their own so a paired row can band
    // each one with the side it came from; the class is read past rather than
    // required, so this stays about the numbers the reader sees.
    const numbers = [...gutter.matchAll(/<span(?: class="[^"]*")?>([^<]*)<\/span>/g)].map((cell) => cell[1] ?? '')
    const marker = /<span class="git-scm-diff-marker">([^<]*)<\/span>/.exec(body)?.[1] ?? ''
    // Everything after the content cell's opening tag, with the tags inside it
    // removed. The row's own `</div>` is not in `body`, so this ends at the cell.
    const opened = /<span class="git-scm-diff-content[^"]*"[^>]*>/.exec(body)
    const content = opened === null ? '' : stripTags(body.slice(opened.index + opened[0].length))
    out.push(`${match[1] ?? ''}|${numbers[0] ?? ''}|${numbers[1] ?? ''}|${marker}|${content}`)
  }
  return out
}

test('each row kind renders with its own modifier class', () => {
  const html = render(diffState())
  const kinds = rows(html).map((row) => row.split('|')[0])
  assert.ok(kinds.includes('add'), 'an added line renders as an add row')
  assert.ok(kinds.includes('del'), 'a deleted line renders as a del row')
  assert.ok(kinds.includes('context'), 'a context line renders as a context row')
  assert.ok(kinds.includes('hunk'), 'a hunk header renders as a hunk row')
  assert.ok(kinds.includes('meta'), 'a file header renders as a meta row')
  // The classes are on the row element itself, not merely somewhere in the
  // markup: the helper above reads them off the row's own attribute.
  assert.match(html, /class="git-scm-diff-line git-scm-diff-line--add"/)
  assert.match(html, /class="git-scm-diff-line git-scm-diff-line--del"/)
  assert.match(html, /class="git-scm-diff-line git-scm-diff-line--context"/)
})

test('the two line-number cells carry the right side of the change', () => {
  const parsed = rows(render(diffState()))
  const of = (prefix: string): readonly string[] =>
    parsed.filter((row) => row.startsWith(`${prefix}|`))

  // `@@ -1,4 +1,4 @@`: the old cursor starts at 1 and the new one at 1, and each
  // side advances only on the rows that exist on it. The deletion takes old line
  // 2 and the context row between it and the addition advances both cursors, so
  // the addition lands on new line 3. The deletion and the addition are unpaired
  // — a context row separates them, which is what git emits for two independent
  // changes rather than one rewritten line — so each keeps its own kind.
  assert.deepEqual(
    of('context'),
    [
      'context|1|1| |context line',
      'context|3|2| |unchanged between',
      'context|10|10| |tenth line',
      'context|12|11| |still unchanged',
    ],
    'a context line has a number on both sides, and the marker is a space',
  )
  assert.deepEqual(
    of('del'),
    ['del|2||-|removed line', 'del|11||-|old tenth'],
    'a deleted line has an old-side number and an empty new-side cell',
  )
  assert.deepEqual(
    of('add'),
    ['add||3|+|added line', 'add||12|+|new tenth'],
    'an added line has a new-side number and an empty old-side cell',
  )
})

test('the second hunk renumbers from its own header', () => {
  const parsed = rows(render(diffState()))
  assert.ok(
    parsed.includes('hunk|10|10||@@ -10,3 +10,3 @@'),
    'the second hunk header renders its own numbers, not a continuation of the first',
  )
})

test('the marker column distinguishes the three content kinds', () => {
  const parsed = rows(render(diffState()))
  assert.ok(parsed.some((row) => row.startsWith('add|') && row.includes('|+|')))
  assert.ok(parsed.some((row) => row.startsWith('del|') && row.includes('|-|')))
  assert.ok(
    parsed.some((row) => row.startsWith('context|') && row.includes('| |')),
    'a context row renders a space so its content starts where the others do',
  )
})

test('a hunk header renders as a hunk row carrying the whole @@ line', () => {
  const parsed = rows(render(diffState()))
  const hunk = parsed.filter((row) => row.startsWith('hunk|'))
  assert.deepEqual(
    hunk,
    ['hunk|1|1||@@ -1,4 +1,4 @@', 'hunk|10|10||@@ -10,3 +10,3 @@'],
    'a hunk header is drawn with its text and no marker character',
  )
})

test('the file headers render as meta rows', () => {
  const parsed = rows(render(diffState())).filter((row) => row.startsWith('meta|'))
  assert.deepEqual(
    parsed.map((row) => row.split('|').slice(4).join('|')),
    ['diff --git a/a.txt b/a.txt', 'index 1234567..89abcde 100644', '--- a/a.txt', '+++ b/a.txt'],
    'the structural lines are drawn as meta, whole and unmarked',
  )
})

test('row text is the line content without its marker character', () => {
  const html = render(diffState())
  assert.ok(html.includes('>added line<'), 'the added line has no leading + in its content')
  assert.ok(html.includes('>removed line<'), 'the deleted line has no leading - in its content')
  assert.ok(html.includes('>context line<'), 'the context line has no leading space in its content')
  assert.ok(!html.includes('>+added line<'), 'the marker is not duplicated into the content')
})

test('a binary file renders the notice and no rows at all', () => {
  const html = render(
    diffState({
      value: { path: 'a.bin', area: 'worktree', text: '', truncated: false, binary: true },
    }),
  )
  assert.ok(html.includes('diff.binary'), 'the binary notice is what a binary file shows')
  assert.ok(!html.includes('git-scm-diff-lines'), 'a binary file has no line structure to draw')
  assert.ok(!html.includes('git-scm-diff-line '), 'and no rows either')
})

test('an empty diff renders the notice and no rows', () => {
  const html = render(
    diffState({
      value: { path: 'a.txt', area: 'worktree', text: '', truncated: false, binary: false },
    }),
  )
  assert.ok(html.includes('diff.empty'), 'an empty body is reported as no textual difference')
  assert.ok(!html.includes('git-scm-diff-lines'), 'and there is no line structure to draw')
})

test('a truncated diff renders its notice alongside the rows it did get', () => {
  const html = render(
    diffState({
      value: { path: 'a.txt', area: 'worktree', text: TWO_HUNK_DIFF, truncated: true, binary: false },
    }),
  )
  assert.ok(html.includes('diff.truncated'), 'the clipping is stated')
  assert.ok(html.includes('git-scm-diff-lines'), 'and what did arrive is still drawn')
})

test('a failed read renders the error notice instead of a body', () => {
  const html = render(
    diffState({
      phase: 'failed',
      value: null,
      error: new GitScmClientError({ kind: 'failure', code: 'git-scm/timeout', message: 'took too long' }),
    }),
  )
  assert.ok(html.includes('git-scm-notice'), 'the failure is reported in the body')
  assert.ok(!html.includes('git-scm-diff-lines'), 'there is nothing to draw for a read that failed')
  // A failed panel still names the commit it was asked for, which is what the
  // header reads; the path text stays a plain span, since the file list may not
  // have been read at all.
  assert.ok(html.includes('a.txt'))
})

/** A commit diff of three files, showing the middle one. */
function commitDiff(overrides: Partial<GitScmDiffState> = {}): GitScmDiffState {
  return diffState({
    path: 'src/b.ts',
    area: null,
    commit: 'c1',
    commitFiles: [
      changedFile('src/a.ts'),
      changedFile('src/b.ts', { status: 'added' }),
      changedFile('src/c.ts', { status: 'deleted' }),
    ],
    value: { commit: 'c1', path: 'src/b.ts', text: TWO_HUNK_DIFF, truncated: false, binary: false },
    ...overrides,
  })
}

test('a commit diff renders the file selector with one row per changed file', () => {
  const html = render(commitDiff(), () => {})
  assert.ok(html.includes('class="git-scm-diff-file"'), 'the commit diff offers a file selector')
  assert.ok(html.includes('aria-label="diff.fileSelect"'), 'named by the new locale key')
  // The trigger is a listbox popup, shut until it is opened, and it names the file
  // on screen rather than a generic caption.
  assert.match(html, /aria-haspopup="listbox"/, 'the trigger states what it opens')
  assert.match(html, /aria-expanded="false"/, 'the list starts closed')
  assert.ok(html.includes('>A src/b.ts<'), 'the trigger names the file on screen')

  // The rows live in the list, which one server render of the component cannot
  // open — see the module doc. Rendering the component's own render function with
  // the list open shows exactly the rows it would draw then.
  const open = openSelectHtml(commitDiff())
  assert.equal((open.match(/role="option"/g) ?? []).length, 3, 'one row per changed file')
  // The row text is the status letter and the full path, which is what tells two
  // files of the same commit apart at a glance.
  assert.ok(open.includes('>M src/a.ts<'), 'a row states the letter and the full path')
  assert.ok(open.includes('>A src/b.ts<'))
  assert.ok(open.includes('>D src/c.ts<'))
  // The path is not also printed beside the selector: the selected row already
  // states it.
  assert.ok(!html.includes('git-scm-diff-path'), 'the path text is replaced, not duplicated')
})

test('exactly the file on screen is the selected row', () => {
  const options = optionRows(openSelectHtml(commitDiff()))
  assert.deepEqual(
    options.map((option) => option.selected),
    [false, true, false],
    'only the current file is marked selected',
  )
  // A drawn listbox states the selection as an attribute rather than as a
  // `selected` marker the browser derives, so the one selected row is also the one
  // the header names — not merely a row that happens to be first.
  assert.ok(
    options[1]?.label.includes('src/b.ts'),
    'the selected row is the path the header shows',
  )
})

test('a commit diff with no cached file list falls back to the path text', () => {
  const html = render(
    diffState({
      commit: 'c1',
      area: null,
      commitFiles: [],
      value: { commit: 'c1', path: 'a.txt', text: TWO_HUNK_DIFF, truncated: false, binary: false },
    }),
  )
  assert.ok(!html.includes('git-scm-diff-file'), 'an empty list offers nothing to select')
  assert.ok(html.includes('git-scm-diff-path'), 'so the path is shown as text instead')
})

test('a row states the line counts when the file has them', () => {
  const html = openSelectHtml(
    diffState({
      path: 'src/a.ts',
      area: null,
      commit: 'c1',
      commitFiles: [
        changedFile('src/a.ts', { additions: 12, deletions: 3 }),
        changedFile('src/b.ts', { status: 'added', additions: 4, deletions: 0 }),
      ],
      value: { commit: 'c1', path: 'src/a.ts', text: TWO_HUNK_DIFF, truncated: false, binary: false },
    }),
  )
  // Each count is its own span so the two halves can be coloured separately: the
  // native option this replaced could hold text and nothing else.
  assert.ok(
    html.includes('<span class="git-scm-file-counts-add">+12</span>'),
    'the addition count is drawn in its own span',
  )
  assert.ok(
    html.includes('<span class="git-scm-file-counts-del">−3</span>'),
    'the deletion count is drawn in its own span',
  )
  assert.ok(html.includes('+4'), 'a zero deletion count is still stated')
  assert.ok(html.includes('−0'), 'a zero is drawn rather than dropped')
  // U+2212 MINUS SIGN, not the ASCII hyphen: a hyphen is narrower than a plus and
  // the two counts would then not line up in the column the counts form.
  assert.ok(html.includes('−3'), 'the minus is U+2212')
  assert.ok(!html.includes('+12 -3'), 'the ASCII hyphen is never used for a count')
  // The pair sits in one container, which is what carries the right-alignment;
  // two loose spans could not be pushed to the row's edge as one block.
  assert.match(
    html,
    /<span class="git-scm-file-option-counts"><span class="git-scm-file-counts-add">\+12<\/span><span class="git-scm-file-counts-del">−3<\/span><\/span>/,
    'both counts share the one container that is pushed to the row edge',
  )
})

test('a row for a file with no counts carries no count container at all', () => {
  // A binary body: git reports both counts as `-`, so the entry carries neither
  // field. `+0 −0` would claim the file did not change, which is a lie — and an
  // empty container would still take the row's gap and shift the path.
  const html = openSelectHtml(
    diffState({
      path: 'src/a.bin',
      area: null,
      commit: 'c1',
      commitFiles: [
        changedFile('src/a.bin', { additions: 12, deletions: 3 }),
        changedFile('src/b.bin'),
        changedFile('src/c.bin', { additions: 7 }),
      ],
      value: { commit: 'c1', path: 'src/a.bin', text: TWO_HUNK_DIFF, truncated: false, binary: false },
    }),
  )
  assert.equal(
    (html.match(/git-scm-file-option-counts/g) ?? []).length,
    1,
    'only the file with a full pair gets a count container',
  )
  assert.ok(html.includes('>M src/b.bin<'), 'a file with neither count states only its letter and path')
  // Half a pair is malformed input, not a count: the same "nothing known" answer
  // applies, so the row must not invent the missing zero.
  assert.ok(html.includes('>M src/c.bin<'), 'a file with only one count states only its letter and path')
  assert.ok(!html.includes('+7'), 'no count is drawn from half a pair')
})

test('a pure rename states a real +0 −0 rather than nothing', () => {
  // `0`/`0` is a count, not an absence: the rename moved a file without changing
  // a line, and saying so is both honest and useful. Only a pair that is not there
  // at all answers "no counts known".
  const html = openSelectHtml(
    diffState({
      path: 'src/b.ts',
      area: null,
      commit: 'c1',
      commitFiles: [changedFile('src/b.ts', { status: 'renamed', additions: 0, deletions: 0 })],
      value: { commit: 'c1', path: 'src/b.ts', text: TWO_HUNK_DIFF, truncated: false, binary: false },
    }),
  )
  assert.match(
    html,
    /<span class="git-scm-file-option-counts"><span class="git-scm-file-counts-add">\+0<\/span><span class="git-scm-file-counts-del">−0<\/span><\/span>/,
    'a rename with no line change draws the zero pair, not an absent one',
  )
})

test('the counts change nothing about the control itself', () => {
  // The counts are spans inside a row and nothing else: the selector's own
  // identity — its class, its accessible name, its rows and the selected one — is
  // what the assertions above pin, and this states that the counts did not move
  // any of it.
  const diff = diffState({
    path: 'src/b.ts',
    area: null,
    commit: 'c1',
    commitFiles: [
      changedFile('src/a.ts', { additions: 1, deletions: 1 }),
      changedFile('src/b.ts', { status: 'added', additions: 2, deletions: 2 }),
    ],
    value: { commit: 'c1', path: 'src/b.ts', text: TWO_HUNK_DIFF, truncated: false, binary: false },
  })
  const open = openSelectHtml(diff)
  assert.equal((open.match(/role="option"/g) ?? []).length, 2, 'still one row per changed file')
  assert.match(open, /aria-label="diff.fileSelect"/)
  assert.deepEqual(
    optionRows(open).map((option) => option.selected),
    [false, true],
    'the counts did not move the selection off the file on screen',
  )
})

test('a working-tree diff shows the path text and no selector', () => {
  const html = render(
    diffState({
      commit: null,
      area: 'staged',
      // Even with a file list present in the state, a working-tree diff belongs to
      // no commit and so has no siblings to switch between.
      commitFiles: [changedFile('src/a.ts')],
    }),
  )
  assert.ok(!html.includes('git-scm-diff-file'), 'a working-tree diff offers no selector')
  assert.ok(html.includes('git-scm-diff-path'), 'it names its path as text')
  assert.ok(html.includes('>a.txt<'), 'and the text is the path itself')
})

test('the panel hands the selector the commit list and its own callback', () => {
  // The class name alone would only prove a class was written; this walks the
  // panel's element tree to the component element and reads the props the panel
  // gave it, so a selector wired to the wrong list or to no callback fails here.
  const onSelectFile = (): void => {}
  const diff = commitDiff()
  const props = findByType(panelTree(panelProps(diff, onSelectFile)), CommitFileSelect)
  assert.ok(props, 'the panel draws the selector as a component element')
  assert.equal(props['path'], 'src/b.ts', 'the selector is told which file is on screen')
  assert.deepEqual(
    (props['files'] as readonly GitCommitFileEntry[]).map((entry) => entry.path),
    ['src/a.ts', 'src/b.ts', 'src/c.ts'],
    'the selector is handed the commit\'s own file list',
  )
  assert.equal(props['onSelectFile'], onSelectFile, 'and the panel\'s own callback')
})

test('choosing a row hands the chosen path to the panel', () => {
  const chosen: string[] = []
  const diff = commitDiff()

  // What the markup pins: each row's button carries a handler, and that handler
  // reaches the path that row stands for. `renderToString` mounts nothing, so the
  // handler is called through the element the component itself built.
  const open = commitFileSelectView(viewProps(diff, { onSelect: (path) => chosen.push(path) }))
  const buttons = collectByClass(open, 'git-scm-file-option-button')
  assert.equal(buttons.length, 3, 'one activatable button per row')
  const clickThird = buttons[2]?.['onClick'] as (() => void) | undefined
  assert.equal(typeof clickThird, 'function', 'a row carries a click handler')
  clickThird?.()
  assert.deepEqual(chosen, ['src/c.ts'], 'the row hands over the path it stands for')

  // What the component pins: the state machine plus the callback is what the
  // component's own handler runs, and a choice closes the list.
  const files = diff.commitFiles
  const before = { open: true, activeIndex: 2, path: 'src/b.ts' }
  const after = commitFileSelectDispatch(before, { kind: 'pick', path: 'src/c.ts' }, files, (path) => {
    chosen.push(path)
  })
  assert.deepEqual(chosen, ['src/c.ts', 'src/c.ts'], 'the panel is handed the chosen path')
  assert.equal(after.open, false, 'choosing closes the list')
  assert.equal(after.activeIndex, -1, 'and drops the highlight with it')
})

test('a selector with no handler is inert rather than throwing', () => {
  // The panel's `onSelectFile` is optional, so a state with a file list but no
  // callback must still render — and a choice must be a no-op rather than a crash.
  const diff = commitDiff()
  const html = renderSelect(diff)
  assert.ok(html.includes('git-scm-diff-file'), 'the selector is drawn from the file list alone')
  assert.match(html, /aria-expanded="false"/, 'and starts closed with nobody to tell')

  // Both halves of the interaction: opening, and picking a row out of the open
  // list. Neither may throw without a callback.
  assert.doesNotThrow(() => {
    commitFileSelectDispatch(closedCommitFileSelectState(diff.path), { kind: 'toggle' }, diff.commitFiles, undefined)
  })
  assert.doesNotThrow(() => {
    commitFileSelectDispatch({ open: true, activeIndex: 1, path: diff.path }, { kind: 'pick', path: 'src/c.ts' }, diff.commitFiles, undefined)
  })
  assert.doesNotThrow(() => {
    openSelectHtml(diff)
  })
})

test('the trigger reports whether the list is open', () => {
  const diff = commitDiff()
  assert.match(
    renderSelect(diff),
    /aria-expanded="false"/,
    'a shut list says so on the control that opens it',
  )
  assert.match(
    openSelectHtml(diff),
    /aria-expanded="true"/,
    'and an open one says that, so the state is not merely visual',
  )
  // The trigger is the popup's own control: `aria-haspopup` names what it opens
  // and the accessible name is the same in both states, so a screen reader reads
  // one control rather than two.
  assert.match(openSelectHtml(diff), /aria-haspopup="listbox"/)
  assert.match(openSelectHtml(diff), /aria-label="diff.fileSelect"/)
})

test('a row is named by its status, its path and its counts', () => {
  const html = openSelectHtml(
    diffState({
      path: 'src/a.ts',
      area: null,
      commit: 'c1',
      commitFiles: [
        changedFile('src/a.ts', { additions: 12, deletions: 3 }),
        changedFile('src/b.bin'),
      ],
      value: { commit: 'c1', path: 'src/a.ts', text: TWO_HUNK_DIFF, truncated: false, binary: false },
    }),
  )
  const labels = optionRows(html).map((option) => option.label)
  // The counts are two separate spans, so a name read off the row's children would
  // arrive as `+12−3` with no separator; the row states its own name instead.
  assert.equal(
    labels[0],
    escaped(t('diff.fileOption', { status: 'M', path: 'src/a.ts', additions: 12, deletions: 3 })),
    'a counted row states its status, path, additions and deletions',
  )
  assert.equal(
    labels[1],
    escaped(t('diff.fileOptionPlain', { status: 'M', path: 'src/b.bin' })),
    'a row with no counts uses the plain key rather than inventing a zero pair',
  )
})

test('the keyboard moves the highlight and activates it', () => {
  const files = [
    changedFile('src/a.ts'),
    changedFile('src/b.ts', { status: 'added' }),
    changedFile('src/c.ts', { status: 'deleted' }),
  ]
  const shut = closedCommitFileSelectState('src/b.ts')
  assert.equal(shut.open, false, 'a freshly built selector is shut')

  // Opening lands on the file already on screen, the way a native select opens on
  // its current value: the first Down then reaches the neighbour rather than
  // skipping the row the user is looking at.
  const opened = commitFileSelectStep(shut, { kind: 'toggle' }, files)
  assert.deepEqual(
    { open: opened.state.open, activeIndex: opened.state.activeIndex },
    { open: true, activeIndex: 1 },
    'opening highlights the current file',
  )
  assert.equal(opened.chosen, null, 'opening chooses nothing')

  const down = commitFileSelectStep(opened.state, { kind: 'key', key: 'ArrowDown' }, files)
  assert.equal(down.state.activeIndex, 2, 'Down moves the highlight down one row')
  // Wrapping is what makes a short list navigable: one more Down from the last row
  // reaches the first again rather than stopping.
  const wrapped = commitFileSelectStep(down.state, { kind: 'key', key: 'ArrowDown' }, files)
  assert.equal(wrapped.state.activeIndex, 0, 'Down wraps past the last row')
  const up = commitFileSelectStep(wrapped.state, { kind: 'key', key: 'ArrowUp' }, files)
  assert.equal(up.state.activeIndex, 2, 'Up wraps back past the first row')

  const entered = commitFileSelectStep(up.state, { kind: 'key', key: 'Enter' }, files)
  assert.equal(entered.chosen, 'src/c.ts', 'Enter chooses the highlighted row')
  assert.equal(entered.state.open, false, 'and closes the list')

  const spaced = commitFileSelectStep(opened.state, { kind: 'key', key: ' ' }, files)
  assert.equal(spaced.chosen, 'src/b.ts', 'Space chooses the highlighted row too')

  // With no row highlighted — an empty list — Enter chooses nothing rather than
  // guessing a row.
  const empty = commitFileSelectStep({ open: true, activeIndex: -1, path: 'a.txt' }, { kind: 'key', key: 'Enter' }, [])
  assert.equal(empty.chosen, null, 'Enter with nothing highlighted chooses nothing')
  assert.equal(empty.state.open, true, 'and leaves the list as it was')

  // A key the list does not own changes nothing, so typing cannot silently move
  // the highlight off the row the user is on.
  const other = commitFileSelectStep(opened.state, { kind: 'key', key: 'Tab' }, files)
  assert.deepEqual(other.state, opened.state, 'an unclaimed key leaves the state alone')
  assert.equal(other.chosen, null)
})

test('the keyboard is inert while the list is shut', () => {
  const files = [changedFile('src/a.ts'), changedFile('src/b.ts')]
  const shut = closedCommitFileSelectState('src/a.ts')
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', ' ']) {
    const outcome = commitFileSelectStep(shut, { kind: 'key', key }, files)
    assert.equal(outcome.state.open, false, `${key} must not open the list`)
    assert.equal(outcome.chosen, null, `${key} must not choose while the list is shut`)
  }
})

test('Escape closes the list without choosing', () => {
  const files = [changedFile('src/a.ts'), changedFile('src/b.ts')]
  const outcome = commitFileSelectStep({ open: true, activeIndex: 1, path: 'src/b.ts' }, { kind: 'key', key: 'Escape' }, files)
  assert.equal(outcome.state.open, false, 'Escape shuts the list')
  assert.equal(outcome.state.activeIndex, -1, 'and clears the highlight')
  assert.equal(outcome.chosen, null, 'dismissing is not a choice')

  // An outside press is the same dismissal: the listener the component installs
  // while the list is open runs exactly this action.
  const pressed = commitFileSelectStep({ open: true, activeIndex: 0, path: 'src/a.ts' }, { kind: 'close' }, files)
  assert.equal(pressed.state.open, false, 'an outside press shuts the list too')
  assert.equal(pressed.chosen, null)
})

test('the highlighted row is marked in the markup', () => {
  // The focus stays on the trigger while the list is open, so the row the keyboard
  // is on cannot be marked by `:focus`: it is marked by a class instead.
  const options = optionRows(openSelectHtml(commitDiff(), { activeIndex: 2 }))
  assert.deepEqual(
    options.map((option) => option.className.includes('git-scm-file-option--active')),
    [false, false, true],
    'exactly the highlighted row carries the active class',
  )
})

test('switching files closes the list', () => {
  const open = { open: true, activeIndex: 2, path: 'src/a.ts' }
  const switched = commitFileSelectFollow(open, 'src/c.ts')
  assert.equal(switched.open, false, 'a list opened for one file does not survive a switch')
  assert.equal(switched.activeIndex, -1, 'and its highlight goes with it')
  assert.equal(switched.path, 'src/c.ts', 'the state follows the path it was given')

  // The component runs this on every `path` change, so a panel that switched files
  // underneath an open list cannot leave rows offering the previous file's
  // siblings while the header names a different one.
  const same = commitFileSelectFollow(open, 'src/a.ts')
  assert.equal(same, open, 'an unchanged path returns the very same state, so nothing re-renders')
  // The store hands the panel a fresh file array on every republish, so the follow
  // step is deliberately blind to the list: an open list must survive a refresh the
  // user did not ask for.
  const republished = commitFileSelectFollow(open, 'src/a.ts')
  assert.equal(republished.open, true, 'a republished file list leaves the open list alone')

  // Toggling twice is a round trip back to shut, which is what makes the trigger
  // an on/off control rather than an open-only one.
  const files = [changedFile('src/a.ts'), changedFile('src/b.ts'), changedFile('src/c.ts')]
  const reopened = commitFileSelectStep(switched, { kind: 'toggle' }, files)
  assert.equal(reopened.state.open, true, 'the trigger opens a shut list')
  const reclosed = commitFileSelectStep(reopened.state, { kind: 'toggle' }, files)
  assert.equal(reclosed.state.open, false, 'and shuts an open one')
})

// ── the render pass: pairing, intra-line marks, colouring, folding, gaps ─────
//
// Everything below is drawn from the same rows the assertions above read, so the
// helpers are shared. Each case names what it is that the reader would notice if
// the render were wrong, rather than only that a class appeared: the changed
// *characters*, the *number* a revealed gap line carries, the *text* a folded row
// keeps in its tooltip.

/** A diff of one `.ts` file whose single edit rewrites one line. */
const REWRITE_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1234567..89abcde 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  '-const total = count + 1;',
  '+const total = count + 2;',
  ' export default total;',
].join('\n')

/** A diff of a path whose extension no language is known for. */
const UNKNOWN_LANG_DIFF = REWRITE_DIFF.replaceAll('src/a.ts', 'src/a.xyz')

/** A diff with two hunks far apart, so there is a stretch git omitted. */
const TWO_HUNK_TS_DIFF = [
  'diff --git a/src/b.ts b/src/b.ts',
  'index 1234567..89abcde 100644',
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -1,3 +1,3 @@',
  ' const first = 1;',
  '-const second = 2;',
  '+const second = 3;',
  ' const third = 3;',
  '@@ -40,3 +40,3 @@',
  ' const fortieth = 40;',
  '-const last = 1;',
  '+const last = 2;',
].join('\n')

/** A line longer than the fold threshold, and one that is not. */
const LONG_LINE = `const wide = "${'w'.repeat(200)}";`
const SHORT_LINE = 'const narrow = 1;'

/** A diff whose one added line is longer than the fold threshold. */
const LONG_LINE_DIFF = [
  'diff --git a/src/long.ts b/src/long.ts',
  'index 1234567..89abcde 100644',
  '--- a/src/long.ts',
  '+++ b/src/long.ts',
  '@@ -1,2 +1,3 @@',
  ' const head = 0;',
  `+${LONG_LINE}`,
  ' const tail = 1;',
].join('\n')

/** Replace the diff's text, keeping everything else about the state. */
function withText(text: string, path = 'src/a.ts'): GitScmDiffState {
  return diffState({
    path,
    value: { path, area: 'worktree', text, truncated: false, binary: false },
  })
}

/** The `mod` rows of the markup, in draw order, as their text and classes. */
function modRows(html: string): readonly { readonly className: string; readonly text: string }[] {
  const out: { className: string; text: string }[] = []
  for (const match of html.matchAll(/<div class="git-scm-diff-line git-scm-diff-line--(mod|add)">(.*?)<\/div><\/div>/g)) {
    const body = match[2] ?? ''
    // Only the rows that carry an inline mark are the pair's halves; a plain add
    // row elsewhere in the same body has no such span.
    if (!body.includes('git-scm-diff-inline-change') && !body.includes('git-scm-diff-content--add')) continue
    out.push({ className: match[1] ?? '', text: stripTags(body) })
  }
  return out
}

/** One markup fragment with every tag removed, so its text can be compared. */
function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

test('a rewritten line pairs into a mod row and its added half', () => {
  // git reports the edit as one deletion and one addition; the pairing is what
  // lets the panel say "this line changed" rather than "a line went, another
  // came". The render is where that shows: the deleted half takes the `mod`
  // class and the `!` marker, and the added half beside it keeps `add` and `+`,
  // which is what gives the two rows the deleted and added bands respectively.
  const html = render(withText(REWRITE_DIFF))
  assert.match(html, /class="git-scm-diff-line git-scm-diff-line--mod"/, 'the deleted half is a mod row')
  assert.match(
    html,
    /<div class="git-scm-diff-line git-scm-diff-line--mod">.*?<span class="git-scm-diff-marker">!<\/span>/s,
    'and it says so in the marker column',
  )
  assert.ok(
    !html.includes('git-scm-diff-line--del'),
    'the deleted half is no longer drawn as an unpaired deletion',
  )
  // The added half is still an `add` row: it IS the added line, and the class is
  // what supplies its band and its marker colour.
  assert.match(
    html,
    /<div class="git-scm-diff-line git-scm-diff-line--add"><span class="git-scm-diff-gutter"><span class="git-scm-diff-line-number--del"><\/span><span class="git-scm-diff-line-number--add">1<\/span>/,
    'the added half keeps its own class and its own new-side number',
  )
})

test('the changed substring inside a rewritten pair is marked, and only it', () => {
  // The whole point of the intra-line diff: a one-character edit must be visible
  // as a one-character edit. `const total = count + 1;` becomes `... + 2;`, so the
  // changed run is exactly `1` on the old side and `2` on the new one — asserted
  // as text rather than as a count of spans, because a highlight over the wrong
  // run is the failure this is looking for.
  const html = render(withText(REWRITE_DIFF))
  const marked = [...html.matchAll(/<span class="git-scm-diff-inline-change">(.*?)<\/span>/g)].map((match) =>
    stripTags(match[1] ?? ''),
  )
  assert.deepEqual(marked, ['1', '2'], 'the old side marks 1 and the new side marks 2')
  // The unchanged parts are still there and still outside the mark. Read as one
  // string per half, because the syntax colouring has split the head into spans of
  // its own and the point here is the text rather than the markup.
  const parsed = rows(render(withText(REWRITE_DIFF)))
  // The two halves, as `class|old|new|marker|text`, read out of the real markup:
  // the deleted half takes the `mod` class and the `!` marker, the added half keeps
  // `add` and `+`, and each carries the number of its own side only.
  assert.deepEqual(
    parsed.slice(-3),
    [
      'mod|1||!|const total = count + 1;',
      'add||1|+|const total = count + 2;',
      'context|2|2| |export default total;',
    ],
    'the pair is two adjacent rows and the context line after it is untouched',
  )
})

test('an unpaired surplus line keeps its own kind and gains no highlight', () => {
  // A run that genuinely shrank has lines that were only removed; pairing them
  // against nothing would claim a correspondence that does not exist, so they
  // stay `del` rows with plain text. Three deletions and one addition overlap on
  // exactly one row — the first — and the two surplus deletions sit between it and
  // its added half, which is the shape the pairing leaves behind.
  const text = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1234567..89abcde 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,4 +1,2 @@',
    '-const one = 1;',
    '-const two = 2;',
    '-const three = 3;',
    '+const one = 4;',
    ' export default one;',
  ].join('\n')
  const html = render(withText(text))
  assert.equal(
    (html.match(/git-scm-diff-line--mod"/g) ?? []).length,
    1,
    'only the deleted half of the one pair takes the mod class',
  )
  assert.equal(
    (html.match(/git-scm-diff-line--add"/g) ?? []).length,
    1,
    'and its added half keeps the add class',
  )
  assert.equal(
    (html.match(/git-scm-diff-line--del"/g) ?? []).length,
    2,
    'the two surplus deletions keep their own kind',
  )
  const parsed = rows(html)
  assert.deepEqual(
    parsed.slice(-5),
    [
      'mod|1||!|const one = 1;',
      'del|2||-|const two = 2;',
      'del|3||-|const three = 3;',
      'add||1|+|const one = 4;',
      'context|4|2| |export default one;',
    ],
    'the pair is drawn first and last around the surplus deletions, in file order',
  )
  // One mark per side of the one pair, and nothing else: the surplus rows carry no
  // highlight, because there is no line to compare them against.
  assert.equal(
    (html.match(/git-scm-diff-inline-change/g) ?? []).length,
    2,
    'the pair contributes one mark per side and the surplus rows contribute none',
  )
  assert.deepEqual(
    [...html.matchAll(/<span class="git-scm-diff-inline-change">(.*?)<\/span>/g)].map((match) =>
      stripTags(match[1] ?? ''),
    ),
    ['1', '4'],
    'and the marks name the characters that changed',
  )
})

test('a known file type is coloured and an unknown one is not', () => {
  // `langOfPath` answers a language for `.ts` and nothing for `.xyz`, and the
  // renderer's rule is the tokenizer's own: a known language colours its comments,
  // strings, numbers and keywords, an unknown one draws the line plain.
  const known = render(withText(REWRITE_DIFF, 'src/a.ts'))
  assert.ok(known.includes('git-scm-tok-keyword'), 'a .ts file colours its keywords')
  assert.ok(known.includes('git-scm-tok-number'), 'and its numbers')

  const unknown = render(withText(UNKNOWN_LANG_DIFF, 'src/a.xyz'))
  assert.ok(!unknown.includes('git-scm-tok-'), 'an unknown extension colours nothing at all')
  // The text is still drawn, uncoloured — the absence is of colour, not of content.
  // It arrives as one plain text node per run, so the pairing's own split is still
  // visible while the tokenizer's is not: that is what "no colouring" means.
  assert.ok(unknown.includes('const total = count + '), 'the line is still drawn in full')
  assert.ok(unknown.includes('git-scm-diff-inline-change'), 'and the pair is still paired and marked')
})

test('the intra-line mark and the syntax colouring are both applied to one row', () => {
  // The two features overlap on a rewritten line, which is the common case: an
  // edit inside a line of code. The mark is the outer element and the tokens are
  // inside it, so the changed characters keep their syntax colour and the mark
  // still says which characters changed.
  const html = render(withText(REWRITE_DIFF))
  const marked = /<span class="git-scm-diff-inline-change">(.*?)<\/span><\/span>/.exec(html)?.[1] ?? ''
  assert.ok(marked !== '', 'the changed run is marked')
  assert.match(marked, /git-scm-tok-number/, 'and the mark contains the tokenized text, not bare text')
  assert.match(
    html,
    /<span class="git-scm-diff-inline-change">\s*<span class="git-scm-tok-number">2<\/span>/,
    'the new side marks the changed digit and colours it as a number',
  )
})

test('a long line folds to one row and keeps its whole text in the tooltip', () => {
  const html = render(withText(LONG_LINE_DIFF, 'src/long.ts'))
  assert.ok(html.includes('git-scm-diff-fold'), 'the over-long line is folded')
  // The fold is a truncation, not a wrap: what is drawn stops at the threshold and
  // the rest is behind the ellipsis span.
  assert.ok(
    !html.includes(LONG_LINE),
    'the whole line is not in the body, so the fold really did shorten the row',
  )
  assert.ok(
    html.includes(`title="${LONG_LINE.replace(/"/g, '&quot;')}"`),
    'the full text is recoverable from the row title',
  )
  // The short context lines beside it are not folded, so the threshold is what
  // decides rather than the presence of a long line somewhere in the body.
  assert.match(html, /<span class="git-scm-diff-content">\s*<span class="git-scm-tok-keyword">const<\/span> head = <span class="git-scm-tok-number">0<\/span>;<\/span>/, 'a short line is drawn whole')
})

test('the fold threshold is measured on the text, without the marker', () => {
  // A line exactly at the threshold is not folded and one past it is. The marker
  // character is stripped by the parser, so it must not push a line over.
  const at = `const a = "${'z'.repeat(LONG_LINE_THRESHOLD - 13)}";`
  assert.equal(at.length, LONG_LINE_THRESHOLD, 'the fixture really is exactly at the threshold')
  const build = (line: string): string =>
    [
      'diff --git a/src/long.ts b/src/long.ts',
      'index 1234567..89abcde 100644',
      '--- a/src/long.ts',
      '+++ b/src/long.ts',
      '@@ -1,1 +1,2 @@',
      ' const head = 0;',
      `+${line}`,
    ].join('\n')
  assert.ok(
    !render(withText(build(at), 'src/long.ts')).includes('git-scm-diff-fold'),
    'a line exactly at the threshold is drawn whole',
  )
  assert.ok(
    render(withText(build(`${at}x`), 'src/long.ts')).includes('git-scm-diff-fold'),
    'one character past it is folded',
  )
})

test('a long line inside a rewritten pair folds too', () => {
  // The case the feature exists for: a one-character edit inside a long line. The
  // pair is drawn as two rows, and each of them folds on its own click — the
  // changed run is entirely inside the visible head here, so the mark survives the
  // fold and the ellipsis is appended after it.
  const text = [
    'diff --git a/src/long.ts b/src/long.ts',
    'index 1234567..89abcde 100644',
    '--- a/src/long.ts',
    '+++ b/src/long.ts',
    '@@ -1,1 +1,1 @@',
    `-const wide = "${'w'.repeat(30)}";`,
    `+const wide = "${'w'.repeat(30)}!";`,
  ].join('\n')
  const html = render(withText(text, 'src/long.ts'))
  assert.match(html, /git-scm-diff-line--mod/, 'the pair is still a pair')
  // The fixture's two lines are short, so neither folds — the assertion that both
  // halves share the threshold rule is below, with a long fixture.
  assert.ok(!html.includes('git-scm-diff-fold'), 'a short pair does not fold')

  const long = [
    'diff --git a/src/long.ts b/src/long.ts',
    'index 1234567..89abcde 100644',
    '--- a/src/long.ts',
    '+++ b/src/long.ts',
    '@@ -1,1 +1,1 @@',
    `-const wide = "${'w'.repeat(200)}";`,
    `+const wide = "${'w'.repeat(200)}!";`,
  ].join('\n')
  const folded = render(withText(long, 'src/long.ts'))
  assert.equal(
    (folded.match(/git-scm-diff-fold/g) ?? []).length,
    2,
    'both halves of the pair fold, because both are over the threshold',
  )
  // The change is past the fold on both sides, so the mark is not drawn — what the
  // fold draws is the visible head plus the ellipsis, and the whole line is still
  // recoverable from the row's title.
  assert.match(
    folded,
    /git-scm-diff-content" title="[\s\S]*?<span class="git-scm-diff-fold">…<\/span>/,
    'the deleted half folds after its visible head',
  )
  assert.ok(
    folded.includes(`title="const wide = &quot;${'w'.repeat(200)}&quot;;"`),
    'and the whole deleted line is in the title',
  )
})

/** The two-hunk diff's own gap, as `hunkGaps` derives it from the fixture. */
const FIXTURE_GAP = { oldStart: 4, newStart: 4, count: 36 }

/** A commit-diff state of `src/b.ts` over {@link TWO_HUNK_TS_DIFF}. */
function commitDiffWithGap(overrides: Partial<DiffPanelProps> = {}): {
  readonly diff: GitScmDiffState
  readonly props: DiffPanelProps
} {
  const diff = diffState({
    path: 'src/b.ts',
    area: null,
    commit: 'c1',
    // The diff's own old side: the first parent the route echoes back. The gap
    // reader needs it, because the hidden lines are the ones the commit did not
    // touch and they read as the parent has them.
    value: { commit: 'c1', parent: 'p0', path: 'src/b.ts', text: TWO_HUNK_TS_DIFF, truncated: false, binary: false },
    ...overrides.diff,
  })
  return { diff, props: { t, diff, onBack: () => {}, onSelectFile: undefined, ...overrides } }
}

test('the omitted stretch between two hunks is drawn as one chip naming its count', () => {
  const { props } = commitDiffWithGap()
  const html = renderToString(createElement(DiffPanel, props))
  // The count comes from the derivation, not from a literal: the fixture's two
  // hunks cover old lines 1–3 and 40–42, so 4–39 are unaccounted for — and the new
  // side, which the pair left the same length, omits 4–39 as well.
  assert.equal(FIXTURE_GAP.count, 36, 'the fixture really omits 36 lines')
  assert.ok(
    html.includes(escaped(t('diff.gap', { count: FIXTURE_GAP.count }))),
    'the chip states how many lines it hides',
  )
  // Exactly one chip, and it sits between the two hunks rather than above the
  // file's own header rows. The header text is read out of the parsed rows rather
  // than searched for in the markup, because the syntax colouring splits the `@@`
  // line's numbers into spans of their own.
  assert.equal((html.match(/git-scm-diff-gap"/g) ?? []).length, 1, 'one gap, one chip')
  const order = [
    ...html.matchAll(/git-scm-diff-line--hunk">|<button type="button" class="git-scm-diff-gap"/g),
  ].map((match) => (match[0].includes('gap') ? 'gap' : 'hunk'))
  assert.deepEqual(order, ['hunk', 'gap', 'hunk'], 'the chip is drawn between the two hunks')
  assert.deepEqual(
    rows(html).filter((row) => row.startsWith('hunk|')).map((row) => row.split('|').slice(1).join('|')),
    ['1|1||@@ -1,3 +1,3 @@', '40|40||@@ -40,3 +40,3 @@'],
    'and both hunk headers are still drawn with their own numbers',
  )
})

test('a truncated body renders no gap chip at all', () => {
  // The conservative half of the feature: a body clipped at the byte ceiling can
  // end mid-hunk, so the last header that survived describes a hunk whose lines are
  // partly gone and the next header's position stops being evidence about what was
  // omitted. Deriving a gap from it would number lines the reader cannot see.
  const { props } = commitDiffWithGap()
  const truncated = {
    ...props,
    diff: { ...props.diff, value: { commit: 'c1', path: 'src/b.ts', text: TWO_HUNK_TS_DIFF, truncated: true, binary: false } },
  }
  const html = renderToString(createElement(DiffPanel, truncated))
  assert.ok(html.includes('diff.truncated'), 'the clipping is still stated')
  assert.equal(
    rows(html).filter((row) => row.startsWith('hunk|')).length,
    2,
    'and the rows that did arrive are still drawn',
  )
  assert.ok(!html.includes('git-scm-diff-gap'), 'but no fold is offered')
})
test('a working-tree diff renders no gap chip', () => {
  // It compares the index against the working tree, so there is no stored revision
  // whose content could fill an omitted stretch. The chip is suppressed rather
  // than drawn inert: a control that can never work is worse than no control.
  const diff = diffState({
    path: 'src/b.ts',
    area: 'worktree',
    commit: null,
    value: { path: 'src/b.ts', area: 'worktree', text: TWO_HUNK_TS_DIFF, truncated: false, binary: false },
  })
  const html = renderToString(createElement(DiffPanel, panelProps(diff)))
  assert.ok(html.includes('git-scm-diff-lines'), 'the rows are still drawn')
  assert.ok(!html.includes('git-scm-diff-gap'), 'and no gap is offered, because none can be filled')
})

/** The cache key one version of one path is stored under, as the store keys it. */
function cacheKey(rev: string, path: string): string {
  return `${rev.toLowerCase()}\u0000${path}`
}

/** One show-file cache entry, with only the fields under test spelled out. */
function showEntry(
  rev: string,
  path: string,
  value: Partial<GitShowFileValue> & { readonly text: string },
  phase: 'idle' | 'loading' | 'ready' | 'failed' = 'ready',
): GitShowFileState {
  return {
    phase,
    value:
      phase === 'ready'
        ? { rev, path, truncated: false, binary: false, missing: false, ...value }
        : null,
    error: null,
  }
}

/** Render a commit diff with a seeded show-file cache. */
function renderWithCache(
  cache: Readonly<Record<string, GitShowFileState>>,
  extra: Partial<DiffPanelProps> = {},
): string {
  const { props } = commitDiffWithGap()
  const merged: DiffPanelProps = { ...props, showFiles: cache, ...extra }
  return renderToString(createElement(DiffPanel, merged))
}

/**
 * Seed one show-file answer under BOTH revisions a real expansion reads: the
 * commit for the new side and its first parent for the old. A gap that is
 * actually open reads the same lines from the two documents, so the two entries
 * carry the same body — which is also what keeps the assertions honest about the
 * slice being taken by line number rather than by text search.
 */
function seededBothSides(
  path: string,
  value: Partial<GitShowFileValue> & { readonly text: string },
  phase: 'idle' | 'loading' | 'ready' | 'failed' = 'ready',
): Readonly<Record<string, GitShowFileState>> {
  return {
    [cacheKey('c1', path)]: showEntry('c1', path, value, phase),
    [cacheKey('p0', path)]: showEntry('p0', path, value, phase),
  }
}

test('a gap whose two sides are readable becomes a control that reveals its lines', () => {
  // The lines are supplied from the revision the panel is comparing against,
  // exactly as a real expansion would supply them. The slice is taken by line
  // number, so the assertion is on the numbers and the text together — a row with
  // the right text and the wrong number is a row the reader cannot use.
  //
  // The gap covers old lines 4..39 and new lines 4..39, so `src/b.ts` must have at
  // least 39 lines for the slice to reach the end of the range.
  const body = Array.from({ length: 45 }, (_unused, index) => `line ${String(index + 1)}`).join('\n')
  const html = renderWithCache(
    seededBothSides('src/b.ts', { text: body }),
    { expandedGaps: [gapKey('c1', 'src/b.ts', FIXTURE_GAP)] },
  )
  const revealed = [
    ...html.matchAll(
      /git-scm-diff-line--gap"><span class="git-scm-diff-gutter"><span class="git-scm-diff-line-number--del">(\d+)<\/span><span class="git-scm-diff-line-number--add">(\d+)<\/span><\/span><span class="git-scm-diff-marker"> <\/span><span class="git-scm-diff-content">([^<]*)<\/span>/g,
    ),
  ]
  assert.equal(revealed.length, FIXTURE_GAP.count, 'one row per line the gap covers')
  assert.deepEqual(
    revealed[0]?.slice(1),
    ['4', '4', 'line 4'],
    'the first revealed line is line 4 on both sides, with that line\u2019s own text',
  )
  assert.deepEqual(
    revealed[revealed.length - 1]?.slice(1),
    ['39', '39', 'line 39'],
    'and the last is line 39, so the whole stretch was revealed',
  )
  // The chip is still drawn above the revealed lines, so the stretch can be folded
  // back up, and it is not disabled once the answer is in hand.
  assert.ok(html.includes('git-scm-diff-gap'), 'the chip stays as the fold-up control')
  assert.ok(
    !/<button type="button" class="git-scm-diff-gap" disabled=""/.test(html),
    'and it is clickable in that direction',
  )
})

test('a gap chip is clickable, and clicking it asks for the path at BOTH revisions', () => {
  // The render and the request are two halves of one gesture: the chip must carry
  // a handler in the state where a read is still possible, and that handler must
  // hand the panel both revisions — the commit for the new side and its first
  // parent for the old — plus the path. The old side is the parent because the
  // lines a gap hides are the ones the commit did not touch, and a line an
  // earlier commit edited reads differently in the two revisions. Never a line
  // range, which the store has no way to name.
  const asked: Array<readonly [string, string | null, string]> = []
  const { diff } = commitDiffWithGap()
  const props: DiffPanelProps = {
    t,
    diff,
    onBack: () => {},
    onSelectFile: undefined,
    showFiles: {},
    onExpandGap: (rev, parent, path) => asked.push([rev, parent, path]),
  }
  const element = panelTree(props)
  const handler = findByClass(element, 'git-scm-diff-gap')?.['onClick'] as (() => void) | undefined
  assert.equal(typeof handler, 'function', 'the chip is a control in this state')
  handler?.()
  assert.deepEqual(
    asked,
    [['c1', 'p0', 'src/b.ts']],
    'one gesture hands the panel both revisions: the commit for the new side and its first parent for the old',
  )

  // Without a callback the chip is drawn but inert, which is the state the
  // panel's own render tests run in.
  const inert = panelTree({ ...props, onExpandGap: undefined })
  assert.ok(inert !== null, 'the panel renders with no gap handler')
})

test('a gap chip says each of the states it cannot leave', () => {
  const cases: ReadonlyArray<readonly [string, GitShowFileState, string, boolean]> = [
    [
      'loading',
      showEntry('c1', 'src/b.ts', { text: '' }, 'loading'),
      'diff.gapLoading',
      true,
    ],
    [
      'missing on one side',
      showEntry('c1', 'src/b.ts', { text: '', missing: true }),
      'diff.gapMissing',
      true,
    ],
    [
      'binary on one side',
      showEntry('c1', 'src/b.ts', { text: '\u0000', binary: true }),
      'diff.gapFailed',
      true,
    ],
    [
      'failed',
      { phase: 'failed', value: null, error: null },
      'diff.gapFailed',
      true,
    ],
  ]
  for (const [name, entry, labelKey, disabled] of cases) {
    // The state is seeded on BOTH revisions, because a real expansion reads the
    // parent as well as the commit, and the chip must state the worse of the two
    // answers rather than implying one clean side.
    const html = renderWithCache({ [cacheKey('c1', 'src/b.ts')]: entry, [cacheKey('p0', 'src/b.ts')]: entry })
    assert.ok(html.includes(labelKey), `${name}: the chip says ${labelKey}`)
    assert.match(
      html,
      /<button type="button" class="git-scm-diff-gap" disabled=""/,
      `${name}: and it is disabled, so it is not mistaken for a control`,
    )
    // The count is NOT offered in these states: the chip is stating a reason, and
    // a number beside it would read as an offer to reveal that many lines.
    assert.ok(
      !html.includes(escaped(t('diff.gap', { count: FIXTURE_GAP.count }))),
      `${name}: no line count is offered`,
    )
    assert.equal(disabled, true)
  }
})

test('a gap with an answer in hand is clickable in both directions', () => {
  // Folding the revealed lines back up is the same control in the other
  // direction, so the chip must not be disabled once the answer has landed.
  const entry = showEntry('c1', 'src/b.ts', {
    text: Array.from({ length: 45 }, (_unused, index) => `line ${String(index + 1)}`).join('\n'),
  })
  const html = renderWithCache(
    seededBothSides('src/b.ts', { text: entry.value === null ? '' : entry.value.text }),
  )
  assert.ok(html.includes(escaped(t('diff.gap', { count: FIXTURE_GAP.count }))), 'the chip states the count')
  assert.ok(
    !/<button type="button" class="git-scm-diff-gap" disabled=""/.test(html),
    'an expanded gap is not disabled, so it can be folded back up',
  )
})

test('a shorter stretch than the fold threshold is left as the rows git emitted', () => {
  // `MIN_GAP` is the same threshold git uses to decide how much context to emit:
  // two or three unchanged lines cost less to read than the control that would
  // hide them, and they are already in the body as context rows. The omitted
  // stretch here is one line, which is under the threshold.
  const text = [
    'diff --git a/src/c.ts b/src/c.ts',
    'index 1234567..89abcde 100644',
    '--- a/src/c.ts',
    '+++ b/src/c.ts',
    '@@ -1,2 +1,3 @@',
    ' const one = 1;',
    '-const two = 2;',
    '+const two = 3;',
    '+const twoExtra = 4;',
    '@@ -5,1 +6,1 @@',
    '-const five = 5;',
    '+const five = 6;',
  ].join('\n')
  const diff = diffState({
    path: 'src/c.ts',
    area: null,
    commit: 'c1',
    value: { commit: 'c1', path: 'src/c.ts', text, truncated: false, binary: false },
  })
  const html = renderToString(createElement(DiffPanel, panelProps(diff)))
  // Old lines 1–3 are covered by the first hunk and the next starts at 5, so the
  // omitted stretch is exactly one line.
  assert.ok(!html.includes('git-scm-diff-gap'), 'a one-line stretch is not worth a chip')
  assert.equal(
    rows(html).filter((row) => row.startsWith('hunk|')).length,
    2,
    'and the hunks are still both drawn',
  )
})

test('a stretch at the fold threshold is folded, and one under it is not', () => {
  // The threshold is inclusive: `MIN_GAP` lines are worth a chip and `MIN_GAP - 1`
  // are not. Both sides of the boundary are asserted, because an off-by-one here
  // is the difference between folding a stretch the reader wanted and leaving two
  // extra rows on screen.
  //
  // The fixture's first hunk covers old line 1 and new line 1, and the second
  // header starts at `omitted + 2`, so exactly `omitted` lines fall between them.
  const build = (omitted: number): string =>
    [
      'diff --git a/src/d.ts b/src/d.ts',
      'index 1234567..89abcde 100644',
      '--- a/src/d.ts',
      '+++ b/src/d.ts',
      '@@ -1,2 +1,2 @@',
      '-const head = 0;',
      '+const head = 1;',
      `@@ -${String(omitted + 2)},1 +${String(omitted + 2)},1 @@`,
      '-const tail = 0;',
      '+const tail = 1;',
    ].join('\n')
  const diffOf = (text: string): GitScmDiffState =>
    diffState({
      path: 'src/d.ts',
      area: null,
      commit: 'c1',
      value: { commit: 'c1', path: 'src/d.ts', text, truncated: false, binary: false },
    })
  const atThreshold = renderToString(createElement(DiffPanel, panelProps(diffOf(build(MIN_GAP)))))
  assert.ok(
    atThreshold.includes(escaped(t('diff.gap', { count: MIN_GAP }))),
    `${String(MIN_GAP)} omitted lines are worth a chip`,
  )
  const under = renderToString(createElement(DiffPanel, panelProps(diffOf(build(MIN_GAP - 1)))))
  assert.ok(!under.includes('git-scm-diff-gap'), `${String(MIN_GAP - 1)} omitted lines are not`)
})

test('multi-line modified blocks pair del[i] with add[i] and render added rows in green --add style', () => {
  const multiModText = [
    'diff --git a/src/multi.ts b/src/multi.ts',
    'index 1234567..89abcde 100644',
    '--- a/src/multi.ts',
    '+++ b/src/multi.ts',
    '@@ -1,3 +1,3 @@',
    '-const alpha = 10;',
    '-const beta = 20;',
    '-const gamma = 30;',
    '+const alpha = 11;',
    '+const beta = 22;',
    '+const gamma = 33;',
  ].join('\n')
  const html = render(withText(multiModText, 'src/multi.ts'))
  const parsed = rows(html).slice(-6)
  assert.deepEqual(parsed, [
    'mod|1||!|const alpha = 10;',
    'mod|2||!|const beta = 20;',
    'mod|3||!|const gamma = 30;',
    'add||1|+|const alpha = 11;',
    'add||2|+|const beta = 22;',
    'add||3|+|const gamma = 33;',
  ])
  const inlineMarks = [...html.matchAll(/<span class="git-scm-diff-inline-change">(.*?)<\/span>/g)].map((m) =>
    stripTags(m[1] ?? ''),
  )
  assert.deepEqual(inlineMarks, ['0', '0', '0', '1', '2', '3'])
  assert.ok(html.includes('class="git-scm-hunk"'), 'hunks are wrapped in .git-scm-hunk for content-visibility')
})

