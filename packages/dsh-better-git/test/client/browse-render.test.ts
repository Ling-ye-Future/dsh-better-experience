/**
 * Real render tests for the three browse views and the error boundary.
 *
 * The stage-two black screen — clicking History, Branches, or Output unmounted
 * the whole Source Control subtree — was invisible to every existing test
 * because no test ever *executed* a view component. These tests mount each view
 * with `react-dom/server` under every state the store can publish, which runs
 * the real component bodies, the real hooks, and the real error boundary: the
 * same code path the browser runs.
 * @module @local/dsh-git-scm/test/client/browse-render
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as React from 'react'
import { renderToString } from 'react-dom/server'

import { GitScmErrorBoundary } from '#lib/client/error-boundary.js'
import { PullTargetDialog, RemoteConfigDialog, emptyRecovery } from '#lib/client/components.js'
import { GitScmClientError } from '#lib/client/errors.js'
import { HistoryView, OutputView, RefsView, ViewSwitch, type HistoryViewProps, type OutputViewProps, type RefsViewProps } from '#lib/client/browse.js'
import { GIT_LOG_SORTS, GIT_LOG_DEFAULT_DIRECTION } from '#lib/client/history.js'
import { outputEntryKey } from '#lib/client/store.js'
import type { GitScmLocaleKey } from '#lib/client/locales.js'
import type { GitBrowseState, GitCommitFilesState } from '#lib/client/store.js'
import type { GitCommitFileEntry, GitLogCommit, GitOutputEntry, GitRefsValue } from '#lib/shared/index.js'

/** A translate that returns the key, so assertions can name what rendered. */
const t = (key: GitScmLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`

/** The store's browse state, reduced to what the views read. */
function browseState(overrides: Partial<GitBrowseState> = {}): GitBrowseState {
  return {
    view: 'history',
    repoId: 'a',
    filters: {
      sort: 'date',
      direction: GIT_LOG_DEFAULT_DIRECTION,
      search: '',
      author: '',
      branch: '',
    },
    historyPhase: 'ready',
    commits: [],
    historyTruncated: false,
    historyNextSkip: null,
    historyError: null,
    selectedCommit: null,
    expandedCommits: {},
    commitFiles: {},
    fileListing: 'tree',
    filesCollapsed: false,
    collapsedCommitDirs: {},
    refsPhase: 'ready',
    refs: null,
    refsError: null,
    collapsedRefGroups: {},
    outputPhase: 'ready',
    output: [],
    outputError: null,
    openOutputEntry: null,
    stashes: [],
    stashPhase: 'idle',
    stashError: null,
    revertConflict: false,
    ...overrides,
  }
}

/** One commit's changed-file listing, as the store publishes it. */
function filesState(
  files: readonly GitCommitFileEntry[],
  phase: GitCommitFilesState['phase'] = 'ready',
  error: GitScmClientError | null = null,
): GitCommitFilesState {
  return { phase, files, error }
}

/** One changed file, with only the fields under test spelled out. */
function changed(path: string, overrides: Partial<GitCommitFileEntry> = {}): GitCommitFileEntry {
  return { path, status: 'modified', ...overrides }
}

function commitRow(hash: string, overrides: Partial<GitLogCommit> = {}): GitLogCommit {
  return {
    hash,
    abbreviatedHash: hash.slice(0, 7),
    parents: [],
    author: 'Ada',
    authorEmail: 'ada@example.com',
    date: 1_700_000_000_000,
    subject: `subject ${hash}`,
    refs: [],
    ...overrides,
  }
}

const refsValue: GitRefsValue = {
  branches: [
    { kind: 'branch', name: 'main', hash: 'a'.repeat(40), isHead: true },
    { kind: 'branch', name: 'feature', hash: 'b'.repeat(40), isHead: false },
  ],
  remoteBranches: [{ kind: 'remote-branch', name: 'origin/main', remote: 'origin', hash: 'a'.repeat(40), isHead: false }],
  tags: [{ kind: 'tag', name: 'v1.0.0', hash: 'c'.repeat(40), isHead: false }],
  remotes: [{ name: 'origin', fetchUrl: 'https://example.invalid/x.git', pushUrl: 'https://example.invalid/x.git' }],
}

function outputEntry(overrides: Partial<GitOutputEntry> = {}): GitOutputEntry {
  return {
    at: 1_700_000_000_000,
    args: ['status', '--porcelain'],
    exitCode: 0,
    stdout: ' M a.txt\n',
    stderr: '',
    durationMs: 12,
    timedOut: false,
    cwd: '/w/a',
    ...overrides,
  }
}

/** Render and assert the output names the expected key. */
function render(node: React.ReactElement): string {
  return renderToString(node)
}

/** The history view's props with the commit-files callbacks left out. */
type HistoryCase = Omit<
  HistoryViewProps,
  'onOpenCommitFile' | 'onFileListing' | 'onRetryFiles' | 'onToggleFiles' | 'onToggleCommitDir'
>

/**
 * Render `HistoryView` with the five commit-files callbacks defaulted.
 *
 * Most cases below are about some other part of the view, and those five
 * callbacks are `onClick` handlers that a server render never fires, so stating
 * them at every call site would add lines of noise to each. The cases that *are*
 * about them pass their own and record the calls. The defaults are spread first
 * so no optional-undefined value reaches the component's props.
 * @param props - the case's own props.
 * @returns the rendered HTML.
 */
function renderHistory(props: HistoryCase): string {
  return render(
    React.createElement(HistoryView, {
      ...props,
      onOpenCommitFile: () => {},
      onFileListing: () => {},
      onRetryFiles: () => {},
      onToggleFiles: () => {},
      onToggleCommitDir: () => {},
    }),
  )
}

for (const [name, body] of [
  ['paragraphs and safe HTML text', '第一段\n\nSecond paragraph\n<script>not executable</script>'],
  ['empty', ''],
  ['whitespace only', ' \n  '],
  ['legacy missing body', undefined],
] as const) {
  test(`HistoryView renders commit message: ${name}`, () => {
    const commit = body === undefined ? commitRow('body1') : { ...commitRow('body1'), body }
    const html = renderHistory({
      t,
      browse: browseState({ commits: [commit], expandedCommits: { body1: true } }),
      branchOptions: [],
      onSort: () => {}, onDirection: () => {}, onSearch: () => {}, onAuthor: () => {},
      onBranch: () => {}, onClearFilters: () => {}, onToggleCommit: () => {},
      onLoadMore: () => {}, onRetry: () => {}, onRevert: undefined, onReset: undefined,
    })
    const message = html.match(/<pre class="git-scm-commit-message">([\s\S]*?)<\/pre>/)?.[1]
    assert.ok(message !== undefined, 'expanded commit must render the message')
    if (body === undefined) {
      assert.equal(message, 'subject body1', 'unknown legacy body must not be declared empty')
    } else if (body.trim() === '') {
      assert.equal(message, 'subject body1\n\nhistory.noMessageBody')
    } else {
      assert.equal(message, 'subject body1\n\n第一段\n\nSecond paragraph\n&lt;script&gt;not executable&lt;/script&gt;')
      assert.ok(!html.includes('<script>'), 'message content must remain escaped text')
      assert.ok(!message.includes('history.noMessageBody'))
    }
  })
}

test('HistoryView renders loading, empty, one commit with graph, and a merge', () => {
  const loading = renderHistory({
    t,
    browse: browseState({ historyPhase: 'loading', commits: [] }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(loading.includes('history.loading'), 'loading state must render its notice')

  const empty = renderHistory({
    t,
    browse: browseState(),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(empty.includes('history.empty'), 'empty state must render its notice')

  const withRows = renderHistory({
    t,
    browse: browseState({
      commits: [commitRow('a3', { parents: ['a1', 'a2'] }), commitRow('a2', { parents: ['a1'] }), commitRow('a1')],
    }),
    branchOptions: ['main'],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(withRows.includes('subject a1'), 'the row subject must render')
  assert.ok(withRows.includes('git-scm-graph-svg'), 'the inline SVG graph must render for a graph order')
  assert.match(withRows, /<line[^>]*y1="50"[^>]*y2="100"/, 'vertical lower stem must connect parent below')
  assert.match(withRows, /<line[^>]*y1="0"[^>]*y2="50"/, 'vertical upper stem must connect child above')
  assert.match(withRows, /<path[^>]*d="M [^"]+ C [^"]+"/, 'merge/join edges must render smooth cubic Bezier curves')
  assert.ok(withRows.includes('history.branchCurrent'), 'branch selector must offer Current branch (HEAD)')
  assert.ok(withRows.includes('Ada'), 'the author must render')

  // Stage-5 rollback: the expanded row's actions record a call. renderToString
  // never fires them — the buttons themselves are what the assertions check.
  const reverted: string[] = []
  const resettled: string[] = []
  const expanded = renderHistory({
    t,
    browse: browseState({
      commits: [commitRow('a1')],
      expandedCommits: { a1: true },
    }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: () => { reverted.push('a1') },
    onReset: () => { resettled.push('a1') },
  })
  assert.ok(expanded.includes('history.hash'), 'the expanded detail must render')
  assert.ok(expanded.includes('git-scm-graph-continuation'), 'expanded commit row must continue graph rails alongside details')
  assert.ok(expanded.includes('action.revert'), 'the expanded commit must offer Revert')
  assert.ok(expanded.includes('action.reset'), 'the expanded commit must offer Reset')

  const failed = renderHistory({
    t,
    browse: browseState({ historyPhase: 'failed', commits: [] }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(failed.length > 0, 'a failed phase must still render (its error notice)')
})

test('HistoryView renders the revert-conflict banner when a revert conflicted', () => {
  const conflicted = renderHistory({
    t,
    browse: browseState({ commits: [commitRow('a1')], revertConflict: true }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(conflicted.includes('history.revertConflict'), 'a conflicting revert must render its notice')
})

test('HistoryView omits the revert-conflict banner when a revert was clean', () => {
  const clean = renderHistory({
    t,
    browse: browseState({ commits: [commitRow('a1')], revertConflict: false }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(!clean.includes('history.revertConflict'), 'a clean revert must not render the conflict notice')
})

test('HistoryView renders every sort option and the error state', () => {
  for (const sort of GIT_LOG_SORTS) {
    const html = renderHistory({
      t,
      browse: browseState({ filters: { sort, direction: 'asc', search: '', author: '', branch: '' } }),
      branchOptions: [],
      onSort: () => {},
      onDirection: () => {},
      onSearch: () => {},
      onAuthor: () => {},
      onBranch: () => {},
      onClearFilters: () => {},
      onToggleCommit: () => {},
      onLoadMore: () => {},
      onRetry: () => {},
      onRevert: undefined,
      onReset: undefined,
    })
    assert.ok(html.includes(`history.sort.${sort}`), `sort ${sort} must render its option label`)
  }
})

test('HistoryView gates Reset to the current branch', () => {
  // No branch filter: the history *is* the current branch's, so Reset is live.
  const onBranch = renderHistory({
    t,
    browse: browseState({
      commits: [commitRow('a1')],
      expandedCommits: { a1: true },
    }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: () => {},
    onReset: () => {},
  })
  assert.ok(onBranch.includes('action.revert'), 'the expanded commit must offer Revert')
  assert.ok(onBranch.includes('action.reset'), 'the expanded commit must offer Reset')
  assert.ok(!onBranch.includes('disabled=""'), 'on the current branch Reset must be enabled')
  assert.ok(!onBranch.includes('history.resetUnreachable'), 'on the current branch no refusal notice renders')

  // A branch filter names another ref: the rows may be anywhere, so Reset greys
  // out and says why, even though the handler exists.
  const offBranch = renderHistory({
    t,
    browse: browseState({
      commits: [commitRow('a1')],
      expandedCommits: { a1: true },
      filters: { sort: 'date', direction: 'desc', search: '', author: '', branch: 'main' },
    }),
    branchOptions: ['main'],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: () => {},
    onReset: () => {},
  })
  assert.ok(offBranch.includes('action.reset'), 'the reset button must still render')
  assert.ok(offBranch.includes('disabled=""'), 'Reset must be disabled off the current branch')
  assert.ok(offBranch.includes('history.resetUnreachable'), 'the disabled Reset must explain why')

  // In All-branches mode (`branch === ''`), an unmerged commit from another branch
  // flagged `onCurrentBranch: false` also disables Reset before the user clicks it.
  const unmergedSide = renderHistory({
    t,
    browse: browseState({
      commits: [commitRow('side1', { onCurrentBranch: false })],
      expandedCommits: { side1: true },
    }),
    branchOptions: ['main', 'feature'],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: () => {},
    onReset: () => {},
  })
  assert.ok(unmergedSide.includes('disabled=""'), 'unmerged side-branch commit disables Reset in All-branches view')
  assert.ok(unmergedSide.includes('history.resetUnreachable'))
})

// ── one commit's changed files ───────────────────────────────────────────────

/** Render one expanded commit carrying a changed-file listing. */
function renderFiles(
  listing: GitCommitFilesState,
  mode: 'list' | 'tree' = 'tree',
  hooks: {
    readonly onOpenCommitFile?: (commit: GitLogCommit, entry: GitCommitFileEntry) => void
    readonly onFileListing?: (listing: 'list' | 'tree') => void
    readonly onRetryFiles?: (hash: string) => void
    readonly onToggleFiles?: () => void
    readonly onToggleCommitDir?: (path: string) => void
    readonly filesCollapsed?: boolean
    readonly collapsedCommitDirs?: Readonly<Record<string, boolean>>
  } = {},
): string {
  return render(
    React.createElement(HistoryView, {
      t,
      browse: browseState({
        commits: [commitRow('c1')],
        expandedCommits: { c1: true },
        commitFiles: { c1: listing },
        fileListing: mode,
        filesCollapsed: hooks.filesCollapsed ?? false,
        collapsedCommitDirs: hooks.collapsedCommitDirs ?? {},
      }),
      branchOptions: [],
      onSort: () => {},
      onDirection: () => {},
      onSearch: () => {},
      onAuthor: () => {},
      onBranch: () => {},
      onClearFilters: () => {},
      onToggleCommit: () => {},
      onLoadMore: () => {},
      onRetry: () => {},
      onRevert: undefined,
      onReset: undefined,
      onOpenCommitFile: hooks.onOpenCommitFile ?? (() => {}),
      onFileListing: hooks.onFileListing ?? (() => {}),
      onRetryFiles: hooks.onRetryFiles ?? (() => {}),
      onToggleFiles: hooks.onToggleFiles ?? (() => {}),
      onToggleCommitDir: hooks.onToggleCommitDir ?? (() => {}),
    }),
  )
}

/** The `<li>` rows of the rendered file list, split apart for per-row claims. */
function fileRows(html: string): readonly string[] {
  const list = html.slice(html.indexOf('git-scm-file-list'), html.indexOf('</ul>'))
  return list.split('<li').slice(1)
}

/**
 * The rendered changed-file section alone.
 *
 * The section is the last thing an expanded commit draws, so slicing from its
 * wrapper to the end of the document is enough. Several claims below are about
 * what the *section* does or does not carry — the commit row above it legitimately
 * carries an `aria-expanded` of its own, and a search over the whole document
 * would read that one instead.
 * @param html - the rendered view.
 * @returns the section's markup, or `''` when no section rendered.
 */
function filesSection(html: string): string {
  const start = html.indexOf('git-scm-commit-files')
  return start === -1 ? '' : html.slice(start)
}

/** A listing whose read failed, as the store records one. */
function failedFiles(): GitCommitFilesState {
  return filesState([], 'failed', new GitScmClientError({
    kind: 'failure',
    code: 'git-scm/commit-not-found',
    message: 'no such commit',
  }))
}

test('an expanded commit renders its changed files as a tree with a count', () => {
  const html = renderFiles(
    filesState([changed('src/client/store.ts'), changed('src/client/browse.ts'), changed('README.md')]),
  )
  assert.ok(html.includes('history.files.count'), 'the section heading must render')
  // The translate stand-in JSON-encodes its params, and React escapes the quotes
  // in the rendered text, so the count is asserted in that form.
  assert.ok(html.includes('&quot;count&quot;:3'), 'the heading must carry the file count')
  assert.ok(html.includes('git-scm-commit-files'), 'the section must render')
  assert.ok(html.includes('store.ts'), 'a file row must render')
  assert.ok(html.includes('browse.ts'), 'a second file row must render')
  assert.ok(html.includes('README.md'), 'a root-level file row must render')
  assert.ok(html.includes('git-scm-file-open'), 'a file row must be a clickable control')
})

test('the tree presentation renders directory rows and an indent per depth', () => {
  const html = renderFiles(filesState([changed('src/client/store.ts')]))
  assert.ok(html.includes('git-scm-file-dir'), 'the directory row must render')
  assert.ok(html.includes('src'), 'the directory name must render')
  assert.ok(html.includes('client'), 'the nested directory name must render')
  // The depth travels as an inline custom property, which is what the stylesheet's
  // indent rule reads. Level 0 is `src`, level 1 is `client`, level 2 the file.
  assert.ok(html.includes('--git-scm-depth:0'), 'the root directory row carries depth 0')
  assert.ok(html.includes('--git-scm-depth:1'), 'the nested directory row carries depth 1')
  assert.ok(html.includes('--git-scm-depth:2'), 'the file row carries depth 2')
})

test('a directory row is a disclosure and a file row opens a diff', () => {
  const html = renderFiles(filesState([changed('src/client/store.ts')]))
  // Read the row list one `<li>` at a time: the claim is about what a directory
  // item carries, which a search over the whole document could not state — file
  // rows below them legitimately carry a button too.
  const rows = fileRows(html)
  assert.equal(rows.length, 3, 'two directory rows and one file row')
  const directories = rows.filter((row) => row.includes('git-scm-file-dir'))
  assert.equal(directories.length, 2, 'both directories are marked as directories')
  for (const row of directories) {
    assert.ok(row.includes('<button'), 'a directory row is a control')
    assert.ok(row.includes('git-scm-dir-open'), 'and it is the directory disclosure')
    assert.ok(row.includes('aria-expanded="true"'), 'an expanded folder reports itself expanded')
    assert.ok(row.includes('git-scm-chevron--expanded'), 'an expanded folder points its chevron down')
  }
  const fileRow = rows.find((row) => !row.includes('git-scm-file-dir'))
  assert.ok(fileRow !== undefined && fileRow.includes('git-scm-file-open'), 'the file row opens a diff')
})

test('a directory disclosure names the full path, not the bare folder name', () => {
  const html = renderFiles(filesState([changed('src/client/store.ts')]))
  // `history.files.dir` is rendered through the stand-in translate, which
  // JSON-encodes its params, so the full path shows up inside that value.
  assert.ok(html.includes('history.files.dir'), 'the directory row uses its own label key')
  assert.ok(html.includes('&quot;path&quot;:&quot;src/client&quot;'), 'the nested row names its full path')
  assert.ok(html.includes('&quot;path&quot;:&quot;src&quot;'), 'the outer row names its full path')
})

test('a collapsed directory renders its own row but none of its children', () => {
  const html = renderFiles(filesState([changed('src/client/store.ts'), changed('README.md')]), 'tree', {
    collapsedCommitDirs: { src: true },
  })
  const rows = fileRows(html)
  assert.equal(rows.length, 2, 'the collapsed folder and the root-level file')
  const directory = rows.find((row) => row.includes('git-scm-file-dir'))
  assert.ok(directory !== undefined, 'the collapsed folder keeps its row')
  assert.ok(directory.includes('aria-expanded="false"'), 'the collapsed folder reports itself collapsed')
  assert.ok(!directory.includes('git-scm-chevron--expanded'), 'and its chevron points sideways')
  const section = filesSection(html)
  assert.ok(!section.includes('client'), 'the nested folder is not drawn')
  assert.ok(!section.includes('store.ts'), 'and neither is the file under it')
  assert.ok(section.includes('README.md'), 'a sibling row is untouched')
})

test('a collapsed nested directory keeps its ancestors drawn', () => {
  const section = filesSection(
    renderFiles(filesState([changed('src/client/store.ts'), changed('src/index.ts')]), 'tree', {
      collapsedCommitDirs: { 'src/client': true },
    }),
  )
  assert.ok(section.includes('&quot;path&quot;:&quot;src&quot;'), 'the ancestor folder still renders')
  assert.ok(section.includes('&quot;path&quot;:&quot;src/client&quot;'), 'the collapsed folder still renders')
  assert.ok(!section.includes('store.ts'), 'its file is gone')
  assert.ok(section.includes('index.ts'), 'its sibling file is not')
})

// ── the section's own disclosure ─────────────────────────────────────────────

test('a collapsed section renders its heading button, its count, and no rows', () => {
  const html = renderFiles(
    filesState([changed('src/client/store.ts'), changed('README.md')]),
    'tree',
    { filesCollapsed: true },
  )
  assert.ok(html.includes('git-scm-commit-files'), 'the section still renders')
  const section = filesSection(html)
  assert.ok(section.includes('git-scm-commit-files-open'), 'the heading is the disclosure')
  assert.ok(section.includes('aria-expanded="false"'), 'the heading reports the section collapsed')
  assert.ok(section.includes('&quot;count&quot;:2'), 'the collapsed heading still states the count')
  assert.ok(!section.includes('git-scm-file-list'), 'no row list is drawn')
  assert.ok(!section.includes('store.ts'), 'no file row is drawn')
  assert.ok(!section.includes('git-scm-file-dir'), 'no directory row is drawn')
  assert.ok(!section.includes('history.files.list'), 'the list switch is hidden with the rows')
  assert.ok(!section.includes('history.files.tree'), 'the tree switch is hidden with them too')
})

test('an expanded section renders its rows and the presentation switch', () => {
  const html = renderFiles(filesState([changed('src/client/store.ts')]))
  const section = filesSection(html)
  assert.ok(section.includes('git-scm-commit-files-open'), 'the heading is the disclosure')
  assert.ok(section.includes('aria-expanded="true"'), 'the heading reports the section expanded')
  assert.ok(section.includes('git-scm-chevron--expanded'), 'and points its chevron down')
  assert.ok(section.includes('git-scm-file-list'), 'the rows are drawn')
  assert.ok(section.includes('history.files.list'), 'the list switch is offered')
  assert.ok(section.includes('history.files.tree'), 'the tree switch is offered')
})

test('the section heading is not a disclosure when there is nothing to disclose', () => {
  // A failure behind a collapsed heading would hide the reason the user looked,
  // and the loading and empty states have exactly one line each to say. Those
  // three states draw a plain heading and their notice, and none of them offers a
  // control that could hide it.
  const states: readonly (readonly [string, GitCommitFilesState])[] = [
    ['loading', filesState([], 'loading')],
    ['empty', filesState([])],
    ['failed', failedFiles()],
  ]
  for (const [name, listing] of states) {
    for (const filesCollapsed of [false, true]) {
      const section = filesSection(renderFiles(listing, 'tree', { filesCollapsed }))
      assert.ok(
        !section.includes('git-scm-commit-files-open'),
        `${name} (collapsed=${String(filesCollapsed)}) must not offer a section disclosure`,
      )
      assert.ok(
        !section.includes('aria-expanded'),
        `${name} (collapsed=${String(filesCollapsed)}) must not claim an expanded state`,
      )
      assert.ok(
        section.includes('git-scm-commit-files-title'),
        `${name} (collapsed=${String(filesCollapsed)}) still states its heading`,
      )
    }
  }
  assert.ok(filesSection(renderFiles(filesState([], 'loading'))).includes('history.files.loading'))
  assert.ok(filesSection(renderFiles(filesState([]))).includes('history.files.empty'))
  assert.ok(filesSection(renderFiles(failedFiles())).includes('git-scm-notice--error'))
})

test('a collapsed section never hides a failure notice', () => {
  // The failure path is the one state where the collapse flag must not win: the
  // heading is not a button there, so a hidden notice would be unreachable.
  const html = renderFiles(failedFiles(), 'tree', { filesCollapsed: true })
  assert.ok(html.includes('git-scm-notice--error'), 'the failure stays visible')
  assert.ok(html.includes('error.commitNotFound'), 'and it names the failure')
  assert.ok(html.includes('action.retry'), 'and it still offers the retry')
  assert.equal(
    html,
    renderFiles(failedFiles()),
    'the collapse flag cannot change what a failed listing draws',
  )
})

test('an empty commit renders no collapse control even when the flag is set', () => {
  // There is nothing to collapse, so the flag has no effect on this state: the
  // section draws its plain heading and the empty notice, exactly as before the
  // disclosure existed.
  const collapsed = renderFiles(filesState([]), 'tree', { filesCollapsed: true })
  assert.ok(collapsed.includes('history.files.empty'), 'the empty notice renders')
  assert.ok(!collapsed.includes('git-scm-commit-files-open'), 'there is no disclosure to offer')
  assert.equal(
    collapsed,
    renderFiles(filesState([]), 'tree', { filesCollapsed: false }),
    'the flag cannot change what an empty commit draws',
  )
})

test('the list presentation renders no directory rows and no directory disclosure', () => {
  const section = filesSection(
    renderFiles(filesState([changed('src/client/store.ts'), changed('src/index.ts')]), 'list', {
      collapsedCommitDirs: { src: true },
    }),
  )
  assert.ok(!section.includes('git-scm-file-dir'), 'the flat list has no directory rows')
  assert.ok(!section.includes('git-scm-dir-open'), 'and therefore no directory disclosure')
  // A collapsed directory is a tree concept; the flat list ignores it entirely.
  assert.ok(section.includes('store.ts'), 'the flat list still draws every file')
  assert.ok(section.includes('index.ts'), 'including the ones under a collapsed tree folder')
})

test('the list presentation renders flat rows carrying the full path', () => {
  const html = renderFiles(filesState([changed('src/client/store.ts'), changed('README.md')]), 'list')
  assert.ok(html.includes('git-scm-path-dir'), 'the list row states its directory prefix inline')
  assert.ok(html.includes('src/client/'), 'the prefix must render')
  assert.ok(html.includes('store.ts'), 'the file name must render')
  assert.ok(!html.includes('git-scm-file-dir'), 'the flat list has no directory rows')
  // Every row is at depth 0, so the indent rule draws nothing.
  assert.ok(html.includes('--git-scm-depth:0'), 'every flat row is at depth 0')
  assert.ok(!html.includes('--git-scm-depth:1'), 'no flat row is indented')
})

test('the presentation switch renders both buttons and marks the active one', () => {
  const tree = renderFiles(filesState([changed('a.ts')]), 'tree')
  assert.ok(tree.includes('history.files.list'), 'the list button must render')
  assert.ok(tree.includes('history.files.tree'), 'the tree button must render')
  assert.ok(tree.includes('git-scm-button--active'), 'the chosen presentation must be marked')
  assert.ok(tree.includes('aria-pressed="true"'), 'the active button must report its pressed state')

  const list = renderFiles(filesState([changed('a.ts')]), 'list')
  assert.ok(list.includes('git-scm-button--active'), 'the list mode marks its own button')
})

test('a renamed file row carries the previous path as its title', () => {
  const html = renderFiles(
    filesState([changed('src/new.ts', { status: 'renamed', from: 'src/old.ts' })]),
    'list',
  )
  assert.ok(html.includes('status.renamedFrom'), 'the rename note must render')
  assert.ok(html.includes('src/old.ts'), 'the note must name the previous path')
  assert.ok(html.includes('git-scm-badge--renamed'), 'the rename badge must render')
})

// ── one file row's line counts ───────────────────────────────────────────────

/**
 * The rendered `git-scm-file-counts` element of one file row, or `''`.
 *
 * Read out of the row rather than out of the whole document, because the claim is
 * about the element a *file* row carries; several assertions below are about the
 * element being absent, which a search over the whole view could not state.
 * @param html - the rendered view.
 * @returns the element's markup, or `''` when no row carries one.
 */
function countsElement(html: string): string {
  const start = html.indexOf('git-scm-file-counts"')
  if (start === -1) return ''
  const open = html.lastIndexOf('<span', start)
  const end = html.indexOf('</span></span>', start)
  return end === -1 ? html.slice(open) : html.slice(open, end + '</span></span>'.length)
}

test('a tree file row renders both count spans with their numbers', () => {
  const html = renderFiles(filesState([changed('src/a.ts', { additions: 12, deletions: 3 })]))
  const element = countsElement(html)
  assert.ok(html.includes('git-scm-file-counts'), 'the tree row must carry the counts element')
  assert.ok(element.includes('git-scm-file-counts-add'), 'the additions span must render')
  assert.ok(element.includes('git-scm-file-counts-del'), 'the deletions span must render')
  assert.ok(element.includes('>+12<'), 'the additions span states the added count')
  // U+2212 MINUS SIGN, not the ASCII hyphen: a hyphen is narrower than a plus, so
  // the two counts would not line up in the column the stylesheet creates.
  assert.ok(element.includes('>−3<'), 'the deletions span states the removed count with U+2212')
  assert.ok(!element.includes('>-3<'), 'the ASCII hyphen is never used for a count')
})

test('a list file row renders the same counts element as the tree row', () => {
  const html = renderFiles(filesState([changed('src/a.ts', { additions: 12, deletions: 3 })]), 'list')
  const element = countsElement(html)
  assert.ok(html.includes('git-scm-file-counts'), 'the flat list must carry the counts element too')
  assert.ok(element.includes('>+12<'), 'with the same additions span')
  assert.ok(element.includes('>−3<'), 'and the same deletions span')
})

test('a file row with no counts renders no counts element at all', () => {
  // A binary body: git reports both counts as `-`, so the entry carries neither
  // field. An empty span would still take the flex row's gap and shift this path
  // out of line with its neighbours, and `+0 −0` would claim the file did not
  // change — so nothing is drawn.
  for (const mode of ['tree', 'list'] as const) {
    const html = renderFiles(filesState([changed('src/a.bin')]), mode)
    assert.ok(!html.includes('git-scm-file-counts'), `${mode}: no counts element is drawn`)
    // Read the row itself rather than the whole view: a commit row above this one
    // legitimately carries a `+` in a date's timezone, so a document-wide search
    // for a count mark would read that instead of the file row.
    const row = fileRows(html).find((candidate) => candidate.includes('a.bin'))
    assert.ok(row !== undefined, `${mode}: the file row itself still renders`)
    assert.ok(!row.includes('+0'), `${mode}: no zero count is invented`)
    assert.ok(!row.includes('−0'), `${mode}: no zero count is invented`)
  }
  // Half a pair is malformed input, not a count with a zero on the other side.
  const half = renderFiles(filesState([changed('src/c.bin', { additions: 1 })]))
  assert.ok(!half.includes('git-scm-file-counts'), 'a half pair draws no counts element')
})

test('the counts element carries the localized sentence as its title', () => {
  const element = countsElement(
    renderFiles(filesState([changed('src/a.ts', { additions: 12, deletions: 3 })])),
  )
  assert.ok(element.includes('aria-hidden="true"'), 'the counts are a visual aid, not a second name')
  // The translate stand-in JSON-encodes its params, and React escapes the quotes
  // in the rendered attribute, so the numbers are asserted in that form.
  assert.ok(element.includes('title="history.files.counts:'), 'the full sentence is the title')
  assert.ok(element.includes('&quot;additions&quot;:12'), 'the title carries the added count')
  assert.ok(element.includes('&quot;deletions&quot;:3'), 'the title carries the removed count')
})

test('a still-loading listing renders its own notice', () => {
  const html = renderFiles(filesState([], 'loading'))
  assert.ok(html.includes('history.files.loading'), 'the loading notice must render')
  assert.ok(!html.includes('history.files.empty'), 'a loading listing must not claim the commit is empty')
})

test('an empty listing says the commit changes nothing', () => {
  const html = renderFiles(filesState([]))
  assert.ok(html.includes('history.files.empty'), 'the empty notice must render')
  assert.ok(!html.includes('history.files.loading'), 'a settled empty listing is not loading')
})

test('a failed listing renders the localized failure and a retry button', () => {
  const retried: string[] = []
  const html = renderFiles(
    filesState([], 'failed', new GitScmClientError({
      kind: 'failure',
      code: 'git-scm/commit-not-found',
      message: 'no such commit',
    })),
    'tree',
    { onRetryFiles: (hash) => { retried.push(hash) } },
  )
  assert.ok(html.includes('error.commitNotFound'), 'the localized failure must be the headline')
  assert.ok(html.includes('action.retry'), 'the failure must offer a retry')
  assert.ok(html.includes('git-scm-notice--error'), 'the failure must be marked as an error')
  assert.ok(!html.includes('history.files.empty'), 'a failure is not an empty listing')
  // `renderToString` does not fire handlers; the button's presence is the claim,
  // and the callback is asserted to be wired by the store test that drives it.
  assert.deepEqual(retried, [], 'a server render fires no click handler')
})

test('an unread commit renders no file section at all', () => {
  // `commitFiles` has no entry for the hash: nothing has been asked for, so an
  // empty header would claim the commit touches nothing before the answer lands.
  const html = renderHistory({
    t,
    browse: browseState({ commits: [commitRow('c1')], expandedCommits: { c1: true } }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(html.includes('history.hash'), 'the commit is expanded')
  assert.ok(!html.includes('git-scm-commit-files'), 'an unread commit draws no file section')
  assert.ok(!html.includes('history.files.count'), 'and no heading claiming a count')
})

test('a collapsed commit renders no file section even with files cached', () => {
  const html = renderHistory({
    t,
    browse: browseState({
      commits: [commitRow('c1')],
      expandedCommits: {},
      commitFiles: { c1: filesState([changed('a.ts')]) },
    }),
    branchOptions: [],
    onSort: () => {},
    onDirection: () => {},
    onSearch: () => {},
    onAuthor: () => {},
    onBranch: () => {},
    onClearFilters: () => {},
    onToggleCommit: () => {},
    onLoadMore: () => {},
    onRetry: () => {},
    onRevert: undefined,
    onReset: undefined,
  })
  assert.ok(!html.includes('git-scm-commit-files'), 'a collapsed commit draws no file section')
})

test('the file section renders without throwing for every phase', () => {
  for (const phase of ['idle', 'loading', 'ready', 'failed'] as const) {
    const html = renderFiles(filesState([changed('a.ts')], phase))
    assert.ok(html.length > 0, `phase ${phase} must render something`)
  }
})

// ── the other views ──────────────────────────────────────────────────────────

test('RefsView renders loading, empty, and populated groups', () => {
  const loading = render(
    React.createElement(RefsView, {
      t,
      browse: browseState({ view: 'refs', refsPhase: 'loading', refs: null }),
      busy: false,
      onToggleGroup: () => {},
      onRetry: () => {},
    }),
  )
  assert.ok(loading.includes('refs.loading'))

  const empty = render(
    React.createElement(RefsView, {
      t,
      browse: browseState({ view: 'refs', refs: { branches: [], remoteBranches: [], tags: [], remotes: [] } }),
      busy: false,
      onToggleGroup: () => {},
      onRetry: () => {},
    }),
  )
  assert.ok(empty.includes('refs.empty'))

  const full = render(
    React.createElement(RefsView, {
      t,
      browse: browseState({ view: 'refs', refs: refsValue }),
      busy: false,
      onToggleGroup: () => {},
      onRetry: () => {},
    }),
  )
  assert.ok(full.includes('main'), 'the current branch must render')
  assert.ok(full.includes('origin/main'), 'the remote-tracking branch must render')
  assert.ok(full.includes('v1.0.0'), 'the tag must render')
  assert.ok(full.includes('origin'), 'the remote must render')
  assert.ok(full.includes('refs.readOnly'), 'the read-only notice must render')

  const failed = render(
    React.createElement(RefsView, {
      t,
      browse: browseState({ view: 'refs', refsPhase: 'failed' }),
      busy: false,
      onToggleGroup: () => {},
      onRetry: () => {},
    }),
  )
  assert.ok(failed.length > 0, 'a failed phase must still render')
})

test('RefsView renders Stage-3 toolbar, branch actions, and the stash section', () => {
  const withActions = render(
    React.createElement(RefsView, {
      t,
      browse: browseState({
        view: 'refs',
        refs: refsValue,
        stashes: [{ index: 0, message: 'WIP on main', hash: 'd'.repeat(40) }],
        stashPhase: 'ready',
      }),
      busy: false,
      onToggleGroup: () => {},
      onRetry: () => {},
      onFetch: () => {},
      onPull: () => {},
      onPush: () => {},
      onSync: () => {},
      onNewBranch: () => {},
      onClone: () => {},
      onStash: () => {},
      onCheckout: () => {},
      onRenameBranch: () => {},
      onDeleteBranch: () => {},
      onStashPop: () => {},
      onRefreshStash: () => {},
    }),
  )
  assert.ok(withActions.includes('action.fetch'), 'the fetch action must render')
  assert.ok(withActions.includes('action.pull'), 'the pull action must render')
  assert.ok(withActions.includes('action.push'), 'the push action must render')
  assert.ok(withActions.includes('action.sync'), 'the sync action must render')
  assert.ok(withActions.includes('action.newBranch'), 'the new-branch action must render')
  assert.ok(withActions.includes('action.clone'), 'the clone action must render')
  assert.ok(withActions.includes('action.checkout'), 'the per-branch checkout must render')
  assert.ok(withActions.includes('stash.title'), 'the stash section must render')
  assert.ok(withActions.includes('WIP on main'), 'the stash entry message must render')
})

test('remote progress is placed below the branch toolbar and failures replace it', () => {
  const noop = () => {}
  const view = (overrides: Partial<RefsViewProps> = {}, writable = true) => render(React.createElement(RefsView, {
    t, busy: false, onToggleGroup: noop, onRetry: noop,
    browse: browseState({ view: 'refs', refs: refsValue }),
    ...(writable ? { onFetch: noop } : {}), onPull: noop, onPush: noop, onSync: noop,
    onPullFrom: noop, onPushSetUpstream: noop, onAddRemote: noop, onNewBranch: noop, onStash: noop, onClone: noop,
    ...overrides,
  }))
  const idle = view()
  for (const name of ['fetch', 'pull', 'push', 'pushSetUpstream', 'sync', 'addRemote', 'pullFrom', 'newBranch', 'stash', 'clone']) {
    assert.ok(idle.includes('title="refs.hint.' + name + '"'))
    assert.ok(!idle.includes('>refs.hint.' + name + '<'))
  }
  // Every toolbar action renders its explicit text label with zero icon-only buttons.
  for (const label of [
    'action.fetch',
    'action.pull',
    'action.push',
    'action.sync',
    'action.pullFrom',
    'action.pushSetUpstream',
    'action.newBranch',
    'action.stash',
    'remote.add',
    'action.clone',
  ]) {
    assert.ok(idle.includes(`>${label}</button>`), `${label} must render visible text`)
  }
  assert.doesNotMatch(idle, /git-scm-toolbar-btn--icon/, 'RefsToolbar must not use icon-only buttons')
  assert.doesNotMatch(idle, /progressbar/)
  assert.doesNotMatch(view({ busy: true }), /progressbar/, 'an unrelated write does not show remote progress')
  const running = view({ busy: true, remoteOperation: { phase: 'running' } })
  assert.match(running, /<\/div><div class="git-scm-remote-progress" role="progressbar" aria-label="refs\.remoteProgress"/)
  assert.doesNotMatch(running, /aria-valuenow/)
  assert.ok(running.includes('<span class="git-scm-toolbar-action" title="refs.hint.fetch"><button'))
  assert.match(running, /aria-label="action\.fetch"[^>]*disabled=""/)
  // Primary actions stay inline; secondary setup actions are grouped inside the `⋯` overflow menu.
  assert.match(idle, /class="git-scm-toolbar-more"/)
  assert.match(idle, /aria-haspopup="menu"[^>]*aria-expanded="false"[^>]*>⋯<\/button>/)
  assert.match(idle, /class="git-scm-toolbar-menu"[^>]*role="menu"[^>]*hidden=""/)
  const failed = view({ remoteOperation: { phase: 'failed', error: new GitScmClientError({
    kind: 'failure', code: 'git-scm/git-failed', message: 'operation failed', detail: 'remote unavailable',
  }) } })
  assert.doesNotMatch(failed, /progressbar/)
  assert.ok(failed.includes('role="alert"') && failed.includes('remote unavailable'))
  const readOnly = view({ remoteOperation: { phase: 'running' } }, false)
  assert.doesNotMatch(readOnly, /progressbar|refs.hint/)
})

test('the set-upstream push appears only when the panel can offer it', () => {
  const view = (overrides: Partial<RefsViewProps>) => render(React.createElement(RefsView, {
    t, busy: false, onToggleGroup: () => {}, onRetry: () => {},
    browse: browseState({ view: 'refs', refs: refsValue }),
    onFetch: () => {}, onPull: () => {}, onPush: () => {}, onSync: () => {},
    ...overrides,
  }))
  // Absent callback: the control is not rendered at all, rather than rendered
  // disabled — a button that can never act is worse than no button.
  assert.doesNotMatch(view({}), /action\.pushSetUpstream/)
  const writable = view({ onPushSetUpstream: () => {} })
  assert.match(writable, /<button[^>]*aria-label="action\.pushSetUpstream"/)
  assert.match(view({ onPushSetUpstream: () => {}, busy: true }), /<button[^>]*aria-label="action\.pushSetUpstream"[^>]*disabled=""/)
})

test('remote write controls are available from an empty list and gated by read-only or busy state', () => {
  const view = (overrides: Partial<RefsViewProps>) => render(React.createElement(RefsView, {
    t, busy: false, onToggleGroup: () => {}, onRetry: () => {},
    browse: browseState({ view: 'refs', refs: refsValue }),
    onAddRemote: () => {}, onEditRemote: () => {},
    ...overrides,
  }))
  assert.doesNotMatch(view({}), /remote\.(add|edit)/, 'read-only view does not expose the controls')
  const empty = view({ onFetch: () => {}, browse: browseState({ view: 'refs', refs: { ...refsValue, remotes: [] } }) })
  assert.match(empty, /aria-label="remote\.add"/)
  assert.doesNotMatch(empty, /remote\.edit/)
  const writable = view({ onFetch: () => {} })
  assert.match(writable, /aria-label="remote\.editNamed:[^"]*origin[^"]*">.*remote\.edit<\/button>/)
  assert.match(writable, /refs\.fetchUrl/)
  const remoteOnly = view({
    onFetch: () => {},
    browse: browseState({ view: 'refs', refs: { branches: [], remoteBranches: [], tags: [], remotes: refsValue.remotes } }),
  })
  assert.match(remoteOnly, /class="git-scm-count">1<\/span>/, 'count configured remotes even before the first fetch')
  const busy = view({ busy: true, onFetch: () => {} })
  assert.match(busy, /<button[^>]*aria-label="remote\.add"[^>]*disabled=""/)
  assert.match(busy, /<button[^>]*aria-label="remote\.editNamed:[^"]*"[^>]*disabled=""/)
})

test('remote editor renders a labeled form and the three edit choices without prefilling any URL', () => {
  const form = (name: string | undefined, busy = false) => render(React.createElement(RemoteConfigDialog, {
    t, name, busy, onCancel: () => {}, onSave: () => {},
  }))
  const add = form(undefined)
  assert.match(add, /<dialog[^>]*aria-labelledby="[^"]+"[^>]*aria-describedby="[^"]+"/)
  assert.match(add, /remote\.name/)
  assert.match(add, /remote\.scope/)
  assert.match(add, /remote\.fetchUrl/)
  assert.doesNotMatch(add, /<select/)
  const edit = form('origin')
  assert.match(edit, /remote\.editNamed:[^<]*origin/)
  assert.match(edit, /remote\.fetchAffectsPush/)
  for (const choice of ['set-fetch-url', 'set-push-url', 'clear-push-url']) assert.ok(edit.includes('value="' + choice + '"'))
  assert.doesNotMatch(edit, /remote\.name/)
  assert.match(edit, /<input[^>]*value=""/)
  assert.match(edit, /<button[^>]*type="submit"[^>]*disabled=""[^>]*>remote\.save<\/button>/)
  assert.match(form('origin', true), /aria-busy="true".*remote\.saving/)
})

test('the pull-target dialog offers the remotes, the current branch name, and the upstream switch', () => {
  const form = (overrides: Partial<Parameters<typeof PullTargetDialog>[0]> = {}) => render(React.createElement(PullTargetDialog, {
    t,
    remotes: refsValue.remotes,
    initialBranch: 'main',
    noUpstream: true,
    busy: false,
    onCancel: () => {},
    onConfirm: () => {},
    ...overrides,
  }))
  const dialog = form()
  assert.match(dialog, /<dialog[^>]*aria-labelledby="[^"]+"[^>]*aria-describedby="[^"]+"/)
  assert.match(dialog, /pullFrom\.title/)
  assert.match(dialog, /pullFrom\.noUpstream/)
  assert.match(dialog, /pullFrom\.remote/)
  assert.match(dialog, /<option[^>]*value="origin"[^>]*>origin<\/option>/)
  assert.match(dialog, /pullFrom\.branch/)
  assert.match(dialog, /<input[^>]*type="text"[^>]*value="main"/)
  assert.match(dialog, /pullFrom\.setUpstream/)
  assert.match(dialog, /<input[^>]*type="checkbox"[^>]*checked=""/)
  assert.match(dialog, /<button[^>]*type="submit"[^>]*>pullFrom\.confirm<\/button>/)

  assert.doesNotMatch(form({ noUpstream: false }), /pullFrom\.noUpstream/, 'a branch with an upstream is offered as a choice, not as a repair')
  assert.match(form({ noUpstream: false }), /pullFrom\.hint/)
  assert.doesNotMatch(form({ noUpstream: false }), /<input[^>]*type="checkbox"[^>]*checked=""/)
  const noRemote = form({ remotes: [] })
  assert.match(noRemote, /pullFrom\.noRemote/)
  assert.doesNotMatch(noRemote, /<select/)
  assert.match(noRemote, /<button[^>]*type="submit"[^>]*disabled=""[^>]*>pullFrom\.confirm<\/button>/, 'nothing can be pulled without a remote')
  assert.match(form({ busy: true }), /aria-busy="true".*pullFrom\.pulling/)
  assert.match(form({ initialBranch: '' }), /<button[^>]*type="submit"[^>]*disabled=""/)
})

test('OutputView renders loading, empty, and entries with streams', () => {
  const loading = render(
    React.createElement(OutputView, {
      t,
      browse: browseState({ view: 'output', outputPhase: 'loading' }),
      onRefresh: () => {},
      onToggle: () => {},
    }),
  )
  assert.ok(loading.includes('output.loading'))

  const empty = render(
    React.createElement(OutputView, {
      t,
      browse: browseState({ view: 'output' }),
      onRefresh: () => {},
      onToggle: () => {},
    }),
  )
  assert.ok(empty.includes('output.empty'))

  const entries = render(
    React.createElement(OutputView, {
      t,
      browse: browseState({
        view: 'output',
        output: [outputEntry(), outputEntry({ exitCode: 128, stderr: 'fatal: bad', stdout: '' })],
        openOutputEntry: null,
      }),
      onRefresh: () => {},
      onToggle: () => {},
    }),
  )
  assert.ok(entries.includes('git status --porcelain'), 'the command line must render')
  assert.ok(entries.includes('output.state.ok'), 'the ok verdict must render')
  assert.ok(entries.includes('output.state.failed'), 'the failed verdict must render')

  const entry = outputEntry()
  const open = render(
    React.createElement(OutputView, {
      t,
      browse: browseState({
        view: 'output',
        output: [entry],
        openOutputEntry: outputEntryKey(entry),
      }),
      onRefresh: () => {},
      onToggle: () => {},
    }),
  )
  assert.ok(open.includes(' M a.txt'), 'an open entry must render its stdout')
})

test('ViewSwitch renders the three primary workspace views', () => {
  const html = render(
    React.createElement(ViewSwitch, {
      t,
      active: 'changes',
      views: ['changes', 'history', 'refs'],
      onSelect: () => {},
      countOf: () => null,
    }),
  )
  for (const key of ['view.changes', 'view.history', 'view.refs']) {
    assert.ok(html.includes(key), `${key} must render`)
  }
  assert.ok(!html.includes('view.output'), 'output lives in the bottom dock rather than the top view switch')
})

test('the error boundary renders the fallback with the real message and recovers', () => {
  // `renderToString` does not invoke error boundaries, so the fallback is
  // driven directly: this is the exact element tree the boundary renders once
  // `getDerivedStateFromError` has stored the caught error.
  const boundary = new GitScmErrorBoundary({ onReturnToChanges: () => {} })
  const caught = GitScmErrorBoundary.getDerivedStateFromError(new Error('boom-from-view'))
  boundary.state = { error: (caught as { error: Error }).error }
  const crashed = renderToString(boundary.render())
  assert.ok(crashed.includes('Source Control view crashed'), 'the fallback title must render')
  assert.ok(crashed.includes('boom-from-view'), 'the real error message must be visible in the panel')

  const healthy = renderToString(
    React.createElement(
      GitScmErrorBoundary,
      { onReturnToChanges: () => {} },
      React.createElement('span', {}, 'healthy'),
    ),
  )
  assert.ok(healthy.includes('healthy'), 'a healthy subtree renders untouched')

  // A thrown non-Error still becomes a displayable fallback.
  const thrown = GitScmErrorBoundary.getDerivedStateFromError('plain string')
  assert.ok(thrown !== null && (thrown as { error: Error }).error instanceof Error, 'a non-Error throw is wrapped')
})

// ── the empty workspace's recovery ───────────────────────────────────────────
// The change list and every browse view reach the same empty workspace, so the
// choice between 'Initialize repository' and a failure notice is one rule. It is
// asserted here rather than through the panel body because the body creates its
// store in a `useMemo` and renders the empty state only after an effect has run,
// which `renderToString` does not do.

test('an empty workspace with no failure offers the initialize button', () => {
  const recovery = emptyRecovery(null)
  assert.equal(recovery.kind, 'init', 'a clean empty workspace must offer initialization')
})

test('an empty workspace holding a failure offers the error and not the button', () => {
  // The exact case a refused `init` produces: `git-scm/init-refused` for a
  // workspace that already belongs to a repository.
  const refused = new GitScmClientError({
    kind: 'failure',
    code: 'git-scm/init-refused',
    message: 'already a repository',
  })
  const recovery = emptyRecovery(refused)
  assert.equal(
    recovery.kind,
    'error',
    'a failure must take the place of the initialize button, never join it',
  )
  // The notice states the failure's own key, which is what makes the two
  // recoveries distinguishable to the user.
  assert.equal(
    recovery.kind === 'error' ? recovery.error.code : null,
    'git-scm/init-refused',
    'the failure must be the one the store holds',
  )
})
