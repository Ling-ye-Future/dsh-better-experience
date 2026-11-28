/**
 * Git command execution: argv-only spawning, deadlines, bounded output, and
 * error classification.
 *
 * Everything about running git lives here so that no call site can get it
 * wrong in a way that matters:
 *
 * - **No shell, ever.** The command is an `argv` array handed straight to
 *   `ctx.subprocess.spawn`. There is no string concatenation to quote wrongly
 *   and no shell metacharacter that can be interpreted, which is what makes a
 *   path containing `;`, `$(…)`, or a quote inert data rather than code.
 * - **Paths go after `--`.** {@link pathspecArgs} is the only way this module
 *   builds a path list, so a repository path that begins with `-` is read as a
 *   path and never as an option.
 * - **Every command has a deadline, merged with the request's cancellation.**
 *   A `git` that blocks on a credential prompt or a lock file cannot pin a
 *   request open forever.
 * - **Output is bounded.** Collection is capped per stream, and a clipped
 *   stream is reported rather than silently truncated.
 *
 * Two output shapes are needed, and they differ in a way that matters:
 * {@link runGitResolved} collects a stream and keeps its **tail** (the right
 * choice for diagnostics and for `status`, which is refused outright if it
 * overflows), while {@link runGitHead} keeps the **head** (the right choice for
 * a diff, where the end of a clipped body is useless).
 *
 * Classification is the point of the last section: a missing executable, a
 * non-zero exit, a deadline, a cancellation, and an over-large body are
 * different codes, because the client shows different things for each.
 * @module @local/dsh-git-scm/host/git
 */
import { resolve } from 'node:path'
import { GitScmError, errorMessage, truncateDetail } from './errors.js'
import type { GitSubprocessHandle, GitSubprocessRuntime, HostServiceView } from './services.js'
import type { GitOutputRing } from './output.js'

/**
 * The process-wide output ring, if one was installed.
 *
 * Kept as a module-level hook rather than a `HostServiceView` member so the
 * command layer does not need to know about diagnostics: `git.ts` is the one
 * place every invocation passes, so it is the one place recording has to live.
 */
let outputRing: GitOutputRing | undefined

/**
 * Install the diagnostics ring, unless one is already installed.
 *
 * First-writer-wins on purpose: a second `GitScmHost` in the same process — a
 * reload that did not unload the first, or a test driving two Hosts — would
 * otherwise silently steal the hook, and the commands the first Host still runs
 * would be recorded nowhere the first Host can read. Only the first ring is
 * asked for by the view that reports it, so only the first may own it.
 * @param ring - the ring to record into.
 */
export function installOutputRing(ring: GitOutputRing): void {
  if (outputRing === undefined) outputRing = ring
}

/** Default ceiling on one command's stdout, in bytes. */
export const DEFAULT_STDOUT_BYTES = 8 * 1024 * 1024

/** Default ceiling on one command's stderr, in bytes. */
export const DEFAULT_STDERR_BYTES = 256 * 1024

/** Default wall-clock ceiling for one git command, in milliseconds. */
export const DEFAULT_DEADLINE_MS = 20_000

/** Grace given to the provider's termination procedure, in milliseconds. */
const TERMINATION_GRACE_MS = 2_000

/**
 * Environment every git command inherits.
 *
 * `GIT_TERMINAL_PROMPT=0` turns a credential prompt into an immediate failure
 * instead of a child that waits on a terminal nobody is attached to — the
 * single most likely way for a plugin-spawned git to hang. The pager and editor
 * variables are neutralized for the same reason: this plugin never wants an
 * interactive git, and `git commit -m` must never open an editor.
 *
 * Nothing here overrides a user's own git configuration beyond interactivity:
 * a plugin that silently ignored `~/.gitconfig` would act on a different
 * repository than the user's own terminal does.
 */
const BASE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
}

/**
 * Environment for a command that only reads.
 *
 * `GIT_OPTIONAL_LOCKS=0` stops a read from taking the index lock, so a status
 * refresh cannot collide with a concurrent mutation in another process — and so
 * read-only requests stay genuinely concurrent.
 */
const READ_ENV: Readonly<Record<string, string>> = {
  ...BASE_ENV,
  GIT_OPTIONAL_LOCKS: '0',
}

