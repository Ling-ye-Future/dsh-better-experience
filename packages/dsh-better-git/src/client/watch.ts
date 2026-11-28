/**
 * The client half's live-refresh subscription: one platform workspace-change
 * stream per watched directory, merged into a single change notification.
 *
 * ## Where the events come from
 *
 * DSH's Client platform carries `remote.workspaceFiles.changes(sessionId,
 * path, signal)` — the same target-scoped watch the shipped file sidebar uses,
 * supervised by `remote.$stream` for reconnection. The plugin never imports the
 * platform package: the `remote` service arrives as an untyped Cordis value and
 * is narrowed here by one structural guard, exactly as the Host half narrows
 * its services in `../host/services.js`.
 *
 * ## What is watched, and what that covers
 *
 * Per repository: `<repo>/.git` and `<repo>` itself. The `.git` watch fires for
 * every git state change — commit, checkout, branch CRUD, fetch/pull/push,
 * stash, index writes — because those all mutate files under `.git`. The root
 * watch adds root-level file creation and deletion. The platform watch is
 * **non-recursive**, so an edit inside a nested working-tree directory does not
 * fire; that remains the manual-refresh case, and the module doc says so rather
 * than implying completeness.
 *
 * ## Degradation
 *
 * Every failure path — the service absent, the face shaped unexpectedly, the
 * stream refusing to start — resolves to "no live refresh", never to an error
 * state the panel would display. Live refresh is an enhancement over the
 * manual refresh button, not a feature the panel depends on.
 * @module @local/dsh-git-scm/client/watch
 */

/** The structural face this module needs from the platform `remote` service. */
export interface GitScmRemoteFace {
  $stream<Item>(options: {
    readonly name: string
    readonly open: (signal: AbortSignal) => AsyncIterable<unknown>
    readonly ended: (accepted: boolean) => Error
  }): AsyncIterable<{ readonly value: unknown; readonly accept: () => void }> & {
    dispose: () => Promise<void>
  }
  readonly workspaceFiles: {
    readonly changes: (
      sessionId: string,
      path: string,
      signal: AbortSignal,
    ) => AsyncIterable<unknown>
  }
}

/**
 * Narrow an unknown service value to the watch face.
 *
 * Every member is probed before use: a deployment whose Client assembly lacks
 * the Remote carrier fails here and the caller degrades to manual refresh.
 *
 * ## Why the probe is exception-safe
 *
 * `remote` is a Cordis service, and a Cordis service *throws* on a read of a
 * member it does not currently hold — it does not answer `undefined`. Getters
 * registered by another client plugin are the everyday case: the
 * `workspaceFiles` namespace belongs to `dsh-api-workspace-files`, so between
 * this plugin's activation and that namespace's mount, `remote.workspaceFiles`
 * raises `cannot get property "remote.workspaceFiles" without inject`. A probe
 * that lets that escape stops being a probe: raised from `apply()` it fails the
 * plugin's fiber, and the Web boot audit then refuses to boot the page. Every
 * read therefore stays inside the guard, and an unreadable member is simply "no
 * live refresh".
 * @param remote - the untyped `remote` service value.
 * @returns the face, or `undefined` when it is not usable.
 */
export function asRemoteFace(remote: unknown): GitScmRemoteFace | undefined {
  if (typeof remote !== 'object' || remote === null) return undefined
  try {
    const view = remote as Record<string, unknown>
    if (typeof view['$stream'] !== 'function') return undefined
    const namespaces = view['workspaceFiles']
    if (typeof namespaces !== 'object' || namespaces === null) return undefined
    const changes = (namespaces as Record<string, unknown>)['changes']
    if (typeof changes !== 'function') return undefined
    return remote as GitScmRemoteFace
  } catch {
    // A member this service does not hold (yet) — a proxy that throws instead
    // of answering `undefined` — is the same outcome as a member of the wrong
    // shape: no face, manual refresh.
    return undefined
  }
}

/**
 * The directories one repository's live refresh watches.
 *
 * Exported for the tests: the watch set is a decision about coverage, and a
 * reader should be able to see it without tracing the generator below.
 * @param repoId - the repository's workspace-relative identity. `.` names the
 *   workspace root repository.
 * @returns the workspace-relative directories to watch.
 */
