/**
 * Render and workflow tests for the unified native `<dialog>` modals and the
 * UI overhaul enhancements (filename-first paths, Changes tree mode, Diff
 * word-wrap, collapsed file-header meta rows, and in-diff auto-advance).
 * @module @local/dsh-git-scm/test/client/dialogs-render
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as React from 'react'
import { renderToString } from 'react-dom/server'

import { areaDiffEntries, nextDiffNeighbor } from '#lib/client/changes.js'
import { buildPathTree, visiblePathTreeRows } from '#lib/client/commit-files.js'
import { CommitBox, CommitIdentityControl, DiffPanel } from '#lib/client/components.js'
import {
  BranchFormDialog,
  CloneDialog,
  DeleteBranchDialog,
  DiscardDialog,
  ManageIdentitiesDialog,
  NewBranchDialog,
  PullTargetDialog,
  RemoteConfigDialog,
  ResetDialog,
  RevertDialog,
  StashDialog,
} from '#lib/client/dialogs.js'
import { OutputDock, ViewSwitch } from '#lib/client/browse.js'
import { LONG_LINE_THRESHOLD } from '#lib/client/diff-view.js'
import type { GitScmLocaleKey } from '#lib/client/locales.js'
import { createGitScmStore, identityScopeKey, type GitScmDiffState } from '#lib/client/store.js'
import { GIT_SCM_CSS } from '#lib/client/styles.js'
import { GIT_SCM_ROUTES, type GitChangeEntry, type GitRepositorySnapshot } from '#lib/shared/index.js'

const t = (key: GitScmLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`

test('every modal dialog renders a native <dialog> with aria-labelledby and aria-describedby', () => {
  const dummyStore = createGitScmStore({
    sessionId: 'test',
    fetcher: async () => Response.json({ ok: true, value: { repositories: [], scanTruncated: false, workspaceRoot: '' } }),
  })
  try {
    const dialogs: readonly [string, React.ReactElement][] = [
      [
        'DiscardDialog (single)',
        React.createElement(DiscardDialog, {
          t,
          request: { repoId: '.', paths: ['src/index.ts'] },
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'DiscardDialog (multiple)',
        React.createElement(DiscardDialog, {
          t,
          request: { repoId: '.', paths: ['a.ts', 'b.ts', 'c.ts'] },
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'NewBranchDialog',
        React.createElement(NewBranchDialog, {
          t,
          startOptions: ['main', 'develop'],
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'BranchFormDialog',
        React.createElement(BranchFormDialog, {
          t,
          title: 'Rename main',
          nameField: 'Name',
          initialName: 'main',
          confirmLabel: 'Confirm',
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'DeleteBranchDialog',
        React.createElement(DeleteBranchDialog, {
          t,
          name: 'feature/ui',
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'CloneDialog',
        React.createElement(CloneDialog, {
          t,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'StashDialog',
        React.createElement(StashDialog, {
          t,
          hasUntracked: true,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'RevertDialog',
        React.createElement(RevertDialog, {
          t,
          hash: '1234567890abcdef',
          subject: 'feat: polish sidebar',
          merge: true,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'ResetDialog (hard)',
        React.createElement(ResetDialog, {
          t,
          hash: '1234567890abcdef',
          subject: 'feat: polish sidebar',
          initialMode: 'hard',
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'RemoteConfigDialog',
        React.createElement(RemoteConfigDialog, {
          t,
          name: undefined,
          busy: false,
          onCancel: () => {},
          onSave: () => {},
        }),
      ],
      [
        'PullTargetDialog',
        React.createElement(PullTargetDialog, {
          t,
          remotes: [{ name: 'origin', fetchUrl: 'https://example.invalid/repo.git', pushUrl: 'https://example.invalid/repo.git' }],
          initialBranch: 'main',
          noUpstream: false,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ],
      [
        'ManageIdentitiesDialog',
        React.createElement(ManageIdentitiesDialog, {
          t,
          store: dummyStore,
          repoId: '.',
          library: { profiles: [], revision: 'r1', canManage: true },
          busy: false,
          onCancel: () => {},
        }),
      ],
    ]

    for (const [label, element] of dialogs) {
      const html = renderToString(element)
      assert.match(
        html,
        /^<dialog[^>]*class="git-scm-modal git-scm-remote-dialog"[^>]*aria-labelledby="[^"]+"[^>]*aria-describedby="[^"]+"/,
        `${label} must render a native <dialog> with aria-labelledby and aria-describedby`,
      )
      assert.doesNotMatch(html, /git-scm-modal-box/, `${label} must not reference retired .git-scm-modal-box`)
    }

    // Hard reset requires explicit acknowledgement before confirming.
    const hardReset = renderToString(dialogs.find(([name]) => name === 'ResetDialog (hard)')![1])
    assert.match(hardReset, /dialog\.reset\.hardWarning/)
    assert.match(hardReset, /git-scm-button--danger" disabled=""/)
  } finally {
    dummyStore.dispose()
  }
})

test('stylesheet separates .git-scm-commit-box from .git-scm-commit and contains zero literal colours', () => {
  assert.ok(GIT_SCM_CSS.includes('.git-scm-commit-box'), 'CommitBox must have its own non-colliding class')
  assert.ok(GIT_SCM_CSS.includes('--git-scm-lane-color-0'), 'multi-lane theme palette must be declared')
  assert.match(
    GIT_SCM_CSS,
    /\.git-scm-graph-svg\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;/,
    'graph SVG must be absolutely positioned so its viewBox never inflates row height',
  )
  assert.doesNotMatch(GIT_SCM_CSS, /#[0-9a-fA-F]{3,8}\b/, 'no hex colour literals allowed in stylesheet')
  assert.doesNotMatch(GIT_SCM_CSS, /\brgba?\s*\(|\bhsla?\s*\(/, 'no rgb/hsl literals allowed in stylesheet')
})

test('CommitBox collapses empty description by default and auto-opens when body is populated', () => {
  const snapshot: GitRepositorySnapshot = {
    repoId: '.',
    name: 'repo',
    changes: [{ path: 'src/a.ts', area: 'staged', status: 'modified' }],
    counts: { staged: 1, worktree: 0, untracked: 0, conflicted: 0 },
    hasStagedChanges: true,
  }
  const store = createGitScmStore({
    sessionId: 's',
    fetcher: async () => Response.json({ ok: true, value: { repositories: [snapshot], scanTruncated: false, workspaceRoot: '/w' } }),
  })
  try {
    const closedHtml = renderToString(
      React.createElement(CommitBox, {
        store,
        t,
        snapshot,
        draft: '',
        busy: false,
        onDraft: () => {},
        onCommit: () => {},
      }),
    )
    assert.ok(closedHtml.includes('git-scm-commit-box'), 'uses .git-scm-commit-box')
    assert.ok(closedHtml.includes('git-scm-commit-subbar'), 'places body toggle and identity pill in a single subbar')
    assert.match(
      closedHtml,
      /<textarea[^>]*class="git-scm-commit-input git-scm-commit-description"[^>]*hidden=""/,
      'empty body textarea starts hidden',
    )
    assert.ok(closedHtml.includes('commit.addBody'), 'offers Add description toggle')

    store.setBody('.', 'Detailed explanation')
    const openHtml = renderToString(
      React.createElement(CommitBox, {
        store,
        t,
        snapshot,
        draft: 'feat: ui',
        busy: false,
        onDraft: () => {},
        onCommit: () => {},
      }),
    )
    assert.doesNotMatch(
      openHtml,
      /<textarea[^>]*class="git-scm-commit-input git-scm-commit-description"[^>]*hidden=""/,
      'populated body un-hides description textarea automatically',
    )
    assert.ok(openHtml.includes('commit.hideBody'), 'offers Hide description toggle when open')
  } finally {
    store.dispose()
  }
})

test('generic path tree groups GitChangeEntry items into collapsible folders', () => {
  const entries: readonly GitChangeEntry[] = [
    { path: 'README.md', area: 'worktree', status: 'modified' },
    { path: 'src/client/styles.ts', area: 'worktree', status: 'modified' },
    { path: 'src/client/icons.ts', area: 'worktree', status: 'added' },
  ]
  const tree = buildPathTree(entries)
  const allRows = visiblePathTreeRows(tree, new Set())
  assert.deepEqual(
    allRows.map((r) => `${r.depth}:${r.node.kind}:${r.node.name}`),
    ['0:dir:src', '1:dir:client', '2:file:icons.ts', '2:file:styles.ts', '0:file:README.md'],
  )
  const collapsedRows = visiblePathTreeRows(tree, new Set(['src/client']))
  assert.deepEqual(
    collapsedRows.map((r) => `${r.depth}:${r.node.kind}:${r.node.name}:${String(r.collapsed)}`),
    ['0:dir:src:false', '1:dir:client:true', '0:file:README.md:false'],
  )
})

test('nextDiffNeighbor steps forward, falls back backward, and returns null when empty', () => {
  const mk = (path: string, area: GitChangeEntry['area'] = 'worktree', status: GitChangeEntry['status'] = 'modified'): GitChangeEntry => ({
    path,
    area,
    status,
  })
  const before = [mk('a.ts'), mk('b.ts'), mk('c.ts'), mk('new.ts', 'worktree', 'untracked')]

  // Staging middle file `b.ts` -> moves to `c.ts` in the same group.
  const afterMiddle = [mk('b.ts', 'staged'), mk('a.ts'), mk('c.ts'), mk('new.ts', 'worktree', 'untracked')]
  assert.equal(nextDiffNeighbor(before, afterMiddle, 'b.ts', 'worktree')?.path, 'c.ts')

  // Staging last tracked file `c.ts` -> falls back to `b.ts` in the same group.
  const afterLast = [mk('c.ts', 'staged'), mk('a.ts'), mk('b.ts'), mk('new.ts', 'worktree', 'untracked')]
  assert.equal(nextDiffNeighbor(before, afterLast, 'c.ts', 'worktree')?.path, 'b.ts')

  // Staging only remaining tracked file -> falls through to remaining untracked file in worktree area.
  const afterTrackedDone = [mk('new.ts', 'worktree', 'untracked')]
  assert.equal(nextDiffNeighbor([mk('a.ts'), mk('new.ts', 'worktree', 'untracked')], afterTrackedDone, 'a.ts', 'worktree')?.path, 'new.ts')

  // All worktree files staged -> returns null so DiffPanel closes back to Changes.
  assert.equal(nextDiffNeighbor([mk('a.ts')], [mk('a.ts', 'staged')], 'a.ts', 'worktree'), null)
  assert.deepEqual(areaDiffEntries(before, 'worktree').map((e) => e.path), ['a.ts', 'b.ts', 'c.ts', 'new.ts'])
})

test('store auto-advances open working-tree diff on stage and closes when last file is staged', async (ctx) => {
  const initialChanges: readonly GitChangeEntry[] = [
    { path: 'first.ts', area: 'worktree', status: 'modified' },
    { path: 'second.ts', area: 'worktree', status: 'modified' },
  ]
  let currentChanges = initialChanges
  const makeSnapshot = (changes: readonly GitChangeEntry[]): GitRepositorySnapshot => ({
    repoId: '.',
    name: 'repo',
    changes,
    counts: {
      staged: changes.filter((c) => c.area === 'staged').length,
      worktree: changes.filter((c) => c.area === 'worktree').length,
      untracked: 0,
      conflicted: 0,
    },
    hasStagedChanges: changes.some((c) => c.area === 'staged'),
  })

  const store = createGitScmStore({
    sessionId: 's',
    fetcher: async (input, init) => {
      const path = '/' + input
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if (path === GIT_SCM_ROUTES.discover) {
        return Response.json({ ok: true, value: { repositories: [makeSnapshot(currentChanges)], scanTruncated: false, workspaceRoot: '/w' } })
      }
      if (path === GIT_SCM_ROUTES.diff) {
        return Response.json({
          ok: true,
          value: { path: String(body['path']), area: 'worktree', text: '@@ -1 +1 @@\n-old\n+new', truncated: false, binary: false },
        })
      }
      if (path === GIT_SCM_ROUTES.stage) {
        const stagedPaths = body['paths'] as readonly string[]
        currentChanges = currentChanges.map((entry) =>
          stagedPaths.includes(entry.path) ? { ...entry, area: 'staged' } : entry,
        )
        return Response.json({ ok: true, value: { applied: true, repository: makeSnapshot(currentChanges) } })
      }
      throw new Error(`Unexpected route ${path}`)
    },
  })
  ctx.after(() => store.dispose())
  const flush = async (): Promise<void> => {
    await new Promise<void>((r) => setImmediate(r))
    await new Promise<void>((r) => setImmediate(r))
  }

  store.start()
  await flush()
  store.openDiff('.', 'first.ts', 'worktree')
  await flush()
  assert.equal(store.getSnapshot().diff?.path, 'first.ts')

  // Stage first.ts while viewing its diff -> auto-advances to second.ts!
  store.stage('.', ['first.ts'])
  await flush()
  assert.equal(store.getSnapshot().diff?.path, 'second.ts')

  // Stage second.ts (the last remaining worktree file) -> closes DiffPanel back to Changes!
  store.stage('.', ['second.ts'])
  await flush()
  assert.equal(store.getSnapshot().diff, null)
})

test('DiffPanel folds leading meta lines into <details>, supports word wrap, and renders inline review actions', () => {
  const longLine = 'x'.repeat(LONG_LINE_THRESHOLD + 30)
  const diffText = [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1111111..2222222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,1 +1,1 @@',
    `-${longLine}`,
    `+${longLine}y`,
  ].join('\n')

  const state: GitScmDiffState = {
    repoId: '.',
    path: 'src/app.ts',
    area: 'worktree',
    commit: null,
    commitFiles: [],
    phase: 'ready',
    value: { path: 'src/app.ts', area: 'worktree', text: diffText, truncated: false, binary: false },
    error: null,
  }

  const unwrapped = renderToString(
    React.createElement(DiffPanel, {
      t,
      diff: state,
      siblingFiles: [
        { path: 'src/app.ts', status: 'modified' },
        { path: 'src/other.ts', status: 'added' },
      ],
      wordWrap: false,
      onBack: () => {},
      onSelectFile: () => {},
      onStage: () => {},
      onDiscard: () => {},
    }),
  )
  assert.match(unwrapped, /<details class="git-scm-diff-meta-details"><summary>diff\.metaSummary:\{&quot;count&quot;:4\}<\/summary>/)
  assert.ok(unwrapped.includes('git-scm-diff-fold'), 'unwrapped over-long line folds at threshold')
  assert.ok(unwrapped.includes('diff.prevFile') && unwrapped.includes('diff.nextFile'), 'renders Prev/Next file steppers for working-tree siblings')
  assert.ok(unwrapped.includes('action.stage') && unwrapped.includes('action.discard'), 'renders inline Stage and Discard controls')

  const wrapped = renderToString(
    React.createElement(DiffPanel, {
      t,
      diff: state,
      wordWrap: true,
      onBack: () => {},
      onSelectFile: undefined,
    }),
  )
  assert.ok(wrapped.includes('git-scm-diff-lines--wrap'), 'wordWrap adds wrap modifier class')
  assert.ok(!wrapped.includes('git-scm-diff-fold'), 'wordWrap renders full line text without fold ellipsis')
})

test('ViewSwitch marks Output badge with error modifier class', () => {
  const html = renderToString(
    React.createElement(ViewSwitch, {
      t,
      active: 'changes',
      views: ['changes', 'history', 'refs', 'output'],
      onSelect: () => {},
      countOf: (view) => (view === 'changes' ? 3 : view === 'output' ? 2 : null),
    }),
  )
  assert.match(html, /class="git-scm-view-count"[^>]*>3<\/span>/)
  assert.match(html, /class="git-scm-view-count git-scm-view-count--error"[^>]*>2<\/span>/)
})

test('CommitIdentityControl renders pure-text author pill states without double colons or avatar icon', async (ctx) => {
  const snapshot: GitRepositorySnapshot = {
    repoId: '.',
    name: 'repo',
    changes: [{ path: 'a.ts', area: 'staged', status: 'modified' }],
    counts: { staged: 1, worktree: 0, untracked: 0, conflicted: 0 },
    hasStagedChanges: true,
  }
  let defaultAuthor: { readonly name: string; readonly email: string } | null = {
    name: 'Developer',
    email: 'dev@example.invalid',
  }
  const savedProfile = { id: '11111111-1111-4111-8111-111111111111', name: 'Work Bot', email: 'work@example.invalid' }

  const store = createGitScmStore({
    sessionId: 's',
    fetcher: async (input) => {
      const path = '/' + input
      if (path === GIT_SCM_ROUTES.discover) {
        return Response.json({ ok: true, value: { repositories: [snapshot], scanTruncated: false, workspaceRoot: '/w' } })
      }
      if (path === GIT_SCM_ROUTES.identity) {
        return Response.json({
          ok: true,
          value: {
            profiles: [savedProfile],
            revision: 'r1',
            canManage: true,
            defaultIdentity: defaultAuthor,
          },
        })
      }
      throw new Error(`Unexpected route ${path}`)
    },
  })
  ctx.after(() => store.dispose())
  const flush = async (): Promise<void> => {
    await new Promise<void>((r) => setImmediate(r))
    await new Promise<void>((r) => setImmediate(r))
  }

  store.start()
  await flush()
  store.loadIdentities('.')
  await flush()

  // 1. Default ready state: shows bare author name, single chevron SVG only (no avatar SVG), no raw <details>.
  const defaultHtml = renderToString(
    React.createElement(CommitIdentityControl, { t, store, repoId: '.', busy: false }),
  )
  assert.ok(defaultHtml.includes('<span class="git-scm-identity-pill-name">Developer</span>'))
  assert.doesNotMatch(defaultHtml, /<details/, 'must not use raw <details> disclosure')
  assert.equal((defaultHtml.match(/<svg/g) ?? []).length, 1, 'only the tiny caret chevron SVG may render')

  // 2. Per-commit override state: highlights with --override and renders onceBadge.
  store.selectIdentity('.', { identityId: savedProfile.id, libraryRevision: 'r1' })
  const overrideHtml = renderToString(
    React.createElement(CommitIdentityControl, { t, store, repoId: '.', busy: false }),
  )
  assert.ok(overrideHtml.includes('git-scm-identity-pill--override'))
  assert.ok(overrideHtml.includes('<span class="git-scm-identity-pill-name">Work Bot</span>'))
  assert.ok(overrideHtml.includes('identity.onceBadge'))

  // 3. Unconfigured Git default state: warns with --warn and identity.unconfigured.
  store.selectIdentity('.', null)
  defaultAuthor = null
  store.loadIdentities('.', true)
  await flush()
  const missingHtml = renderToString(
    React.createElement(CommitIdentityControl, { t, store, repoId: '.', busy: false }),
  )
  assert.ok(missingHtml.includes('git-scm-identity-pill--warn'))
  assert.ok(missingHtml.includes('identity.unconfigured'))
})

test('store.setDefaultIdentity persists repo-local default, clears redundant override, and records partial write recovery', async (ctx) => {
  const snapshot: GitRepositorySnapshot = {
    repoId: '.',
    name: 'repo',
    changes: [],
    counts: { staged: 0, worktree: 0, untracked: 0, conflicted: 0 },
    hasStagedChanges: false,
  }
  const profile = { id: '22222222-2222-4222-8222-222222222222', name: 'Repo Lead', email: 'lead@example.invalid' }
  let saveOk = true

  const store = createGitScmStore({
    sessionId: 's',
    fetcher: async (input, init) => {
      const path = '/' + input
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if (path === GIT_SCM_ROUTES.discover) {
        return Response.json({ ok: true, value: { repositories: [snapshot], scanTruncated: false, workspaceRoot: '/w' } })
      }
      if (path === GIT_SCM_ROUTES.refresh) {
        return Response.json({ ok: true, value: snapshot })
      }
      if (path === GIT_SCM_ROUTES.identity && body['action'] === 'read') {
        return Response.json({
          ok: true,
          value: { profiles: [profile], revision: 'r1', canManage: true, defaultIdentity: null },
        })
      }
      if (path === GIT_SCM_ROUTES.identity && body['action'] === 'set-default') {
        const chosen = body['identity'] as { readonly name: string; readonly email: string }
        return Response.json({
          ok: true,
          value: { identitySaved: saveOk, defaultIdentity: saveOk ? chosen : null },
        })
      }
      throw new Error(`Unexpected route ${path}`)
    },
  })
  ctx.after(() => store.dispose())
  const flush = async (): Promise<void> => {
    await new Promise<void>((r) => setImmediate(r))
    await new Promise<void>((r) => setImmediate(r))
  }

  store.start()
  await flush()
  store.loadIdentities('.')
  await flush()
  store.selectIdentity('.', { identityId: profile.id, libraryRevision: 'r1' })
  assert.equal(store.getSnapshot().identityChoices[identityScopeKey('.')]?.identityId, profile.id)

  // Setting the exact same identity as repository default updates lookup and clears redundant one-off override.
  store.setDefaultIdentity('.', { name: profile.name, email: profile.email })
  await flush()
  const lookup = store.getSnapshot().identityLookups[identityScopeKey('.')]
  assert.deepEqual(lookup, { phase: 'ready', defaultIdentity: { name: profile.name, email: profile.email } })
  assert.equal(store.getSnapshot().identityChoices[identityScopeKey('.')], undefined)
  assert.equal(store.getSnapshot().identityRecovery, null)

  // Partial write failure populates identityRecovery so retry banner surfaces.
  saveOk = false
  store.setDefaultIdentity('.', { name: 'Other', email: 'other@example.invalid' })
  await flush()
  assert.deepEqual(store.getSnapshot().identityRecovery, {
    repoId: '.',
    identity: { name: 'Other', email: 'other@example.invalid' },
  })
})

test('ManageIdentitiesDialog renders visual identity cards, default badge, and set-default action without <select>', () => {
  const store = createGitScmStore({
    sessionId: 's',
    fetcher: async () => Response.json({ ok: true, value: { repositories: [], scanTruncated: false, workspaceRoot: '' } }),
  })
  try {
    const emptyHtml = renderToString(
      React.createElement(ManageIdentitiesDialog, {
        t,
        store,
        repoId: '.',
        library: { profiles: [], revision: 'r1', canManage: true },
        busy: false,
        onCancel: () => {},
      }),
    )
    assert.doesNotMatch(emptyHtml, /<select/, 'visual manager replaces the old <select> switcher')
    assert.ok(emptyHtml.includes('identity.emptyLibrary'))

    const populatedHtml = renderToString(
      React.createElement(ManageIdentitiesDialog, {
        t,
        store,
        repoId: '.',
        library: {
          profiles: [
            { id: 'p1', name: 'Alice', email: 'alice@example.invalid' },
            { id: 'p2', name: 'Bob', email: 'bob@example.invalid' },
          ],
          revision: 'r2',
          canManage: true,
        },
        defaultIdentity: { name: 'Alice', email: 'alice@example.invalid' },
        busy: false,
        onCancel: () => {},
      }),
    )
    assert.ok(populatedHtml.includes('Alice') && populatedHtml.includes('&lt;alice@example.invalid&gt;'))
    assert.ok(populatedHtml.includes('Bob') && populatedHtml.includes('&lt;bob@example.invalid&gt;'))
    assert.ok(populatedHtml.includes('identity.isRepoDefault'), 'marks matching profile as repo default')
    assert.ok(populatedHtml.includes('identity.setRepoDefault'), 'offers Set default on non-default profile')
  } finally {
    store.dispose()
  }
})

test('OutputDock renders collapsed error badge, expanded sash/entries, and auto-refreshes output after mutations', async (ctx) => {
  const snapshot: GitRepositorySnapshot = {
    repoId: '.',
    name: 'repo',
    changes: [{ path: 'file.ts', area: 'worktree', status: 'modified' }],
    counts: { staged: 0, worktree: 1, untracked: 0, conflicted: 0 },
    hasStagedChanges: false,
  }
  let outputReads = 0

  const store = createGitScmStore({
    sessionId: 's',
    fetcher: async (input) => {
      const path = '/' + input
      if (path === GIT_SCM_ROUTES.discover) {
        return Response.json({ ok: true, value: { repositories: [snapshot], scanTruncated: false, workspaceRoot: '/w' } })
      }
      if (path === GIT_SCM_ROUTES.output) {
        outputReads += 1
        return Response.json({
          ok: true,
          value: {
            entries: [
              { at: 10, args: ['push'], exitCode: 1, stdout: '', stderr: 'rejected', durationMs: 12, timedOut: false },
            ],
          },
        })
      }
      if (path === GIT_SCM_ROUTES.stage) {
        return Response.json({
          ok: true,
          value: {
            applied: true,
            repository: {
              ...snapshot,
              changes: [{ path: 'file.ts', area: 'staged', status: 'modified' }],
              counts: { staged: 1, worktree: 0, untracked: 0, conflicted: 0 },
              hasStagedChanges: true,
            },
          },
        })
      }
      throw new Error(`Unexpected route ${path}`)
    },
  })
  ctx.after(() => store.dispose())
  const flush = async (): Promise<void> => {
    await new Promise<void>((r) => setImmediate(r))
    await new Promise<void>((r) => setImmediate(r))
  }

  store.start()
  await flush()
  assert.equal(outputReads, 0, 'closed dock does not fetch output eagerly')

  // Collapsed bar still lights up error badge when hasRecentFailure is true.
  const collapsedWithFailure = renderToString(
    React.createElement(OutputDock, {
      t,
      browse: store.getSnapshot().browse,
      open: false,
      hasRecentFailure: true,
      onToggleOpen: () => {},
      onRefresh: () => {},
      onToggleEntry: () => {},
    }),
  )
  assert.ok(collapsedWithFailure.includes('output.dockTitle'))
  assert.match(collapsedWithFailure, /git-scm-view-count--error">1<\/span>/)
  assert.doesNotMatch(collapsedWithFailure, /git-scm-output-sash/, 'collapsed dock hides resize sash and body')

  // Opening the drawer fetches output; subsequent stage mutation automatically refreshes output!
  store.toggleOutputDrawer()
  await flush()
  assert.equal(store.getSnapshot().browse.outputOpen, true)
  assert.equal(outputReads, 1)

  store.stage('.', ['file.ts'])
  await flush()
  assert.equal(outputReads, 2, 'mutations while OutputDock is open auto-refresh Git output')

  const expandedHtml = renderToString(
    React.createElement(OutputDock, {
      t,
      browse: store.getSnapshot().browse,
      open: true,
      onToggleOpen: () => {},
      onRefresh: () => {},
      onToggleEntry: () => {},
    }),
  )
  assert.ok(expandedHtml.includes('git-scm-output-sash'), 'expanded dock renders drag resize handle')
  assert.ok(expandedHtml.includes('output.refresh'), 'expanded dock offers refresh button')
  assert.ok(expandedHtml.includes('git push'), 'expanded dock renders command log rows')
})