/** One command's result, whether or not it succeeded. */
export interface GitRunResult {
  /** Process exit code; `null` when it died from a signal. */
  readonly exitCode: number | null
  /** Terminating signal, when it died from one. */
  readonly signal: string | null
  /** Decoded stdout, possibly clipped to the configured ceiling. */
  readonly stdout: string
  /** Decoded stderr, possibly clipped. */
  readonly stderr: string
  /** True when stdout lost its head to the byte ceiling. */
  readonly stdoutTruncated: boolean
  /** True when stderr lost its head to the byte ceiling. */
  readonly stderrTruncated: boolean
}

/** One command request. */
export interface GitRunOptions {
  /** Absolute working directory — always a repository root the Host resolved. */
  readonly cwd: string
  /** Arguments after the `git` executable. Never a shell string. */
  readonly args: readonly string[]
  /** Caller cancellation, e.g. the HTTP request's own signal. */
  readonly signal?: AbortSignal | undefined
  /** Wall-clock ceiling; defaults to {@link DEFAULT_DEADLINE_MS}. */
  readonly deadlineMs?: number | undefined
  /** stdout ceiling in bytes; defaults to {@link DEFAULT_STDOUT_BYTES}. */
  readonly stdoutBytes?: number | undefined
  /** stderr ceiling in bytes; defaults to {@link DEFAULT_STDERR_BYTES}. */
  readonly stderrBytes?: number | undefined
  /** Read-only command: disables the index lock and any optional write. */
  readonly readOnly?: boolean | undefined
  /**
   * Return the result even on a non-zero exit.
   *
   * Used by the predicate-shaped calls (`rev-parse --verify HEAD`,
   * `diff --quiet`), where a non-zero exit is the answer rather than a failure.
   */
  readonly tolerateNonZero?: boolean | undefined
  /** Extra environment entries merged over the base set. */
  readonly env?: Readonly<Record<string, string>> | undefined
  /** Keep URL-bearing argv and output out of diagnostics and error details. */
  readonly sensitive?: boolean
}

/** One head-truncating command request. */
export interface GitHeadOptions {
  /** Absolute working directory — always a repository root the Host resolved. */
  readonly cwd: string
  /** Arguments after the `git` executable. Never a shell string. */
  readonly args: readonly string[]
  /** Caller cancellation, e.g. the HTTP request's own signal. */
  readonly signal?: AbortSignal | undefined
  /** Wall-clock ceiling; defaults to {@link DEFAULT_DEADLINE_MS}. */
  readonly deadlineMs?: number | undefined
  /**
   * Ceiling on retained stdout, in **characters** of decoded text.
   *
   * The contract's ceiling is expressed in bytes; for the UTF-8 diff text this
   * is applied to, a character is a byte for the ASCII that dominates a diff,
   * so the two agree except on content that is almost entirely non-ASCII, where
   * this is the stricter of the two.
   */
  readonly headChars: number
  /** stderr ceiling in bytes; defaults to {@link DEFAULT_STDERR_BYTES}. */
  readonly stderrBytes?: number | undefined
  /** Read-only command: disables the index lock and any optional write. */
  readonly readOnly?: boolean | undefined
  /** Return the result even on a non-zero exit (`diff --no-index` exits 1). */
  readonly tolerateNonZero?: boolean | undefined
  /** Extra environment entries merged over the base set. */
  readonly env?: Readonly<Record<string, string>> | undefined
}

/** One head-truncating command's result. */
export interface GitHeadResult {
  /** Process exit code; `null` when it died from a signal. */
  readonly exitCode: number | null
  /** Terminating signal, when it died from one. */
  readonly signal: string | null
  /** The retained head of stdout. */
  readonly text: string
  /** True when stdout continued past the ceiling and was clipped. */
  readonly truncated: boolean
  /** Decoded stderr, possibly clipped. */
  readonly stderr: string
}

/**
 * Build the argument list that places repository paths after `--`.
 *
 * This is the only function in the plugin that appends paths to a git command.
 * Routing every path-bearing command through it is what guarantees a path
 * beginning with `-` is never parsed as an option.
 * @param paths - validated repository-relative paths.
 * @returns the `--` separator followed by the paths.
 */
export function pathspecArgs(paths: readonly string[]): readonly string[] {
  return ['--', ...paths]
}

/** A deadline merged with a caller's cancellation, and which of the two fired. */
interface MergedDeadline {
  readonly signal: AbortSignal
  /** True when the timer fired rather than the caller cancelling. */
  readonly timedOut: () => boolean
  dispose(): void
}

