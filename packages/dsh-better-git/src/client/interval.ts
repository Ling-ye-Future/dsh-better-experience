/**
 * The panel's timed refresh: the interval picker's vocabulary, the storage that
 * remembers the user's choice, and the timer that drives it.
 *
 * Deliberately framework-free and DOM-free apart from one guarded probe of
 * `globalThis.localStorage`, so the state machine is testable under plain
 * `node:test` with a fake clock and a fake store. The store owns the *policy*
 * (what a tick reads); this module owns only *when* a tick happens.
 * @module @local/dsh-git-scm/client/interval
 */

import type { GitScmLocaleKey } from './locales.js'

/**
 * The intervals the picker offers, in milliseconds, in display order.
 *
 * `0` means off, and it is first because it is the default: a panel that
 * refreshed itself before the user asked would be a surprise, and the live
 * workspace watch already covers the case where freshness matters.
 */
export const GIT_SCM_REFRESH_INTERVALS: readonly number[] = [0, 30_000, 60_000, 300_000]

/**
 * The `localStorage` key the chosen interval is remembered under.
 *
 * Namespaced by plugin and by unit, so a future change of unit cannot be read
 * back as a wrong number by an older build.
 */
export const GIT_SCM_INTERVAL_STORAGE_KEY = 'dsh-git-scm.refreshIntervalMs'

/**
 * The label key for one interval.
 *
 * A `switch` rather than a record lookup: under `noUncheckedIndexedAccess` a
 * record indexed by a number widens to `… | undefined`, and a translate key is
 * not something to hand `t` as a maybe. The default arm is the off label, so
 * every value — including one that was never offered — renders as something.
 * @param ms - the interval in milliseconds.
 * @returns its label key.
 */
export function intervalKey(ms: number): GitScmLocaleKey {
  switch (ms) {
    case 30_000:
      return 'interval.30s'
    case 60_000:
      return 'interval.1m'
    case 300_000:
      return 'interval.5m'
    default:
      return 'interval.off'
  }
}

/**
 * Reduce anything to an interval this panel is willing to run.
 *
 * Storage is the untrusted source here: the value was written by an older build,
 * by another tab, or by hand, and an interval of `1234` — or `NaN` — must not
 * become a timer nobody can explain or turn off. Only the four offered values
 * survive; everything else is off.
 * @param ms - the candidate value, of any type.
 * @returns one of {@link GIT_SCM_REFRESH_INTERVALS}.
 */
export function normalizeInterval(ms: unknown): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 0
  return GIT_SCM_REFRESH_INTERVALS.includes(ms) ? ms : 0
}

/** Where the chosen interval is remembered between mounts. */
export interface GitScmIntervalStorage {
  /**
   * @returns the remembered interval in milliseconds, or `0` when none was
   * stored or the store could not be read.
   */
  read(): number
  /**
   * Remember an interval for the next mount.
   * @param ms - the interval in milliseconds.
   */
  write(ms: number): void
}

/**
 * Read `globalThis.localStorage`, or `null` when it cannot be used.
 *
 * Probed rather than read: under a Node test run the property is simply absent,
 * and in a browser it can *throw* on access (a third-party frame, storage
 * disabled by policy) or on use (Safari's private mode hands back an object
 * whose writes raise `QuotaExceededError`). A read is the only honest probe,
 * because the property itself being present proves nothing.
 * @returns the storage area, or `null`.
 */
function probeStorage(): Storage | null {
  try {
    const area = (globalThis as { localStorage?: Storage | null }).localStorage
    if (area === undefined || area === null) return null
    area.getItem(GIT_SCM_INTERVAL_STORAGE_KEY)
    return area
  } catch {
    return null
  }
}

/**
 * Create the interval storage, degrading to memory when the platform has none.
 *
 * The fallback is deliberately silent: a panel whose picker refused to work
 * because a browser blocked storage would be worse than one that forgets the
 * choice on reload. Both directions are guarded, because a store that reads and
 * then throws on write is a real configuration.
 * @returns the storage.
 */
export function createIntervalStorage(): GitScmIntervalStorage {
  /** The value kept for this mount when the platform store is unusable. */
  let fallback: number | null = null
  const area = probeStorage()
  if (area === null) {
    return {
      read: () => fallback ?? 0,
      write: (ms) => {
        fallback = normalizeInterval(ms)
      },
    }
  }
  return {
    read: () => {
      try {
        const raw = area.getItem(GIT_SCM_INTERVAL_STORAGE_KEY)
        // A missing key falls back to the in-memory value, so a write that was
        // accepted by the platform but later dropped still holds for this mount.
        return raw === null ? fallback ?? 0 : normalizeInterval(Number(raw))
      } catch {
        return fallback ?? 0
      }
    },
    write: (ms) => {
      const value = normalizeInterval(ms)
      fallback = value
      try {
        area.setItem(GIT_SCM_INTERVAL_STORAGE_KEY, String(value))
      } catch {
        // A full or read-only store keeps the choice for this mount only.
      }
    },
  }
}

