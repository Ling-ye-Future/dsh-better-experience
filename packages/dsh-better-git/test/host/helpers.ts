/**
 * Test harness for the Host half: a real-git subprocess provider and a
 * stand-in Cordis context.
 *
 * ## Why this file implements a subprocess provider
 *
 * The Host runs git through `ctx.subprocess`, a DSH service that exists only
 * inside the DSH runtime payload — outside it there is nothing to bind to. So
 * the tests supply the seam: {@link makeSubprocess} implements
 * `resolveExecutable` and `spawn` on top of `node:child_process`, with the
 * collect/tail and pipe semantics the shipped service documents.
 *
 * That is not a mock of the code under test. **Real git runs**, in a real
 * temporary repository, and every assertion is made against git's actual
 * behaviour. What is replaced is the transport to the process — the one thing
 * that cannot exist here — not the plugin's parsing, classification, path
 * fencing, or operation semantics.
 * @module @local/dsh-git-scm/test/host/helpers
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One collect-mode reader, mirroring `SubprocessOutputReader`. */
interface Reader {
  readFrom(offset: number): { text: string; nextOffset: number; lossy: boolean }
}

/** One spawn request, as the Host builds it. */
interface SpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    readonly stdin: 'ignore' | 'pipe' | { readonly data: string }
    readonly stdout: unknown
    readonly stderr: unknown
  }
  readonly graceMs: number
  readonly signal?: AbortSignal | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

/** What one spawned command produced, for assertions about argv. */
export interface SpawnRecord {
  readonly argv: readonly string[]
  readonly cwd: string
}

/** The subprocess provider plus the record of every command it was asked to run. */
export interface TestSubprocess {
  readonly provider: {
    resolveExecutable(command: string): Promise<string>
    spawn(spec: SpawnSpec): unknown
  }
  readonly commands: SpawnRecord[]
}

/** The tail-keeping collect reader the shipped service documents. */
function makeReader(maxBytes: number): { push(chunk: Buffer): void; reader: Reader } {
  let chunks: Buffer[] = []
  let total = 0
  let dropped = 0

  return {
    push(chunk: Buffer): void {
      chunks.push(chunk)
      total += chunk.length
      // Overflow keeps the TAIL: bytes are discarded from the front.
      while (total - dropped > maxBytes && chunks.length > 0) {
        const head = chunks[0]
        if (head === undefined) break
        const over = total - dropped - maxBytes
        if (head.length <= over) {
          chunks.shift()
          dropped += head.length
        } else {
          chunks[0] = head.subarray(over)
          dropped += over
        }
      }
    },
    reader: {
      readFrom(): { text: string; nextOffset: number; lossy: boolean } {
        return { text: Buffer.concat(chunks).toString('utf8'), nextOffset: total, lossy: dropped > 0 }
      },
    },
  }
}

/** Whether one stdio disposition is a collect mode rather than a literal. */
function collectLimit(mode: unknown): number | undefined {
  if (mode === null || typeof mode !== 'object') return undefined
  const maxBytes = (mode as { maxBytes?: unknown }).maxBytes
  return typeof maxBytes === 'number' ? maxBytes : undefined
}

/**
 * Build the subprocess provider the Host half consumes.
 * @param gitPath - the executable `resolveExecutable` answers with.
 * @returns the provider and the argv record of every command run.
 */
export function makeSubprocess(gitPath = 'git'): TestSubprocess {
  const commands: SpawnRecord[] = []

  const provider = {
    resolveExecutable(command: string): Promise<string> {
      if (command !== 'git') return Promise.reject(new Error(`unexpected executable ${command}`))
      if (gitPath === '') return Promise.reject(new Error('git not found on PATH'))
      return Promise.resolve(gitPath)
    },
    spawn(spec: SpawnSpec): unknown {
      commands.push({ argv: [...spec.argv], cwd: spec.cwd })

      const child = spawn(spec.argv[0] as string, spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      const stdoutLimit = collectLimit(spec.stdio.stdout)
      const stderrLimit = collectLimit(spec.stdio.stderr)
      const stdoutCollect = stdoutLimit === undefined ? undefined : makeReader(stdoutLimit)
      const stderrCollect = stderrLimit === undefined ? undefined : makeReader(stderrLimit)

      // A `data` listener switches a stream into flowing mode, which would race
      // the consumer's own `for await` iteration and could drop the first
      // chunks. Only a collect-mode stream gets one; a piped stream belongs to
      // the caller untouched.
      if (stdoutCollect !== undefined) {
        child.stdout?.on('data', (chunk: Buffer) => stdoutCollect.push(chunk))
      }
      if (stderrCollect !== undefined) {
        child.stderr?.on('data', (chunk: Buffer) => stderrCollect.push(chunk))
      }

      const onAbort = (): void => {
        child.kill('SIGKILL')
      }
      if (spec.signal !== undefined) {
        if (spec.signal.aborted) onAbort()
        else spec.signal.addEventListener('abort', onAbort, { once: true })
      }

      const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
      })

      return {
        // `'pipe'` exposes the raw stream; a collect mode exposes no stream.
        stdin: undefined,
        stdout: stdoutLimit === undefined ? child.stdout : undefined,
        stderr: stderrLimit === undefined ? child.stderr : undefined,
        collected: {
          ...(stdoutCollect === undefined ? {} : { stdout: stdoutCollect.reader }),
          ...(stderrCollect === undefined ? {} : { stderr: stderrCollect.reader }),
        },
        done,
        terminate(): void {
          child.kill('SIGKILL')
        },
        // `done` settles on `close`, so the managed range is already empty.
        waitForExit(signal?: AbortSignal): Promise<boolean> {
          if (signal?.aborted === true) return Promise.resolve(false)
          return done.then(
            () => true,
            () => true,
          )
        },
      }
    },
  }

  return { provider, commands }
}

