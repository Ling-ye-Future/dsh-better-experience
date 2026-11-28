/**
 * Structural view of the DSH Host services this plugin consumes.
 *
 * Host services ship in the installed DSH runtime, not as npm dependencies of
 * the plugin. Their narrow structural interfaces are read off the live
 * Context without importing the service implementations.
 *
 * The shapes are copied field-for-field from the shipped declarations, noted per
 * block, and were verified against the installed Host **0.2.2-rc.1** (cordis
 * 4.1.0) payload rather than taken from an earlier revision's notes. They are
 * deliberately the *narrow* subset the plugin calls: a wider restatement would
 * be a second, drifting copy of a contract this plugin does not own.
 *
 * Two of them were wrong before that verification and are the bug this module
 * now records as fixed: there is **no** `sessionController.inspect()`. A
 * Session's working directory comes from the live `sessions` store's
 * `header.cwd`, with `sessionPersistence` as the cold-Session fallback.
 * @module @local/dsh-git-scm/host/services
 */
import type { Context } from '@deepseek-ai/cordis'

/** One incremental collected-output read. Mirrors `SubprocessOutputRead`. */
export interface GitOutputRead {
  readonly text: string
  readonly nextOffset: number
  readonly lossy: boolean
  readonly spillPath?: string | undefined
}

/** Offset-based reader for one collect-mode stream. Mirrors `SubprocessOutputReader`. */
export interface GitOutputReader {
  readFrom(fromByte: number): GitOutputRead
}

/** Exit facts of one closed process. Mirrors `SubprocessOutcome`. */
export interface GitSubprocessOutcome {
  readonly exitCode: number | null
  readonly signal: string | null
}

/**
 * A live child process. Mirrors `SubprocessHandle`.
 *
 * `stdout` is declared as an async iterable because that is the only shape the
 * diff reader uses; the shipped field is a `Readable`, which is one.
 */
export interface GitSubprocessHandle {
  readonly stdout: AsyncIterable<Uint8Array | string> | undefined
  readonly collected: {
    readonly stdout?: GitOutputReader | undefined
    readonly stderr?: GitOutputReader | undefined
  }
  readonly done: Promise<GitSubprocessOutcome>
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

/** Bounded in-memory collection for one stream. Mirrors `SubprocessCollect`. */
export interface GitCollectMode {
  readonly maxBytes: number
  readonly spill?: { readonly maxBytes: number } | undefined
}

/** stdout/stderr disposition. Mirrors `SubprocessOutputMode`. */
export type GitOutputMode = 'pipe' | 'inherit' | GitCollectMode

/** A fully-specified spawn request. Mirrors `SubprocessSpawnSpec`. */
export interface GitSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    readonly stdin: 'ignore' | 'pipe' | { readonly data: string }
    readonly stdout: GitOutputMode
    readonly stderr: GitOutputMode
  }
  readonly graceMs: number
  readonly signal?: AbortSignal | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

/** The subprocess capability seam. Mirrors `SubprocessRuntime`. */
export interface GitSubprocessRuntime {
  resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string>
  spawn(spec: GitSpawnSpec): GitSubprocessHandle
}

