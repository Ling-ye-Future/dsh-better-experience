/**
 * Tests for the copy dictionary and the locale contract.
 *
 * The locale registry requires the two dictionaries to carry identical key sets,
 * and a missing key leaves text unresolved for that language at run time. The
 * `Record<GitScmLocaleKey, string>` annotations already make that a compile error;
 * these assertions pin it against the values the tests can read.
 * @module @local/dsh-git-scm/test/client/locales
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dictionaries, en, zh, type GitScmLocaleKey } from '#lib/client/locales.js'

test('en and zh carry identical key sets', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
})

test('no entry is empty', () => {
  for (const [key, value] of Object.entries(en)) {
    assert.notEqual(value.trim(), '', `en.${key} is empty`)
  }
  for (const [key, value] of Object.entries(zh)) {
    assert.notEqual(value.trim(), '', `zh.${key} is empty`)
  }
})

test('every {placeholder} in one language exists in the other', () => {
  const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? '')
  for (const key of Object.keys(en) as GitScmLocaleKey[]) {
    assert.deepEqual(
      placeholders(zh[key]).sort(),
      placeholders(en[key]).sort(),
      `${key} declares different placeholders per language`,
    )
  }
})

test('dictionaries exports both languages under the names the registry reads', () => {
  assert.deepEqual(Object.keys(dictionaries).sort(), ['en', 'zh'])
  assert.equal(dictionaries.en, en)
  assert.equal(dictionaries.zh, zh)
})

test('the keys the panel always renders are present', () => {
  // These are the strings that appear in every state of the panel, so a typo in one
  // would leave a visible hole rather than a rare edge case.
  const required: GitScmLocaleKey[] = [
    'title',
    'panel.heading',
    'action.refresh',
    'action.more',
    'action.stage',
    'action.unstage',
    'action.discard',
    'action.commit',
    'action.back',
    'action.cancel',
    'action.confirmDiscard',
    'action.retry',
    'action.details',
    'action.initRepository',
    'state.loading',
    'state.empty',
    'state.emptyHint',
    'state.initializing',
    'state.clean',
    'state.scanTruncated',
    'state.noStaged',
    'group.staged',
    'group.worktree',
    'group.untracked',
    'group.conflicted',
    'commit.placeholder',
    'commit.label',
    'diff.loading',
    'diff.truncated',
    'diff.binary',
    'diff.empty',
    'discard.title',
    'discard.body',
    'discard.bodyMultiple',
    'discard.warning',
    'error.initRefused',
  ]
  for (const key of required) {
    assert.equal(typeof en[key], 'string', `en is missing ${key}`)
    assert.equal(typeof zh[key], 'string', `zh is missing ${key}`)
  }
})

test('the commit placeholder names the submit chord the component implements', () => {
  assert.match(en['commit.placeholder'], /Ctrl\+Enter/)
  assert.match(zh['commit.placeholder'], /Ctrl\+Enter/)
})

test('the discard warning states that the change cannot be recovered', () => {
  assert.match(en['discard.warning'], /not recoverable/i)
  assert.match(zh['discard.warning'], /无法/)
})

test('the empty-workspace hint names the recovery action', () => {
  assert.match(en['state.emptyHint'], /git init/)
  assert.match(zh['state.emptyHint'], /git init/)
})