/**
 * Merge a caller signal with a wall-clock deadline into one signal.
 *
 * The two causes are kept distinguishable on purpose: a deadline and a client
 * cancellation both surface as `git-scm/timeout`, but the message differs, and
 * a caller must not be told it timed out when it was the one who cancelled.
 * @param external - the caller's signal, when it supplied one.
 * @param deadlineMs - wall-clock ceiling in milliseconds.
 * @returns the merged signal and its disposition.
 */
function mergeDeadline(external: AbortSignal | undefined, deadlineMs: number): MergedDeadline {
  const controller = new AbortController()
  let timedOut = false

  const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, deadlineMs)

  const forward = (): void => controller.abort()
  if (external !== undefined) {
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', forward, { once: true })
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', forward)
    },
  }
}

/**
 * Build the environment for one command.
 * @param readOnly - whether the command only reads.
 * @param extra - caller-supplied entries merged last.
 * @returns the environment entries for the spawn spec.
 */
function environmentFor(
  readOnly: boolean | undefined,
  extra: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  return { ...(readOnly === true ? READ_ENV : BASE_ENV), ...extra }
}

/**
 * Read one collected stream, reporting whether its head was lost.
 * @param handle - the closed process handle.
 * @param stream - which collected stream to read.
 * @returns the decoded text and its truncation flag.
 */
function readCollected(
  handle: GitSubprocessHandle,
  stream: 'stdout' | 'stderr',
): { text: string; truncated: boolean } {
  const reader = stream === 'stdout' ? handle.collected.stdout : handle.collected.stderr
  if (reader === undefined) return { text: '', truncated: false }
  const read = reader.readFrom(0)
  return { text: read.text, truncated: read.lossy }
}

/**
 * Await one handle's outcome and quiescence.
 *
 * Collected pipes are drained after the spawned command reports its outcome, so
 * the managed range is awaited before its readers are consulted. A wait that
 * loses the race with the deadline is not an error: the outcome is already the
 * answer, and the collected readers stay readable after settlement.
 * @param handle - the live handle.
 * @param deadline - the merged deadline.
 * @param options - the command request, for classification.
 * @returns the process outcome.
 * @throws {GitScmError} classified on a deadline, a cancellation, or a spawn failure.
 */
async function settle(
  handle: GitSubprocessHandle,
  deadline: MergedDeadline,
  options: Pick<GitRunOptions, 'args' | 'signal' | 'deadlineMs' | 'sensitive'>,
): Promise<{ exitCode: number | null; signal: string | null }> {
  const outcome = await awaitOutcome(handle, deadline, options)

  // A deadline or cancellation outranks the exit code: a process killed by the
  // abort escalation reports a signal, and reporting that as `git-failed` would
  // blame the repository for the caller's own timeout.
  if (deadline.timedOut()) throw timeoutError(options)
  if (options.signal?.aborted === true) throw cancelledError()
  return outcome
}

/**
 * Await one handle's outcome, then its managed range's quiescence.
 * @param handle - the live handle.
 * @param deadline - the merged deadline.
 * @param options - the command request, for classification.
 * @returns the process outcome.
 * @throws {GitScmError} classified on a deadline, a cancellation, or a spawn failure.
 */
async function awaitOutcome(
  handle: GitSubprocessHandle,
  deadline: MergedDeadline,
  options: Pick<GitRunOptions, 'args' | 'signal' | 'deadlineMs' | 'sensitive'>,
): Promise<{ exitCode: number | null; signal: string | null }> {
  try {
    const outcome = await handle.done
    try {
      await handle.waitForExit(deadline.signal)
    } catch {
      // The provider could not observe its range; the outcome above is still
      // the answer, and the collected readers remain readable.
    }
    return outcome
  } catch (error) {
    if (deadline.timedOut()) throw timeoutError(options)
    if (options.signal?.aborted === true) throw cancelledError()
    throw new GitScmError('git-scm/git-failed', options.sensitive ? 'git failed to run' : `git failed to run: ${errorMessage(error)}`)
  }
}

/**
 * Await one handle's outcome and quiescence, disposing the deadline either way.
 * @param handle - the live handle.
 * @param deadline - the merged deadline.
 * @param options - the command request, for classification.
 * @returns the process outcome.
 * @throws {GitScmError} classified on a deadline, a cancellation, or a spawn failure.
 */
