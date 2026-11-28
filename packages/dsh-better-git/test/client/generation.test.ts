/**
 * Tests for the browser half's ordering guards.
 *
 * These drive `src/client/generation.ts` directly — no DOM, no network. The rules
 * under test are the ones that decide whether a response is still the newest
 * information about what it describes, and getting them wrong is invisible until a
 * slow response overwrites a fast one.
 * @module @local/dsh-git-scm/test/client/generation
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createGeneration, createWriteGuard } from '#lib/client/generation.js'

test('createGeneration: only the newest token is current', () => {
  const generation = createGeneration()
  const first = generation.begin()
  assert.equal(generation.isCurrent(first), true)
  const second = generation.begin()
  assert.equal(generation.isCurrent(first), false, 'a newer token retires the older one')
  assert.equal(generation.isCurrent(second), true)
})

test('createGeneration: invalidate retires every outstanding token', () => {
  const generation = createGeneration()
  const token = generation.begin()
  generation.invalidate()
  assert.equal(generation.isCurrent(token), false)
  assert.equal(generation.current(), generation.current(), 'current is stable')
})

test('createGeneration: current is 0 before the first begin', () => {
  assert.equal(createGeneration().current(), 0)
})

test('createWriteGuard: a list write that started later is the one that lands', () => {
  const guard = createWriteGuard()
  const first = guard.begin()
  const second = guard.begin()
  assert.deepEqual(guard.claimList(second, ['a']), ['a'], 'the newer list write is applied')
  assert.deepEqual(guard.claimList(first, ['a']), [], 'the older list write is refused once it arrives')
})

test('createWriteGuard: a list write that started before a mutation does not revert it', () => {
  const guard = createWriteGuard()
  // The discovery pass starts first, the mutation starts second and lands first.
  const discovery = guard.begin()
  const mutation = guard.begin()
  assert.equal(guard.claimMutation(mutation, 'a'), true)
  // Now the slow discovery arrives. It may still describe repository "b", which
  // the mutation never touched, but it must not write "a".
  assert.deepEqual(
    guard.claimList(discovery, ['a', 'b']),
    ['b'],
    'the stale discovery keeps the repositories the mutation did not touch',
  )
})

test('createWriteGuard: a mutation that started before a list write still wins its key', () => {
  const guard = createWriteGuard()
  const mutation = guard.begin()
  const discovery = guard.begin()
  // The discovery lands first and is authoritative for the whole list...
  assert.deepEqual(guard.claimList(discovery, ['a', 'b']), ['a', 'b'])
  // ...but the mutation started before it, so its snapshot is the newer truth for
  // its own repository and must still be applied.
  assert.equal(
    guard.claimMutation(mutation, 'a'),
    true,
    'a mutation started before a discovery is not blocked by it',
  )
})

test('createWriteGuard: a read that started after an applied mutation wins', () => {
  const guard = createWriteGuard()
  const mutation = guard.begin()
  assert.equal(guard.claimMutation(mutation, 'a'), true)
  const read = guard.begin()
  assert.equal(guard.claimRepo(read, 'a'), true, 'a refresh started after the mutation sees the new world')
})

test('createWriteGuard: a read that started before an applied mutation is refused', () => {
  const guard = createWriteGuard()
  const read = guard.begin()
  const mutation = guard.begin()
  assert.equal(guard.claimMutation(mutation, 'a'), true)
  assert.equal(
    guard.claimRepo(read, 'a'),
    false,
    'a refresh started before the mutation describes the world the mutation replaced',
  )
})

test('createWriteGuard: an older list write cannot revert a newer single-key read', () => {
  const guard = createWriteGuard()
  const list = guard.begin()
  const read = guard.begin()
  assert.equal(guard.claimRepo(read, 'a'), true)
  assert.deepEqual(
    guard.claimList(list, ['a', 'b']),
    ['b'],
    'the older list write keeps the newer read for its own key',
  )
})

test('createWriteGuard: keys are independent', () => {
  const guard = createWriteGuard()
  const first = guard.begin()
  assert.equal(guard.claimRepo(first, 'a'), true)
  assert.equal(guard.claimRepo(first, 'b'), true, 'the same token may claim several keys')
  const second = guard.begin()
  assert.equal(guard.claimRepo(second, 'b'), true)
  assert.equal(guard.claimRepo(second, 'a'), true)
  assert.equal(guard.claimRepo(first, 'a'), false, 'the older token is refused for a claimed key')
  assert.equal(guard.claimRepo(first, 'c'), true, 'and accepted for a key it never claimed')
})

test('createWriteGuard: a list write records its claim for every key it carried', () => {
  const guard = createWriteGuard()
  const earlier = guard.begin()
  const list = guard.begin()
  assert.deepEqual(guard.claimList(list, ['a', 'b']), ['a', 'b'])
  assert.equal(guard.claimRepo(earlier, 'a'), false, 'the earlier write is refused for a carried key')
  assert.equal(guard.claimRepo(earlier, 'b'), false)
  assert.equal(guard.claimRepo(earlier, 'c'), true, 'but not for a key the list never carried')
})