/** A stand-in Cordis context carrying the services the Host reads. */
export interface TestContext {
  readonly ctx: import('@deepseek-ai/cordis').Context
  /** Every effect label the Host registered, in order. */
  readonly effects: string[]
  /** Every Fetch route the Host registered, in order. */
  readonly routes: Array<{ path: string; methods: readonly string[]; requestBody: string }>
  /** Invoke one registered route exactly as Connection would. */
  call(path: string, body: unknown, signal?: AbortSignal): Promise<Response>
  /**
   * Invoke one registered route with a **raw** body string, so a malformed or
   * empty body can be tested — {@link TestContext.call} always serializes a
   * well-formed object.
   */
  callRaw(path: string, rawBody: string, signal?: AbortSignal): Promise<Response>
  /** Run every disposer the registered effects returned, as unloading would. */
  dispose(): Promise<void>
  /** How many routes are currently registered. */
  live(): number
}

/** Options for {@link makeContext}. */
export interface ContextOptions {
  /** The workspace the named Session resolves to, or `undefined` for none. */
  readonly cwd?: string | undefined
  readonly cwdForSession?: (sessionId: string) => string | undefined
  /** The subprocess provider; omit to test the missing-service path. */
  readonly subprocess?: unknown
  /** Omit the connection service to test that failure path. */
  readonly withoutConnection?: boolean
  /**
   * Report the Session as unknown: `sessions.get()` answers `undefined` and
   * `sessionPersistence.stat()` answers `undefined`, so no source can resolve a
   * working directory. Wins over `cold` when both are set.
   */
  readonly unknownSession?: boolean
  /**
   * Omit the `sessionPersistence` service from the context entirely, as a Host
   * with no persistence backend does.
   */
  readonly withoutSessionPersistence?: boolean
  /**
   * A cold Session: `sessions.get()` answers `undefined` while persistence still
   * knows the Session and answers with {@link ContextOptions.cwd}. An
   * `unknownSession` setting takes precedence.
   */
  readonly cold?: boolean
  /** The error `sessionPersistence.stat()` rejects with, for the wrapped-failure path. */
  readonly statThrows?: unknown
  /** The events the stubs report, for the commit-message event fold. */
  readonly events?: readonly { type: string; data: unknown }[]
}

/**
 * Build a stand-in context around the real Host operations.
 * @param options - which services to supply.
 * @returns the context, the recorded effects, and the registered routes.
 */
