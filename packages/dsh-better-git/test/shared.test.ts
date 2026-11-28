/**
 * Contract tests for the shared wire module.
 *
 * These run on the built `lib/` output with Node's built-in test runner and
 * `assert`, so the suite adds no dependency. Their job is to freeze the parts of
 * the contract both halves must not drift on: the route table, the envelope
 * helpers, and the fact that every value crossing the carrier is JSON-safe.
 *
 * The transport is HTTP routes on Connection's `/api` channel, not a Typert
 * Remote namespace, so what matters here is the route shape rather than a
 * method-name list.
 * @module @local/dsh-git-scm/test/shared
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  GIT_SCM_API_PREFIX,
  GIT_SCM_LOCALE_NS,
  GIT_SCM_MAX_DIFF_BYTES,
  GIT_SCM_MAX_REQUEST_BYTES,
  GIT_SCM_ROUTES,
  GIT_SCM_SCAN_LIMITS,
  GIT_SCM_SKIPPED_DIRECTORIES,
  GIT_SCM_TAB_ID,
  GIT_SCM_TAB_KIND,
  gitScmFailure,
  gitScmSuccess,
} from '#lib/shared/index.js'

test('the plugin identity values are the ones the tab system looks up', () => {
  assert.equal(GIT_SCM_TAB_ID, '@local/dsh-better-git')
  assert.equal(GIT_SCM_TAB_KIND, 'git')
  assert.equal(GIT_SCM_LOCALE_NS, 'gitScm')
})

test('the contract lists exactly the supported routes', () => {
  // Alphabetical, because `deepEqual` compares arrays element-wise: the stage
  // grouping lives in the comments, not in the order.
  assert.deepEqual(Object.keys(GIT_SCM_ROUTES).sort(), [
    'branchCreate', // Stage 3.
    'branchDelete', // Stage 3.
    'branchRename', // Stage 3.
    'checkout', // Stage 3.
    'clone', // Stage 3.
    'commit', // Stage 1.
    'commitDiff', // Stage 1.
    'commitFiles', // Stage 1.
    'commitWithIdentity',
    'diff', // Stage 1.
    'discard', // Stage 1.
    'discover', // Stage 1.
    'fetch', // Stage 3.
    'generateCommitMessage', // AI suggestion.
    'identity',
    'init', // Stage 6.
    'initWithIdentity',
    'log', // Stage 2.
    'output', // Stage 2.
    'pull', // Stage 3.
    'push', // Stage 3.
    'refresh', // Stage 1.
    'refs', // Stage 2.
    'remoteConfig', // Repository remote addresses.
    'reset', // Stage 5.
    'revert', // Stage 5.
    'showFile', // Stage 7.
    'stage', // Stage 1.
    'stash', // Stage 3.
    'stashList', // Stage 3.
    'stashPop', // Stage 3.
    'sync', // Stage 3.
    'unstage', // Stage 1.
  ])
})

test('every route lives under /api and matches the segment grammar', () => {
  // Connection rejects a Fetch route whose path does not resolve to an endpoint
  // on its channel, and every path segment must match the wire grammar. A route
  // that fails this would throw at registration time in the Host.
  const segment = /^[A-Za-z0-9_$.-]+$/
  for (const [name, path] of Object.entries(GIT_SCM_ROUTES)) {
    assert.ok(path.startsWith(`${GIT_SCM_API_PREFIX}/`), `${name} must live under ${GIT_SCM_API_PREFIX}`)
    const segments = path.slice(GIT_SCM_API_PREFIX.length + 1).split('/')
    for (const part of segments) {
      assert.match(part, segment, `${name} segment ${JSON.stringify(part)} must match the wire grammar`)
    }
    assert.equal(path.endsWith('/'), false, `${name} must not end with a slash`)
  }
})

test('route paths are unique', () => {
  const paths = Object.values(GIT_SCM_ROUTES)
  assert.equal(new Set(paths).size, paths.length, 'two routes must not claim one path')
})

test('a failure envelope is JSON-round-trippable and carries a scoped code', () => {
  const failure = gitScmFailure('git-scm/git-failed', 'exit 1', 'fatal: bad revision')
  assert.equal(failure.ok, false)
  assert.match(failure.code, /^git-scm\//)
  assert.equal(failure.detail, 'fatal: bad revision')
  assert.deepEqual(JSON.parse(JSON.stringify(failure)), failure)
})

test('a failure envelope omits an absent detail rather than carrying undefined', () => {
  const failure = gitScmFailure('git-scm/no-repository', 'none found')
  assert.deepEqual(Object.keys(failure).sort(), ['code', 'message', 'ok'])
  assert.deepEqual(JSON.parse(JSON.stringify(failure)), failure)
})

test('a success envelope is JSON-round-trippable', () => {
  const success = gitScmSuccess({ repositories: [], scanTruncated: false, workspaceRoot: '/w' })
  assert.equal(success.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(success)), success)
})

test('the byte ceilings are positive safe integers', () => {
  for (const [name, value] of [
    ['GIT_SCM_MAX_REQUEST_BYTES', GIT_SCM_MAX_REQUEST_BYTES],
    ['GIT_SCM_MAX_DIFF_BYTES', GIT_SCM_MAX_DIFF_BYTES],
  ] as const) {
    assert.ok(Number.isSafeInteger(value) && value > 0, `${name} must be a positive safe integer`)
  }
})

test('the scan limits are positive safe integers', () => {
  for (const [name, value] of Object.entries(GIT_SCM_SCAN_LIMITS)) {
    assert.ok(Number.isSafeInteger(value) && value > 0, `${name} must be a positive safe integer`)
  }
})

test('the discovery skip list prunes VCS internals and dependency trees', () => {
  // `.git` is a correctness rule, not a heuristic: descending into it would
  // report internals as repositories. The rest are pruning.
  assert.ok(GIT_SCM_SKIPPED_DIRECTORIES.includes('.git'))
  assert.ok(GIT_SCM_SKIPPED_DIRECTORIES.includes('node_modules'))
  assert.equal(new Set(GIT_SCM_SKIPPED_DIRECTORIES).size, GIT_SCM_SKIPPED_DIRECTORIES.length)
})