/** One exact Fetch route on Connection's shared API channel. Mirrors `ConnectionFetchRoute`. */
export interface GitFetchRouteSpec {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

/** The exact Fetch-route registry. Mirrors `HostConnectionFetch`. */
export interface GitConnectionFetch {
  register(route: GitFetchRouteSpec): () => Promise<void>
}

/** One recorded Session event. Mirrors the `snapshotEvents` element shape. */
export interface GitSessionEvent {
  readonly type: string
  readonly data: unknown
}

/** Immutable Session storage metadata. Mirrors `SessionHeader`. */
export interface GitSessionHeader {
  readonly id: string
  readonly cwd?: string | undefined
}

/**
 * A Session still held in memory. Mirrors the `Session` object `SessionStore.get`
 * answers with.
 */
export interface GitLiveSession {
  readonly header: GitSessionHeader
  snapshotEvents(): readonly GitSessionEvent[]
}

/** The live Session store. Mirrors `SessionStore`: `get` answers `undefined` when unknown. */
export interface GitSessionStore {
  get(sessionId: string): GitLiveSession | undefined
}

/** One persisted Session's metadata. Mirrors `SessionSnapshot`. */
export interface GitStoredSnapshot {
  readonly header: GitSessionHeader
}

/** The event prefix one persisted-session read returned. Mirrors `SessionRead`. */
export interface GitColdSessionRead {
  readonly events: readonly GitSessionEvent[]
}

/**
 * An open persisted Session. Mirrors `SessionHandle`.
 *
 * `signal` is declared `AbortSignal | undefined` rather than merely optional
 * because `exactOptionalPropertyTypes` rejects passing an explicit `undefined`
 * for a bare optional, and the resolver forwards its own possibly-absent signal
 * straight through.
 */
export interface GitSessionHandle {
  readonly header: GitSessionHeader
  read(
    offset?: number,
    length?: number,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<GitColdSessionRead>
  close(): Promise<void>
}

/** The persisted Session store. Mirrors `SessionPersistence`. */
export interface GitSessionPersistence {
  stat(
    id: string,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<GitStoredSnapshot | undefined>
  open(
    id: string,
    access: 'read' | 'write',
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<GitSessionHandle>
}

/** Narrow auxiliary generation surfaces; no runtime DSH imports are needed. */
export interface GitModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}
export interface GitLlmService {
  stream(options: Readonly<Record<string, unknown>>): AsyncIterable<unknown>
}

/**
 * The Host services this plugin reads, as seen through one cast.
 *
 * Every accessor tolerates absence and returns `undefined` instead of throwing,
 * because the two ways of reaching a service differ in what a missing one does:
 * a Cordis context proxy *throws* on a read of a service that was not injected,
 * while the reflective `get` returns `undefined`. The plugin injects only
 * `connection`, `subprocess` and `sessions`; `llm` and `agentDefaultModel` are
 * genuinely optional capabilities, and `sessionPersistence` is deliberately
 * **not** injected — an `inject` entry is a hard activation dependency, and
 * forcing it would stop this plugin from loading on a deployment with no
 * persistence backend. It is therefore read leniently here and may legitimately
 * be absent, in which case the plugin still resolves live Sessions and only
 * loses cold ones. A route handler that answered a `TypeError` for a missing
 * service would be reporting `internal` for a condition the contract has a code
 * for.
 */
type ConfigChange = (current: Record<string, unknown>) => Record<string, unknown>

interface GitConfigEditor {
  edit(entry: object, change: ConfigChange): Promise<void>
}

export interface HostServiceView {
  /** The Connection Fetch-route registry, or `undefined` when unavailable. */
  connection(): { readonly fetch: GitConnectionFetch } | undefined
  /** The subprocess capability seam, or `undefined` when unavailable. */
  subprocess(): GitSubprocessRuntime | undefined
  /** The live Session store, or `undefined` when unavailable. */
  sessions(): GitSessionStore | undefined
  /** The persisted Session store, or `undefined` when unavailable. */
  sessionPersistence(): GitSessionPersistence | undefined
  llm(): GitLlmService | undefined
  agentDefaultModel(): { currentSelection(): GitModelSelection } | undefined
  /** An editor bound to this plugin's own Loader entry, if the profile supports it. */
  editOwnConfig?(): ((change: ConfigChange) => Promise<void>) | undefined
}

/**
 * View one Cordis context through the structural service surface above.
 * @param ctx - the plugin's own context.
 * @returns accessors for the services this plugin calls.
 */
export function hostServices(ctx: Context): HostServiceView {
  /**
   * Read one service by property, falling back to the reflective lookup.
   * @param name - the Cordis service name.
   * @returns the service, or `undefined` when it is not provided.
   */
  const read = (name: string): unknown => {
    const view = ctx as unknown as Record<string, unknown>
    try {
      const direct = view[name]
      if (direct !== undefined && direct !== null) return direct
    } catch {
      // A service that was not injected throws here; the reflective read below
      // is the one that can answer `undefined` without throwing.
    }
    try {
      const reflective = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get
      if (typeof reflective === 'function') return reflective.call(ctx, name, false)
    } catch {
      // No reflective surface either: the service is simply unavailable.
    }
    return undefined
  }

  return {
    connection: () => read('connection') as { readonly fetch: GitConnectionFetch } | undefined,
    subprocess: () => read('subprocess') as GitSubprocessRuntime | undefined,
    sessions: () => read('sessions') as GitSessionStore | undefined,
    sessionPersistence: () => read('sessionPersistence') as GitSessionPersistence | undefined,
    llm: () => read('llm') as GitLlmService | undefined,
    agentDefaultModel: () => read('agentDefaultModel') as { currentSelection(): GitModelSelection } | undefined,
    editOwnConfig: () => {
      const editor = read('configEditor') as GitConfigEditor | undefined
      const entry = (ctx as unknown as { fiber?: { entry?: object } }).fiber?.entry
      if (typeof editor?.edit !== 'function' || entry === undefined) return undefined
      return (change) => editor.edit(entry, change)
    },
  }
}
