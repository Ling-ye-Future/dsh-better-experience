/**
 * Tests for the title bar's busy state: the pure `panelBusy` predicate and the
 * `TitleBar` component's spinning refresh icon.
 *
 * The title bar's refresh control must spin and disable while any read the
 * panel owns is in flight — discovery on the change list, and each browse
 * phase on the history, refs, and output views — because the icon previously
 * only animated on the change list, where `refresh()` sets `discovering`.
 * @module @local/dsh-git-scm/test/client/titlebar-render
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as React from 'react'
import { renderToString } from 'react-dom/server'

import { RefreshIntervalField, TitleBar, panelBusy } from '#lib/client/components.js'
import { GIT_SCM_REFRESH_INTERVALS, intervalKey } from '#lib/client/interval.js'
import { GIT_HISTORY_DEFAULT_FILTERS } from '#lib/client/history.js'
import type { GitBrowseState, GitScmStoreState } from '#lib/client/store.js'
import type { GitScmLocaleKey } from '#lib/client/locales.js'
import type { GitRepositorySnapshot } from '#lib/shared/index.js'

/**
 * React's server renderer escapes text, so a composed string is compared in
 * that form. The auto-refresh badge interpolates a translated interval into a
 * translated sentence, and the resulting JSON-ish params carry quotes that the
 * renderer turns into entities.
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

/** A translate that returns the key, so assertions can name what rendered. */
const t = (key: GitScmLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`

/** The store's browse state, reduced to what `panelBusy` reads. */
function browseState(overrides: Partial<GitBrowseState> = {}): GitBrowseState {
  return {
    view: 'changes',
    repoId: 'a',
    filters: GIT_HISTORY_DEFAULT_FILTERS,
    historyPhase: 'idle',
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
    refsPhase: 'idle',
    refs: null,
    refsError: null,
    collapsedRefGroups: {},
    outputPhase: 'idle',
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

/** The store's state, reduced to what `panelBusy` reads. */
function state(overrides: Partial<GitScmStoreState> = {}): GitScmStoreState {
  const repositories: readonly GitRepositorySnapshot[] = []
  return {
    sessionId: 's',
    discovering: false,
    loaded: false,
    live: false,
    repositories,
    scanTruncated: false,
    workspaceRoot: '',
    error: null,
    collapsedRepositories: {},
    collapsedGroups: {},
    drafts: {},
    draftBodies: {},
    commitGenerations: {},
    identityLibrary: null,
    identityLookups: {},
    identityChoices: {},
    identityRecovery: null,
    savingIdentities: false,
    busy: {},
    remoteOperations: {},
    repositoryErrors: {},
    diff: null,
    showFiles: {},
    browse: browseState(),
    initializing: false,
    refreshIntervalMs: 0,
    ...overrides,
  }
}

test('panelBusy is true while discovery is in flight', () => {
  assert.equal(panelBusy(state({ discovering: true })), true)
})

test('panelBusy is true while each of the four browse phases is loading', () => {
  for (const phase of ['historyPhase', 'refsPhase', 'outputPhase', 'stashPhase'] as const) {
    assert.equal(
      panelBusy(state({ browse: browseState({ [phase]: 'loading' }) })),
      true,
      `${phase} loading must count as busy`,
    )
  }
})

test('panelBusy is false when nothing is in flight', () => {
  assert.equal(panelBusy(state()), false, 'an idle panel is not busy')
})

/**
 * The title bar's props, with every callback inert unless a test says otherwise.
 *
 * Built through one helper so a field added to the bar is wired here once: the
 * interval fields are required, so a test that forgot one would not compile.
 * @param overrides - the fields this test cares about.
 * @returns the bar's props.
 */
function barProps(
  overrides: { busy?: boolean; live?: boolean; refreshIntervalMs?: number } = {},
) {
  return {
    t,
    busy: overrides.busy ?? false,
    live: overrides.live ?? false,
    onRefresh: () => {},
    onExpandAll: () => {},
    onCollapseAll: () => {},
    treeActionsApply: true,
    refreshIntervalMs: overrides.refreshIntervalMs ?? 0,
    onRefreshInterval: () => {},
  }
}

test('TitleBar renders the spinning class when busy and omits it when idle', () => {
  const busy = renderToString(React.createElement(TitleBar, barProps({ busy: true })))
  assert.ok(
    busy.includes('git-scm-iconbutton--spinning'),
    'the refresh icon must spin while busy',
  )
  assert.ok(busy.includes('disabled'), 'the refresh control must be disabled while busy')

  const idle = renderToString(React.createElement(TitleBar, barProps()))
  assert.ok(
    !idle.includes('git-scm-iconbutton--spinning'),
    'the refresh icon must not spin when idle',
  )
})

test('TitleBar renders the auto-refresh badge only while an interval is set', () => {
  // Off draws nothing: the badge marks a mode the user turned on, and a
  // permanently visible 'off' mark would read as a defect rather than a state.
  const off = renderToString(React.createElement(TitleBar, barProps({ refreshIntervalMs: 0 })))
  assert.ok(!off.includes('git-scm-auto'), 'no badge may be drawn while auto refresh is off')

  // The badge names the interval it reports, so the user can tell 30s from 5m
  // without opening the menu.
  const every30s = renderToString(
    React.createElement(TitleBar, barProps({ refreshIntervalMs: 30_000 })),
  )
  assert.ok(every30s.includes('git-scm-auto'), 'the badge must be drawn while an interval is set')
  assert.ok(
    every30s.includes(escaped(t('state.autoRefresh', { interval: t('interval.30s') }))),
    'the badge must name the interval it is reporting',
  )

  // A different interval must produce different copy, or the badge would be a
  // decoration that merely sits next to the truth.
  const every5m = renderToString(
    React.createElement(TitleBar, barProps({ refreshIntervalMs: 300_000 })),
  )
  assert.ok(
    every5m.includes(escaped(t('state.autoRefresh', { interval: t('interval.5m') }))),
    'the badge must follow the interval it is given',
  )
  assert.ok(
    !every5m.includes(t('interval.30s')),
    'the badge must not keep reporting a previous interval',
  )
})

test('the interval picker offers exactly the intervals the store accepts', () => {
  const html = renderToString(
    React.createElement(RefreshIntervalField, { t, refreshIntervalMs: 60_000, onSelect: () => {} }),
  )
  // One option per offered interval: the control and the validator that screens
  // a stored choice share one list, so a value the store would reject cannot be
  // selected here.
  assert.equal(
    (html.match(/<option/g) ?? []).length,
    GIT_SCM_REFRESH_INTERVALS.length,
    'the picker must offer one option per refresh interval',
  )
  for (const ms of GIT_SCM_REFRESH_INTERVALS) {
    assert.ok(html.includes('value="' + ms + '"'), 'the picker must offer ' + ms + 'ms')
    assert.ok(html.includes(t(intervalKey(ms))), 'the picker must label ' + ms + 'ms')
  }
  // The select is controlled, so the interval it was given is the one rendered
  // as selected rather than merely present in the list.
  assert.ok(
    html.includes('value="60000" selected=""'),
    'the picker must mark the interval it was given as the current one',
  )
  assert.ok(
    !html.includes('value="0" selected=""'),
    'the picker must not fall back to off while an interval is set',
  )
  // A value control keeps its own semantics: 'menuitem' would take the listbox
  // away from the keyboard, which is how this control is operated.
  assert.ok(!html.includes('role="menuitem"'), 'the picker must not claim the menuitem role')
  assert.ok(
    html.includes('aria-label="' + t('interval.label') + '"'),
    'the picker must be labelled for assistive technology',
  )
})