export function makeContext(options: ContextOptions = {}): TestContext {
  const effects: string[] = []
  const routes: TestContext['routes'] = []
  const handlers = new Map<string, (request: Request) => Promise<Response>>()
  const disposers: Array<() => Promise<void> | void> = []

  const connection = {
    fetch: {
      register(route: {
        path: string
        methods: readonly string[]
        requestBody: string
        fetch: (request: Request) => Promise<Response>
      }): () => Promise<void> {
        if (handlers.has(route.path)) {
          throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
        }
        routes.push({ path: route.path, methods: route.methods, requestBody: route.requestBody })
        handlers.set(route.path, route.fetch)
        return async () => {
          handlers.delete(route.path)
        }
      },
    },
  }

  // A Session header with the option's workspace, or no workspace at all.
  const header = (sessionId: string): { id: string; cwd?: string } => {
    const cwd = options.cwdForSession?.(sessionId) ?? options.cwd
    return cwd === undefined ? { id: sessionId } : { id: sessionId, cwd }
  }
  const events = options.events ?? []
  // A cold Session is one the live store no longer holds; an unknown Session is
  // one no source knows, which subsumes the cold state.
  const liveMissing = options.unknownSession === true || options.cold === true

  const sessions = {
    get(sessionId: string): { header: { id: string; cwd?: string }; snapshotEvents(): readonly { type: string; data: unknown }[] } | undefined {
      if (liveMissing === true) return undefined
      return { header: header(sessionId), snapshotEvents: () => events }
    },
  }

  const sessionPersistence = {
    async stat(sessionId: string): Promise<{ header: { id: string; cwd?: string } } | undefined> {
      if (options.unknownSession === true) return undefined
      if (options.statThrows !== undefined) throw options.statThrows
      return { header: header(sessionId) }
    },
    async open(sessionId: string): Promise<{
      header: { id: string; cwd?: string }
      read(): Promise<{ events: readonly { type: string; data: unknown }[] }>
      close(): Promise<void>
    }> {
      return {
        header: header(sessionId),
        read: async () => ({ events }),
        close: async () => {},
      }
    },
  }

  const services = new Map<string, unknown>()
  if (options.withoutConnection !== true) services.set('connection', connection)
  services.set('sessions', sessions)
  if (options.withoutSessionPersistence !== true) services.set('sessionPersistence', sessionPersistence)

  const ctx = {
    subprocess: options.subprocess,
    effect(callback: () => unknown, label?: string): void {
      effects.push(label ?? '<unlabeled>')
      // The real `ctx.effect` runs the body and collects the disposer it
      // returns, so the stand-in does the same rather than discarding it.
      const returned = callback()
      if (typeof returned === 'function') disposers.push(returned as () => Promise<void> | void)
    },
    inject(): void {},
    on(): () => void {
      return () => {}
    },
    get(name: string): unknown {
      return services.get(name)
    },
  }

  return {
    ctx: ctx as unknown as import('@deepseek-ai/cordis').Context,
    effects,
    routes,
    async call(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
      return dispatch(path, JSON.stringify(body), signal)
    },
    async callRaw(path: string, rawBody: string, signal?: AbortSignal): Promise<Response> {
      return dispatch(path, rawBody, signal)
    },
    async dispose(): Promise<void> {
      for (const dispose of disposers.splice(0)) await dispose()
    },
    live(): number {
      return handlers.size
    },
  }

  /** Build one POST request against a registered route. */
  function dispatch(path: string, rawBody: string, signal?: AbortSignal): Promise<Response> {
    const handler = handlers.get(path)
    if (handler === undefined) return Promise.reject(new Error(`no route registered at ${path}`))
    return handler(
      new Request(`http://127.0.0.1:3082${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: rawBody,
        ...(signal === undefined ? {} : { signal }),
      }),
    )
  }
}

/**
 * Run one git command in a test repository.
 * @param cwd - the repository directory.
 * @param args - the arguments after `git`.
 * @returns the command's stdout.
 */
export function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', windowsHide: true })
}

/** A temporary directory removed by {@link cleanup}. */
const temporaries: string[] = []

/**
 * Create an empty temporary directory.
 * @param label - a prefix making a failure easy to attribute.
 * @returns the absolute path.
 */
export function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-git-scm-${label}-`))
  temporaries.push(dir)
  return dir
}

/**
 * Create a temporary git repository with a deterministic branch and identity.
 *
 * The identity is configured inside the repository rather than inherited from
 * the machine, so a commit test does not depend on the developer's global git
 * config. `core.autocrlf` is disabled so a diff is byte-comparable on Windows.
 * @param label - a prefix for the directory name.
 * @param branch - the branch name HEAD is pointed at.
 * @returns the absolute repository path.
 */
export function makeRepo(label: string, branch = 'main', format?: 'sha256'): string {
  const dir = tempDir(label)
  git(dir, ['init', '--quiet', ...(format === undefined ? [] : [`--object-format=${format}`])])
  git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
  git(dir, ['config', 'user.email', 'test@example.invalid'])
  git(dir, ['config', 'user.name', 'DSH Test'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  // Rename detection is on by default in modern git, but this suite asserts on
  // `2` records, so it is pinned rather than inherited from a git version.
  git(dir, ['config', 'status.renames', 'true'])
  git(dir, ['config', 'diff.renames', 'true'])
  return dir
}

/**
 * Write one file inside a directory, creating parents.
 * @param dir - the directory.
 * @param relativePath - the `/`-separated path below it.
 * @param content - the file's content.
 */
export function write(dir: string, relativePath: string, content: string): void {
  const parts = relativePath.split('/')
  const name = parts.pop()
  const parent = parts.length === 0 ? dir : join(dir, ...parts)
  if (parts.length > 0) mkdirSync(parent, { recursive: true })
  writeFileSync(join(parent, name as string), content, 'utf8')
}

/** Remove every temporary directory this module created. */
export function cleanup(): void {
  for (const dir of temporaries.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Read one route response body as its envelope.
 * @param response - the route's response.
 * @returns the parsed envelope.
 */
export async function envelope<Value>(response: Response): Promise<
  { ok: true; value: Value } | { ok: false; code: string; message: string; detail?: string }
> {
  return (await response.json()) as
    | { ok: true; value: Value }
    | { ok: false; code: string; message: string; detail?: string }
}
