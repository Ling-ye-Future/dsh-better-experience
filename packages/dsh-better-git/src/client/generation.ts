/**
 * Request ordering: the newest write wins, per thing written.
 *
 * A panel issues overlapping requests whenever the user acts faster than the Host
 * answers — press refresh twice, click two files in a row, stage a file while a
 * discovery pass is still in flight. HTTP gives no ordering guarantee, so a slow
 * earlier response can land after a fast later one and overwrite fresh state with
 * stale state.
 *
 * ## Why start order is the right clock
 *
 * Nothing in a response says when the Host produced it, so the only ordering
 * information available is when each request *started*. That is enough for reads
 * against reads (a later-starting read is the one the user is waiting for) and for
 * mutations against mutations (they are serialized per repository anyway), but not
 * for mutations against reads. A read that started before a mutation can return
 * after it and describe a world the mutation already changed — accepting it would
 * show the user their own stage operation undone.
 *
 * The guard therefore treats a completed mutation as a *barrier* for its key: a
 * read is accepted only if it started after the newest mutation that has already
 * been applied for that key. A read that started later than every applied mutation
 * still wins, which is what makes an external change visible on the next refresh.
 *
 * ## The two guards
 *
 * - {@link createGeneration} is a plain last-write-wins counter, for a stream of
 *   writes that all touch one thing (the single visible diff).
 * - {@link createWriteGuard} orders writes over a keyed space where each write
 *   carries either every key (discovery) or one (a mutation, a fallback refresh).
 *
 * Both are pure and synchronous, so the ordering rules are unit-testable without
 * a network or a clock.
 * @module @local/dsh-git-scm/client/generation
 */

/** One last-write-wins guard over a stream of overlapping requests. */
export interface GitScmGeneration {
  /**
   * Claim the newest token, retiring every token handed out before it.
   * @returns the token to check the response against.
   */
  begin(): number
  /**
   * @param token - a token previously returned by {@link GitScmGeneration.begin}.
   * @returns whether no newer request has started since.
   */
  isCurrent(token: number): boolean
  /** Retire every outstanding token without claiming a new one. */
  invalidate(): void
  /** @returns the newest token handed out, or `0` before the first `begin`. */
  current(): number
}

/**
 * Create a last-write-wins guard.
 * @returns the guard.
 */
export function createGeneration(): GitScmGeneration {
  let issued = 0
  let newest = 0
  return {
    begin() {
      issued += 1
      newest = issued
      return issued
    },
    isCurrent(token) {
      return token === newest
    },
    invalidate() {
      issued += 1
      newest = issued
    },
    current() {
      return newest
    },
  }
}

/**
 * Ordering guard for writes over a keyed space, where each write carries either
 * every key or exactly one.
 *
 * `claim*` both decides and records: a claim that accepts a key has advanced that
 * key's applied sequence, so a write that started earlier and arrives later is
 * refused for it. A claim that returns nothing changes nothing.
 */
export interface GitScmWriteGuard {
  /**
   * Record that a write is starting.
   * @returns the token to claim with when its response arrives.
   */
  begin(): number
  /**
   * Claim a discovery result, which carries every key.
   *
   * Returns the keys it is still authoritative for, not one verdict: a discovery
   * pass that started before a mutation is the newest information about every
   * repository except the one the mutation touched, and discarding it wholesale
   * would throw away the rest of the list for no reason.
   * @param token - the token from {@link GitScmWriteGuard.begin}.
   * @param keys - every key the write carries.
   * @returns the subset of `keys` this write may apply to.
   */
  claimList(token: number, keys: readonly string[]): readonly string[]
  /**
   * Claim a single-key read, such as a fallback refresh.
   * @param token - the token from {@link GitScmWriteGuard.begin}.
   * @param key - the key the write carries.
   * @returns whether the write may be applied.
   */
  claimRepo(token: number, key: string): boolean
  /**
   * Claim a mutation, which wins over any read that started before it completed.
   * @param token - the token from {@link GitScmWriteGuard.begin}.
   * @param key - the key the mutation touched.
   * @returns whether the mutation may be applied.
   */
  claimMutation(token: number, key: string): boolean
}

/**
 * Create a keyed write-ordering guard.
 * @returns the guard.
 */
export function createWriteGuard(): GitScmWriteGuard {
  /** Highest token applied per key, for reads. */
  const readApplied = new Map<string, number>()
  /** Highest token applied per key, for mutations. */
  const mutationApplied = new Map<string, number>()
  /** Highest token of an applied mutation per key; a read below it is refused. */
  const barrier = new Map<string, number>()
  let issued = 0
  let listApplied = 0

  /**
   * Whether a read that started at `token` may write `key`.
   * @param token - the read's start token.
   * @param key - the key it carries.
   * @returns whether it is still the newest for that key.
   */
  function readWins(token: number, key: string): boolean {
    return token > (barrier.get(key) ?? 0) && token > (readApplied.get(key) ?? 0)
  }

  return {
    begin() {
      issued += 1
      return issued
    },
    claimList(token, keys) {
      // A discovery result that started before an already-applied discovery result
      // is refused outright: the later pass is authoritative about membership, and
      // two list writes must not interleave.
      if (token <= listApplied) return []
      const accepted: string[] = []
      for (const key of keys) {
        if (readWins(token, key)) accepted.push(key)
      }
      listApplied = token
      // Record the claim for every key the write *carried*, not only the ones it
      // wrote: it is now the newest list write, and a later-arriving older list
      // write must be refused for all of them. `Math.max` keeps a newer
      // single-key read from being rolled back here.
      for (const key of keys) {
        readApplied.set(key, Math.max(readApplied.get(key) ?? 0, token))
      }
      return accepted
    },
    claimRepo(token, key) {
      if (!readWins(token, key)) return false
      readApplied.set(key, token)
      return true
    },
    claimMutation(token, key) {
      // Mutations are serialized per repository by the store, so this ordering is
      // only about a mutation that was somehow overtaken by another.
      if (token <= (mutationApplied.get(key) ?? 0)) return false
      mutationApplied.set(key, token)
      barrier.set(key, Math.max(barrier.get(key) ?? 0, token))
      return true
    },
  }
}
