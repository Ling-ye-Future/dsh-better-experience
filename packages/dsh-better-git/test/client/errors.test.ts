/**
 * Tests for failure classification.
 *
 * The distinction under test is the one the contract insists on: a business
 * failure arrives as `200 { ok: false }` and a transport failure has no envelope
 * at all, so a client that switched on the HTTP status would report a rejected
 * commit as success.
 * @module @local/dsh-git-scm/test/client/errors
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  classifyHttpStatus,
  describeError,
  errorCodeKey,
  failureError,
  GitScmClientError,
  isAbortError,
  networkError,
  readEnvelope,
  transportError,
  unrecognizedError,
} from '#lib/client/errors.js'
import { en, zh } from '#lib/client/locales.js'
import { gitScmFailure } from '#lib/shared/index.js'
import type { GitScmErrorCode } from '#lib/shared/index.js'

test('readEnvelope: accepts a success envelope, including an undefined value', () => {
  assert.deepEqual(readEnvelope({ ok: true, value: 7 }), { ok: true, value: 7 })
  assert.deepEqual(readEnvelope({ ok: true }), { ok: true, value: undefined })
  assert.deepEqual(readEnvelope({ ok: true, value: null }), { ok: true, value: null })
})

test('readEnvelope: accepts a failure envelope, with and without detail', () => {
  assert.deepEqual(readEnvelope({ ok: false, code: 'git-scm/internal', message: 'boom' }), {
    ok: false,
    code: 'git-scm/internal',
    message: 'boom',
  })
  assert.deepEqual(readEnvelope({ ok: false, code: 'git-scm/git-failed', message: 'boom', detail: 'stderr' }), {
    ok: false,
    code: 'git-scm/git-failed',
    message: 'boom',
    detail: 'stderr',
  })
})

test('readEnvelope: rejects anything that is not an envelope', () => {
  assert.equal(readEnvelope(null), null)
  assert.equal(readEnvelope(undefined), null)
  assert.equal(readEnvelope('ok'), null)
  assert.equal(readEnvelope(42), null)
  assert.equal(readEnvelope([]), null)
  assert.equal(readEnvelope({}), null)
  assert.equal(readEnvelope({ ok: 'true', value: 1 }), null, 'a truthy non-boolean is not an envelope')
  assert.equal(readEnvelope({ ok: false }), null, 'a failure without code and message is not an envelope')
  assert.equal(readEnvelope({ ok: false, code: 'git-scm/internal' }), null)
  assert.equal(readEnvelope({ ok: false, code: 7, message: 'boom' }), null)
  assert.equal(readEnvelope({ ok: false, code: 'x', message: 7 }), null)
})

test('readEnvelope: drops a non-string detail rather than trusting it', () => {
  const envelope = readEnvelope({ ok: false, code: 'git-scm/internal', message: 'boom', detail: 7 })
  assert.deepEqual(envelope, { ok: false, code: 'git-scm/internal', message: 'boom' })
})

test('classifyHttpStatus: separates re-authentication, a missing route, and size', () => {
  assert.equal(classifyHttpStatus(401), 'unauthorized')
  assert.equal(classifyHttpStatus(403), 'unauthorized')
  assert.equal(classifyHttpStatus(404), 'routeMissing')
  assert.equal(classifyHttpStatus(413), 'tooLarge')
  assert.equal(classifyHttpStatus(500), 'transport')
  assert.equal(classifyHttpStatus(200), 'transport', '200 below the envelope is still a transport failure')
})

test('isAbortError: recognizes an abort by name and nothing else', () => {
  const abort = new Error('aborted')
  abort.name = 'AbortError'
  assert.equal(isAbortError(abort), true)
  assert.equal(isAbortError(new Error('boom')), false)
  assert.equal(isAbortError(null), false)
  assert.equal(isAbortError(undefined), false)
  assert.equal(isAbortError('AbortError'), false)
  assert.equal(isAbortError({ name: 'AbortError' }), true)
})

test('describeError: a business failure localizes by code, not by HTTP status', () => {
  const display = describeError(failureError(gitScmFailure('git-scm/nothing-staged', 'nothing staged')))
  assert.equal(display.key, 'error.nothingStaged')
  assert.deepEqual(display.params, {})
  assert.equal(display.detail, 'nothing staged', "the Host's own message is disclosed, not shown as the headline")
})

test('describeError: a business failure with stderr discloses both', () => {
  const display = describeError(
    failureError(gitScmFailure('git-scm/git-failed', 'git failed', 'fatal: bad revision')),
  )
  assert.equal(display.key, 'error.gitFailed')
  assert.equal(display.detail, 'git failed\n\nfatal: bad revision')
})

test('describeError: an empty Host message contributes no detail', () => {
  const display = describeError(failureError(gitScmFailure('git-scm/empty-message', '')))
  assert.equal(display.key, 'error.emptyMessage')
  assert.equal(display.detail, undefined)
})

test('describeError: transport failures carry the status where the copy needs it', () => {
  const display = describeError(transportError(500, 'boom'))
  assert.equal(display.key, 'error.transport')
  assert.deepEqual(display.params, { status: 500 })
})

test('describeError: 401, 403, 404, and 413 each get their own copy', () => {
  assert.equal(describeError(transportError(401, '')).key, 'error.unauthorized')
  assert.equal(describeError(transportError(403, '')).key, 'error.unauthorized')
  assert.equal(describeError(transportError(404, '')).key, 'error.routeMissing')
  assert.equal(describeError(transportError(413, '')).key, 'error.tooLarge')
})

test('describeError: a network failure and an unrecognized body are distinct', () => {
  assert.equal(describeError(networkError('offline')).key, 'error.network')
  assert.equal(describeError(networkError('offline')).detail, 'offline')
  assert.equal(describeError(unrecognizedError(200)).key, 'error.unrecognized')
})

test('GitScmClientError carries its classification', () => {
  const error = failureError(gitScmFailure('git-scm/timeout', 'too slow', 'killed'))
  assert.equal(error.name, 'GitScmClientError')
  assert.equal(error.kind, 'failure')
  assert.equal(error.code, 'git-scm/timeout')
  assert.equal(error.detail, 'killed')
  assert.equal(error.status, undefined)
  assert.equal(error.message, 'too slow')
  assert.ok(error instanceof Error)
  const transport = transportError(413, 'big')
  assert.equal(transport.kind, 'transport')
  assert.equal(transport.status, 413)
  assert.equal(transport.code, undefined)
})

test('errorCodeKey is total over every code in the contract', () => {
  const codes: GitScmErrorCode[] = [
    'git-scm/git-unavailable',
    'git-scm/session-unavailable',
    'git-scm/no-repository',
    'git-scm/repository-unavailable',
    'git-scm/invalid-request',
    'git-scm/path-outside-repository',
    'git-scm/nothing-staged',
    'git-scm/empty-message',
    'git-scm/git-failed',
    'git-scm/timeout',
    'git-scm/output-too-large',
    'git-scm/sync-conflict',
    'git-scm/no-upstream',
    'git-scm/checkout-conflict',
    'git-scm/branch-not-found',
    'git-scm/clone-refused',
    'git-scm/revert-conflict',
    'git-scm/commit-unreachable',
    'git-scm/commit-not-found',
    'git-scm/internal',
  ]
  const keys = codes.map((code) => errorCodeKey(code))
  assert.equal(new Set(keys).size, codes.length, 'every code must map to its own copy')
  for (const key of keys) {
    assert.equal(typeof en[key], 'string', `en is missing ${key}`)
    assert.equal(typeof zh[key], 'string', `zh is missing ${key}`)
  }
})

test('every key a failure can name resolves in both dictionaries', () => {
  const errors = [
    failureError(gitScmFailure('git-scm/git-failed', 'x')),
    transportError(401, 'x'),
    transportError(404, 'x'),
    transportError(413, 'x'),
    transportError(500, 'x'),
    networkError('x'),
    unrecognizedError(200),
  ]
  for (const error of errors) {
    const key = describeError(error).key
    assert.equal(typeof en[key], 'string', `en is missing ${key}`)
    assert.equal(typeof zh[key], 'string', `zh is missing ${key}`)
  }
})