export function watchPathsOf(repoId: string): readonly string[] {
  const base = repoId.replace(/[/\\]+$/, '')
  if (base === '.' || base === '') return ['.git', '.']
  return [`${base}/.git`, base]
}

/**
 * Subscribe to one repository's changes.
 *
 * One platform stream per watched directory, both consumed concurrently; the
 * first `change` from either yields, and further events keep yielding so the
 * consumer's own debounce sees the storm and collapses it. `ready` is not
 * yielded: it is the platform's "watch is live" ack, and the consumer has no
 * use for it beyond logging.
 *
 * The returned iterable ends when `signal` aborts or when any one stream ends.
 * The supervised stream ends only on disposal, so abort is the normal exit —
 * but a half-dead watch must end too: a `.git` stream that dies silently hides
 * exactly the half that matters (every git state change writes under `.git`),
 * and the caller rebuilds the pair on an un-aborted end, so ending early is the
 * honest signal and the surviving stream is disposed by the generator's
 * `finally`.
 * @param face - the narrowed Remote face.
 * @param sessionId - the Session whose workspace is watched.
 * @param repoId - the repository's workspace-relative identity.
 * @param signal - ends the subscription.
 * @returns change notifications, merged across both watched directories.
 */
export async function* watchRepository(
  face: GitScmRemoteFace,
  sessionId: string,
  repoId: string,
  signal: AbortSignal,
): AsyncIterableIterator<'change'> {
  const streams = watchPathsOf(repoId).map((path) =>
    face.$stream<unknown>({
      name: `git-scm watch ${path}`,
      open: (lifetime) => face.workspaceFiles.changes(sessionId, path, lifetime),
      ended: () => new Error(`git-scm live watch ended: ${path}`),
    }),
  )

  const abort = (): void => {
    for (const stream of streams) void stream.dispose()
  }
  signal.addEventListener('abort', abort, { once: true })

  // One consumer task per stream pushes into the shared queue; the generator
  // drains it. A stream that errors ends its task — the other one keeps
  // running, and the supervisor behind `$stream` reopens its generation.
  // When any one task ends the whole generator returns: a half-dead watch is
  // not "degraded but usable", it is a watch whose `.git` half may be gone,
  // and the caller rebuilds the pair.
  const queue: ('change')[] = []
  let wake: (() => void) | undefined
  let live = streams.length
  const push = (): void => {
    const w = wake
    wake = undefined
    w?.()
  }

  const consume = async (stream: (typeof streams)[number]): Promise<void> => {
    try {
      for await (const item of stream) {
        if (signal.aborted) return
        const value = item.value
        // The frame shape is the platform's `{kind:'ready'|'change'}`; the
        // guard keeps a surprise frame from crashing the loop.
        if (typeof value === 'object' && value !== null && (value as Record<string, unknown>)['kind'] === 'change') {
          item.accept()
          queue.push('change')
          push()
        } else {
          item.accept()
        }
      }
    } catch {
      // A failed watch is not a panel error: the manual refresh remains.
    } finally {
      live -= 1
      push()
    }
  }
  for (const stream of streams) void consume(stream)

  try {
    while (!signal.aborted) {
      const next = queue.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (live < streams.length) return
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  } finally {
    signal.removeEventListener('abort', abort)
    for (const stream of streams) void stream.dispose()
  }
}

/**
 * Collapse a burst of change events into one trailing notification.
 *
 * A checkout rewrites dozens of files under `.git` in a second; refreshing per
 * event would stack a dozen discovery passes. The timer resets on every event
 * and fires once the burst goes quiet.
 * @param windowMs - the quiet period, in milliseconds.
 * @returns `notify` to feed events, `onFire` to register the consumer, and `dispose` to cancel.
 */
export function createDebouncer(windowMs: number): {
  readonly notify: () => void
  readonly onFire: (run: () => void) => void
  /** Cancel only the pending timer; keep the callback for a later remount. */
  readonly cancel: () => void
  /** Cancel and permanently forget the callback. */
  readonly dispose: () => void
} {
  let timer: ReturnType<typeof setTimeout> | null = null
  let run: (() => void) | undefined
  return {
    notify() {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        run?.()
      }, windowMs)
    },
    onFire(consumer) {
      run = consumer
    },
    cancel() {
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
    dispose() {
      if (timer !== null) clearTimeout(timer)
      timer = null
      run = undefined
    },
  }
}