function settleAndDispose(
  handle: GitSubprocessHandle,
  deadline: MergedDeadline,
  options: Pick<GitRunOptions, 'args' | 'signal' | 'deadlineMs' | 'sensitive'>,
): Promise<{ exitCode: number | null; signal: string | null }> {
  return (async () => {
    try {
      return await settle(handle, deadline, options)
    } finally {
      deadline.dispose()
    }
  })()
}
/**
 * Run one git command, retaining the **tail** of stdout.
 *
 * A collected stream keeps its **tail**: if stdout overflows its ceiling the
 * result says so through {@link GitRunResult.stdoutTruncated} rather than
 * silently reporting a body with its beginning missing.
 * @param services - the Host service view.
 * @param executable - an already-resolved absolute git path.
 * @param options - the command request.
 * @returns the command's exit facts and bounded output.
 * @throws {GitScmError} classified on a non-zero exit, a deadline, or a cancellation.
 */
export async function runGitResolved(
  services: HostServiceView,
  executable: string,
  options: GitRunOptions,
): Promise<GitRunResult> {
  const subprocess = requireSubprocess(services)
  const deadline = mergeDeadline(options.signal, options.deadlineMs ?? DEFAULT_DEADLINE_MS)
  const startedAt = Date.now()

  let handle: GitSubprocessHandle
  try {
    handle = subprocess.spawn({
      argv: [executable, ...options.args],
      cwd: options.cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: options.stdoutBytes ?? DEFAULT_STDOUT_BYTES },
        stderr: { maxBytes: options.stderrBytes ?? DEFAULT_STDERR_BYTES },
      },
      graceMs: TERMINATION_GRACE_MS,
      signal: deadline.signal,
      env: environmentFor(options.readOnly, options.env),
    })
  } catch (error) {
    deadline.dispose()
    // `spawn` throws synchronously for a pre-aborted signal or an invalid spec;
    // both are classified here rather than surfacing as an internal error.
    if (deadline.timedOut()) throw timeoutError(options)
    if (options.signal?.aborted === true) throw cancelledError()
    throw new GitScmError('git-scm/git-failed', options.sensitive ? 'could not start git' : `could not start git: ${errorMessage(error)}`)
  }

  const outcome = await settleAndDispose(handle, deadline, options)

  const stdout = readCollected(handle, 'stdout')
  const stderr = readCollected(handle, 'stderr')

  const result: GitRunResult = {
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
  }

  // Recorded whether or not the exit was a failure: the diagnostics view is
  // exactly how the user explains a failure to themselves. The cwd is
  // normalized because the reader compares it against a root that came through
  // `path.resolve`, and on Windows the two spellings can otherwise differ.
  if (!options.sensitive) outputRing?.record({
    args: options.args,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Date.now() - startedAt,
    timedOut: false,
    cwd: resolve(options.cwd),
  })

  if (outcome.exitCode !== 0 && options.tolerateNonZero !== true) {
    throw new GitScmError(
      'git-scm/git-failed',
      `git ${options.args[0] ?? ''} exited with ${outcome.exitCode ?? outcome.signal ?? 'unknown'}`.trim(),
      options.sensitive ? undefined : stderr.text,
    )
  }
  return result
}

/**
 * Run one git command, retaining the **head** of stdout.
 *
 * This exists because a collected stream keeps its tail, and the tail of a
 * clipped diff is useless: the UI wants the beginning of the change. The stream
 * is consumed to the end even after the ceiling is reached — stopping the read
 * would fill the pipe and block the child forever.
 * @param executable - the git resolution cache.
 * @param services - the Host service view.
 * @param options - the command request.
 * @returns the retained head, its truncation flag, and the command's exit facts.
 * @throws {GitScmError} classified on a non-zero exit, a deadline, or a cancellation.
 */
