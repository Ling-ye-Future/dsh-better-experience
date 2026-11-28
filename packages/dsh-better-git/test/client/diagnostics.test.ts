/**
 * Tests for the diagnostics view's formatting and classification.
 *
 * The output view is what a user reads when something went wrong, so the two
 * things asserted here are that a failure is always distinguishable from a
 * success without relying on color, and that the command line shown is the one
 * that actually ran.
 * @module @local/dsh-git-scm/test/client/diagnostics
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  GIT_OUTPUT_STREAM_ORDER,
  commandLine,
  failedCount,
  formatDuration,
  formatExitCode,
  outputFailed,
  outputTone,
} from '#lib/client/diagnostics.js'
import { outputEntryKey } from '#lib/client/store.js'
import type { GitOutputEntry } from '#lib/shared/index.js'

/** Build one recorded invocation with only the fields under test spelled out. */
function entry(overrides: Partial<GitOutputEntry> = {}): GitOutputEntry {
  return {
    at: 1_700_000_000_000,
    args: ['status', '--porcelain=v2'],
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 12,
    timedOut: false,
    ...overrides,
  }
}

test('outputTone: a clean exit is ok, anything else is not', () => {
  assert.equal(outputTone(entry({ exitCode: 0 })), 'ok')
  assert.equal(outputTone(entry({ exitCode: 1 })), 'failed')
  assert.equal(outputTone(entry({ exitCode: 128 })), 'failed')
  assert.equal(outputTone(entry({ exitCode: null })), 'failed', 'a signal is a failure, not a success')
})

test('outputTone: a timeout outranks its exit code', () => {
  // A command killed by its deadline can report any exit code, including zero on
  // some platforms. Reporting it as an ordinary success would be a lie.
  assert.equal(outputTone(entry({ exitCode: 0, timedOut: true })), 'timedOut')
  assert.equal(outputTone(entry({ exitCode: 143, timedOut: true })), 'timedOut')
})

test('outputFailed is the exact negation of a clean exit', () => {
  assert.equal(outputFailed(entry({ exitCode: 0 })), false)
  assert.equal(outputFailed(entry({ exitCode: 1 })), true)
  assert.equal(outputFailed(entry({ exitCode: null })), true)
  assert.equal(outputFailed(entry({ exitCode: 0, timedOut: true })), true)
})

test('failedCount counts every non-success and nothing else', () => {
  const entries = [
    entry({ exitCode: 0 }),
    entry({ exitCode: 1 }),
    entry({ exitCode: 0, timedOut: true }),
    entry({ exitCode: null }),
    entry({ exitCode: 0 }),
  ]
  assert.equal(failedCount(entries), 3)
  assert.equal(failedCount([]), 0)
  assert.equal(failedCount([entry({ exitCode: 0 })]), 0)
})

test('commandLine renders what actually ran, with the git prefix', () => {
  assert.equal(
    commandLine(['status', '--porcelain=v2', '-z', '--branch']),
    'git status --porcelain=v2 -z --branch',
  )
})

test('commandLine quotes only the arguments a shell would need quoted', () => {
  assert.equal(commandLine(['add', '--', 'my file.txt']), "git add -- 'my file.txt'")
  assert.equal(commandLine(['commit', '-m', 'fix: a thing']), "git commit -m 'fix: a thing'")
  assert.equal(commandLine(['add', '--', 'plain.txt']), 'git add -- plain.txt')
})

test('commandLine quotes a metacharacter so the line cannot read as a second command', () => {
  // The plugin never builds a command string to execute — the Host spawns an argv
  // array — so this is presentation. It still must not look like an injection.
  assert.equal(commandLine(['add', '--', 'a;rm -rf /']), "git add -- 'a;rm -rf /'")
  assert.equal(commandLine(['add', '--', 'a$(whoami)b']), "git add -- 'a$(whoami)b'")
  assert.equal(commandLine(['add', '--', 'a`id`b']), "git add -- 'a`id`b'")
})

test('commandLine quotes an empty argument rather than dropping it', () => {
  assert.equal(commandLine(['commit', '-m', '']), "git commit -m ''")
})

test('commandLine escapes an embedded single quote the POSIX way', () => {
  assert.equal(commandLine(['commit', '-m', "it's fine"]), "git commit -m 'it'\\''s fine'")
})

test('formatDuration switches unit at a second and never pads milliseconds', () => {
  assert.equal(formatDuration(0), '0 ms')
  assert.equal(formatDuration(5), '5 ms')
  assert.equal(formatDuration(999), '999 ms')
  assert.equal(formatDuration(1000), '1.0 s')
  assert.equal(formatDuration(12_340), '12.3 s')
})

test('formatDuration refuses to render a nonsense duration as a number', () => {
  assert.equal(formatDuration(Number.NaN), '—')
  assert.equal(formatDuration(-1), '—')
  assert.equal(formatDuration(Number.POSITIVE_INFINITY), '—')
})

test('formatExitCode names the signal case the contract models as null', () => {
  assert.equal(formatExitCode({ exitCode: 0 }), '0')
  assert.equal(formatExitCode({ exitCode: 1 }), '1')
  assert.equal(formatExitCode({ exitCode: null }), 'signal')
})

test('the stream order is stdout then stderr', () => {
  assert.deepEqual([...GIT_OUTPUT_STREAM_ORDER], ['stdout', 'stderr'])
})

test('outputEntryKey is unique for two invocations of the same command in one millisecond', () => {
  // `status` is run repeatedly inside one request, so the timestamp alone is not
  // an identity. Two rows sharing a React key would be a rendering bug.
  const first = entry({ at: 5, args: ['status'] })
  const second = entry({ at: 5, args: ['status', '--branch'] })
  assert.notEqual(outputEntryKey(first), outputEntryKey(second))
})

test('outputEntryKey is stable for the same invocation', () => {
  assert.equal(outputEntryKey(entry()), outputEntryKey(entry()))
})

test('outputEntryKey cannot be forged by an argument containing the separator', () => {
  const first = entry({ at: 5, args: ['a', 'b'] })
  const second = entry({ at: 5, args: ['a\u0000b'] })
  assert.notEqual(outputEntryKey(first), outputEntryKey(second))
})