/** The timed-refresh state machine. */
export interface GitScmIntervalTimer {
  /**
   * Set the interval and start counting from now.
   *
   * `0` (or any non-positive, non-finite value) disarms without being
   * terminal, so the picker can turn auto refresh off and on again.
   * @param ms - the interval in milliseconds.
   */
  arm(ms: number): void
  /**
   * Suspend firing without forgetting the interval, remembering when it stopped.
   *
   * This is what a hidden page does: a background tab must not keep issuing
   * requests, but the deadline it had already earned should not be thrown away.
   */
  pause(): void
  /**
   * Resume after a pause.
   * @returns whether the timer is armed; `false` when it is off or stopped.
   */
  resume(): boolean
  /** Disarm for good. Every later call is ignored. */
  stop(): void
}

/** What {@link createIntervalTimer} needs. */
export interface GitScmIntervalTimerOptions {
  /** The interval to start with; `0` starts disarmed. */
  readonly intervalMs: number
  /** Run once per elapsed interval. */
  readonly onTick: () => void
  /** The clock, injectable so tests need not wait in real time. */
  readonly now?: () => number
}

/**
 * Create the timed-refresh timer.
 *
 * A `setTimeout` chain rather than `setInterval`: the next tick is scheduled
 * only after the previous one has run, so a tick that takes longer than the
 * interval cannot pile up a queue of overlapping passes — the panel would issue
 * a read per elapsed interval for as long as the read took. The chain also makes
 * the armed state readable at fire time, which is what lets a tick that turns
 * auto refresh off stop the chain it is standing in.
 * @param options - the interval, the tick, and optionally the clock.
 * @returns the timer.
 */
export function createIntervalTimer(options: GitScmIntervalTimerOptions): GitScmIntervalTimer {
  const now = options.now ?? Date.now
  /** The current interval; `0` while disarmed. */
  let intervalMs = 0
  /** Whether a tick is expected. `false` while off or paused-and-off. */
  let armed = false
  /** Whether {@link GitScmIntervalTimer.stop} has run. Terminal. */
  let stopped = false
  /** When the pause began, or `null` when not paused. */
  let pausedAt: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  /**
   * Arm one pending fire.
   * @param delay - milliseconds to wait; clamped at zero.
   */
  function schedule(delay: number): void {
    if (stopped || !armed) return
    if (timer !== null) clearTimeout(timer)
    const handle = setTimeout(fire, Math.max(delay, 0))
    // Keeps no handle alive beyond the store: `stop` clears it, and the unref
    // lets the process exit when this timer is the only thing left.
    handle.unref?.()
    timer = handle
  }

  /** Run one tick and arm the next. */
  function fire(): void {
    timer = null
    // Re-checked here rather than trusted from `arm`: the interval can have been
    // turned off while this pass was pending, and a disarmed timer that still
    // fires is exactly the bug the picker's "off" option would be blamed for.
    if (stopped || !armed) return
    options.onTick()
    // The tick may have re-armed, paused, or stopped the timer — a tick that
    // discovers an empty repository list, or an unmount — so the chain is only
    // continued when the tick left the field clear.
    if (stopped || !armed || timer !== null) return
    schedule(intervalMs)
  }

  function arm(ms: number): void {
    if (stopped) return
    intervalMs = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0
    // Arming clears the pause: an explicit choice restarts the clock rather than
    // inheriting a deadline from a pause the user never saw.
    pausedAt = null
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    armed = intervalMs > 0
    if (armed) schedule(intervalMs)
  }

  function pause(): void {
    if (stopped) return
    if (pausedAt === null) pausedAt = now()
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function resume(): boolean {
    if (stopped || !armed) return false
    const since = pausedAt
    pausedAt = null
    if (since === null) {
      // Not paused: a pending fire is already the right one, and re-arming here
      // would let a repeated "the page is visible" reset the deadline forever.
      if (timer === null) schedule(intervalMs)
      return true
    }
    const at = now()
    if (at - since >= intervalMs) {
      // The pause outlasted the interval — the panel was away long enough that a
      // tick is already due — so it runs now rather than one interval later.
      // `fire` continues the chain.
      fire()
      return true
    }
    schedule(intervalMs - (at - since))
    return true
  }

  function stop(): void {
    stopped = true
    armed = false
    pausedAt = null
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  // A restored interval starts armed: the store read it from storage precisely
  // so that a reload continues the choice instead of silently forgetting it.
  arm(options.intervalMs)

  return { arm, pause, resume, stop }
}
