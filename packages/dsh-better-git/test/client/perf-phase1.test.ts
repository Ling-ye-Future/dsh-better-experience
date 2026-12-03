/**
 * Phase 1 (P0) performance & memory-bound regression tests for the git client.
 * @module @local/dsh-git-scm/test/client/perf-phase1
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  MAX_IDLE_SESSION_STORES,
  acquireSessionStore,
  computeInlineDiffs,
  ensureGitScmStyles,
  getSessionStoreCount,
  releaseSessionStore,
  resetSessionStores,
  retainSessionStore,
} from '#lib/client/components.js'
import { parseUnifiedDiff } from '#lib/client/diff.js'
import { hunkGaps, inlineDiff, pairMods } from '#lib/client/diff-view.js'
import type { GitScmFetch } from '#lib/client/http.js'
import {
  COMMIT_FILES_MAX_ENTRIES,
  SHOW_FILES_MAX_BYTES,
  SHOW_FILES_MAX_ENTRIES,
  createGitScmStore,
  groupKey,
  showFileKey,
} from '#lib/client/store.js'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function tick(): Promise<void> {
  await sleep(0)
  await sleep(0)
}

function fakeResponse(value: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ ok: true, value }),
  } as unknown as Response
}

test('SESSION_STORES disposes fallback-signal idle stores after grace period and cancels disposal on remount', async (t) => {
  resetSessionStores()
  t.after(() => resetSessionStores())

  const s1 = acquireSessionStore('perf-s1', undefined, undefined)
  retainSessionStore('perf-s1', s1)
  assert.equal(getSessionStoreCount(), 1)

  // Unmount schedules grace timer; remount before it fires keeps the same store alive.
  releaseSessionStore('perf-s1', s1, 40)
  await sleep(15)
  const s1Again = acquireSessionStore('perf-s1', undefined, undefined)
  assert.equal(s1Again, s1, 'remount within grace period reuses the store')
  retainSessionStore('perf-s1', s1Again)
  await sleep(45)
  assert.equal(getSessionStoreCount(), 1, 'cancelled timer must not evict an active store')

  // Unmount again and let grace timer fire: store is disposed and removed.
  let notified = 0
  s1.subscribe(() => {
    notified += 1
  })
  releaseSessionStore('perf-s1', s1, 25)
  await sleep(55)
  assert.equal(getSessionStoreCount(), 0, 'idle store must be evicted once grace timer elapses')
  // Disposed store dropped all listeners.
  s1.setDraft('a', 'ignored')
  assert.equal(notified, 0, 'evicted store must have been disposed')
})

test('SESSION_STORES LRU-evicts idle fallback-signal sessions above MAX_IDLE_SESSION_STORES while keeping active ones', (t) => {
  resetSessionStores()
  t.after(() => resetSessionStores())

  // Keep one active mounted session that must never be evicted.
  const active = acquireSessionStore('active-session', undefined, undefined)
  retainSessionStore('active-session', active)

  const totalIdle = MAX_IDLE_SESSION_STORES + 4
  for (let i = 0; i < totalIdle; i += 1) {
    const id = `idle-${String(i)}`
    const store = acquireSessionStore(id, undefined, undefined)
    retainSessionStore(id, store)
    releaseSessionStore(id, store, 60_000)
  }

  assert.equal(
    getSessionStoreCount(),
    MAX_IDLE_SESSION_STORES + 1,
    'active session plus at most MAX_IDLE_SESSION_STORES idle sessions remain',
  )
  // Oldest idle sessions were evicted; newest idle sessions remain reusable.
  const newestId = `idle-${String(totalIdle - 1)}`
  const newestBefore = acquireSessionStore(newestId, undefined, undefined)
  assert.equal(getSessionStoreCount(), MAX_IDLE_SESSION_STORES + 1, 'newest idle session was kept')
  assert.ok(newestBefore !== active)
  // Re-acquiring the active session returns the exact same instance.
  assert.equal(acquireSessionStore('active-session', undefined, undefined), active)
})

test('showFiles cache enforces LRU max-entries and max-bytes caps', async () => {
  const fetcher: GitScmFetch = (_input, init) => {
    const body = JSON.parse(String(init.body ?? '{}')) as { rev?: string; path?: string }
    const rev = body.rev ?? 'r0'
    const path = body.path ?? 'f.txt'
    const text = path.startsWith('big-') ? 'x'.repeat(Math.floor(SHOW_FILES_MAX_BYTES / 3)) : `content:${rev}:${path}`
    return Promise.resolve(fakeResponse({ rev, path, text, truncated: false, binary: false, missing: false }))
  }

  const store = createGitScmStore({ sessionId: 's-lru-show', fetcher })
  // Entry-count cap test (touch rev0 so rev1 becomes the LRU victim).
  for (let i = 0; i < SHOW_FILES_MAX_ENTRIES; i += 1) {
    store.showFile('repo', `rev${String(i)}`, 'a.ts')
    await tick()
  }
  assert.equal(Object.keys(store.getSnapshot().showFiles).length, SHOW_FILES_MAX_ENTRIES)
  // Refresh rev0 as most-recently-used.
  store.showFile('repo', 'rev0', 'a.ts')
  // Insert one more entry to trigger eviction.
  store.showFile('repo', 'rev-extra', 'a.ts')
  await tick()

  const afterCountCap = store.getSnapshot().showFiles
  assert.equal(Object.keys(afterCountCap).length, SHOW_FILES_MAX_ENTRIES)
  assert.ok(afterCountCap[showFileKey('rev0', 'a.ts')] !== undefined, 'recently accessed entry survives LRU eviction')
  assert.equal(afterCountCap[showFileKey('rev1', 'a.ts')], undefined, 'oldest untouched entry is evicted')

  // Byte-budget cap test (~4 MiB): 4 entries of ~1.33 MiB each must evict down to <= 4 MiB total.
  for (let i = 0; i < 4; i += 1) {
    store.showFile('repo', `bigrev${String(i)}`, `big-${String(i)}.txt`)
    await tick()
  }
  const afterByteCap = store.getSnapshot().showFiles
  let totalChars = 0
  for (const entry of Object.values(afterByteCap)) totalChars += entry.value?.text.length ?? 0
  assert.ok(totalChars <= SHOW_FILES_MAX_BYTES, `expected total showFiles bytes <= ${SHOW_FILES_MAX_BYTES}, got ${totalChars}`)
  assert.ok(afterByteCap[showFileKey('bigrev3', 'big-3.txt')] !== undefined, 'most recent large entry is retained')
  store.dispose()
})

test('browse.commitFiles enforces LRU cap at COMMIT_FILES_MAX_ENTRIES', async () => {
  const fetcher: GitScmFetch = (input, init) => {
    const body = JSON.parse(String(init.body ?? '{}')) as { commit?: string }
    if (input.endsWith('git.discover')) {
      return Promise.resolve(
        fakeResponse({
          repositories: [
            {
              repoId: 'r1',
              name: 'r1',
              changes: [],
              counts: { staged: 0, worktree: 0, untracked: 0, conflicted: 0 },
              hasStagedChanges: false,
            },
          ],
          scanTruncated: false,
          workspaceRoot: '/w',
        }),
      )
    }
    return Promise.resolve(
      fakeResponse({
        commit: body.commit ?? '',
        files: [{ path: `${body.commit ?? 'x'}.ts`, status: 'modified', additions: 1, deletions: 0 }],
      }),
    )
  }

  const store = createGitScmStore({ sessionId: 's-lru-commits', fetcher })
  store.start()
  await tick()

  for (let i = 0; i < COMMIT_FILES_MAX_ENTRIES + 6; i += 1) {
    store.toggleCommit(`c${String(i)}`)
    await tick()
  }

  const cached = store.getSnapshot().browse.commitFiles
  const keys = Object.keys(cached)
  assert.equal(keys.length, COMMIT_FILES_MAX_ENTRIES, 'commitFiles must stay capped at COMMIT_FILES_MAX_ENTRIES')
  assert.equal(cached['c0'], undefined, 'oldest commit file listing must be LRU evicted')
  assert.ok(cached[`c${String(COMMIT_FILES_MAX_ENTRIES + 5)}`] !== undefined, 'newest commit listing must remain cached')
  store.dispose()
})

test('toggleRepository and toggleGroup delete keys when expanded instead of storing false', () => {
  const store = createGitScmStore({ sessionId: 's-toggle-clean' })

  store.toggleRepository('repo-a')
  assert.equal(store.getSnapshot().collapsedRepositories['repo-a'], true)
  store.toggleRepository('repo-a')
  assert.equal(Object.prototype.hasOwnProperty.call(store.getSnapshot().collapsedRepositories, 'repo-a'), false)

  const gk = groupKey('repo-a', 'worktree')
  store.toggleGroup('repo-a', 'worktree')
  assert.equal(store.getSnapshot().collapsedGroups[gk], true)
  store.toggleGroup('repo-a', 'worktree')
  assert.equal(Object.prototype.hasOwnProperty.call(store.getSnapshot().collapsedGroups, gk), false)
  store.dispose()
})

test('computeInlineDiffs invokes inlineDiff strictly once per modified pair and hunkGaps matches paired rows', () => {
  const diffText = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1234567..89abcde 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,4 +1,4 @@',
    '-const alpha = 1;',
    '-const beta = 2;',
    '+const alpha = 10;',
    '+const beta = 20;',
    ' const keep = true;',
    '@@ -25,2 +25,2 @@',
    '-return alpha;',
    '+return beta;',
  ].join('\n')

  const lines = parseUnifiedDiff(diffText)
  const rows = pairMods(lines)
  let calls = 0
  const map = computeInlineDiffs(rows, (oldText, newText) => {
    calls += 1
    return inlineDiff(oldText, newText)
  })

  // 3 modified pairs total across both hunks -> exactly 3 calls (not 6).
  assert.equal(calls, 3, 'inlineDiff must run once per modified pair, not twice')
  assert.equal(map.size, 3)

  // hunkGaps works identically on raw lines or paired rows without duplicate pairing.
  assert.deepEqual(hunkGaps(rows), hunkGaps(lines))
  assert.equal(hunkGaps(rows).length, 1)
})

test('ensureGitScmStyles injects a singleton style element once per document and caches the handle', () => {
  let queryCount = 0
  const appended: Array<{ attrs: Record<string, string>; textContent: string; isConnected: boolean }> = []
  const fakeDoc = {
    head: {
      querySelector() {
        queryCount += 1
        return null
      },
      appendChild(el: { attrs: Record<string, string>; textContent: string; isConnected: boolean }) {
        el.isConnected = true
        appended.push(el)
      },
    },
    createElement() {
      const attrs: Record<string, string> = {}
      return {
        attrs,
        textContent: '',
        isConnected: false,
        setAttribute(k: string, v: string) {
          attrs[k] = v
        },
      }
    },
  } as unknown as Document

  ensureGitScmStyles(fakeDoc)
  ensureGitScmStyles(fakeDoc)
  ensureGitScmStyles(fakeDoc)

  assert.equal(appended.length, 1, 'style tag must be injected once')
  assert.equal(appended[0]?.attrs['data-plugin-css'], 'dsh-better-git')
  assert.equal(queryCount, 1, 'repeat calls must hit the WeakMap cache without querying the DOM')
})