export async function runGitHead(
  executable: GitExecutable,
  services: HostServiceView,
  options: GitHeadOptions,
): Promise<GitHeadResult> {
  const path = await executable.path()
  const subprocess = requireSubprocess(services)
  const deadline = mergeDeadline(options.signal, options.deadlineMs ?? DEFAULT_DEADLINE_MS)

  let handle: GitSubprocessHandle
  try {
    handle = subprocess.spawn({
      argv: [path, ...options.args],
      cwd: options.cwd,
      stdio: {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: { maxBytes: options.stderrBytes ?? DEFAULT_STDERR_BYTES },
      },
      graceMs: TERMINATION_GRACE_MS,
      signal: deadline.signal,
      env: environmentFor(options.readOnly, options.env),
    })
  } catch (error) {
    deadline.dispose()
    if (deadline.timedOut()) throw timeoutError(options)
    if (options.signal?.aborted === true) throw cancelledError()
    throw new GitScmError('git-scm/git-failed', `could not start git: ${errorMessage(error)}`)
  }

  const decoder = new TextDecoder('utf-8')
  let text = ''
  let truncated = false

  const stdout = handle.stdout
  if (stdout !== undefined) {
    try {
      for await (const chunk of stdout) {
        if (truncated) continue
        const piece = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        const remaining = options.headChars - text.length
        if (piece.length >= remaining) {
          text += piece.slice(0, remaining)
          truncated = true
          continue
        }
        text += piece
      }
      if (!truncated) text += decoder.decode()
    } catch {
      // A stream error leaves whatever was already read, which is still the
      // most useful thing to show; the exit facts below decide success.
    }
  }

  const outcome = await settleAndDispose(handle, deadline, options)

  const stderr = readCollected(handle, 'stderr')
  if (outcome.exitCode !== 0 && options.tolerateNonZero !== true) {
    throw new GitScmError(
      'git-scm/git-failed',
      `git ${options.args[0] ?? ''} exited with ${outcome.exitCode ?? outcome.signal ?? 'unknown'}`.trim(),
      stderr.text,
    )
  }

  return {
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    text,
    truncated,
    stderr: stderr.text,
  }
}

/**
 * Resolve the git executable once and remember it.
 *
 * Resolution is a PATH search that can hit the filesystem, so a successful
 * result is cached for the plugin's lifetime. A failure is **not** cached: a
 * user who installs git mid-session gets a working plugin on the next request
 * rather than a permanently poisoned cache.
 */
export class GitExecutable {
  private readonly services: HostServiceView
  private resolved: Promise<string> | undefined

  /** @param services - the Host service view carrying `ctx.subprocess`. */
  constructor(services: HostServiceView) {
    this.services = services
  }

  /**
   * Resolve, or return the cached resolution of, the git executable.
   * @returns an absolute path to git.
   * @throws {GitScmError} `git-scm/git-unavailable` when git cannot be resolved.
   */
  async path(): Promise<string> {
    this.resolved ??= this.resolve()
    try {
      return await this.resolved
    } catch (error) {
      this.resolved = undefined
      throw error
    }
  }

  private async resolve(): Promise<string> {
    const subprocess = requireSubprocess(this.services)
    try {
      return await subprocess.resolveExecutable('git')
    } catch (error) {
      throw new GitScmError(
        'git-scm/git-unavailable',
        'git could not be found in the Session execution environment',
        errorMessage(error),
      )
    }
  }
}

/**
 * Run one git command, resolving the executable through the cache.
 * @param executable - the resolution cache.
 * @param services - the Host service view.
 * @param options - the command request.
 * @returns the command's exit facts and bounded output.
 */
export function runGit(
  executable: GitExecutable,
  services: HostServiceView,
  options: GitRunOptions,
): Promise<GitRunResult> {
  return executable.path().then((path) => runGitResolved(services, path, options))
}

/**
 * Read the subprocess service or refuse.
 * @param services - the Host service view.
 * @returns the subprocess runtime.
 * @throws {GitScmError} `git-scm/git-unavailable` when the service is absent.
 */
function requireSubprocess(services: HostServiceView): GitSubprocessRuntime {
  const subprocess = services.subprocess()
  if (subprocess === undefined) {
    throw new GitScmError(
      'git-scm/git-unavailable',
      'the subprocess service is not available in this Host',
    )
  }
  return subprocess
}

/**
 * Build the deadline failure.
 * @param options - the command that ran out of time.
 * @returns the classified error.
 */
function timeoutError(options: {
  readonly args: readonly string[]
  readonly deadlineMs?: number | undefined
}): GitScmError {
  const seconds = Math.round((options.deadlineMs ?? DEFAULT_DEADLINE_MS) / 1000)
  return new GitScmError(
    'git-scm/timeout',
    `git ${options.args[0] ?? ''} did not finish within ${seconds}s`.trim(),
  )
}

/**
 * Build the caller-cancellation failure.
 * @param stderr - whatever the command had written when it was stopped.
 * @returns the classified error.
 */
export function cancelledError(stderr?: string): GitScmError {
  return new GitScmError(
    'git-scm/timeout',
    'the request was cancelled before git finished',
    stderr === undefined || stderr === '' ? undefined : truncateDetail(stderr),
  )
}
