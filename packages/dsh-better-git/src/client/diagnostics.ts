/**
 * Diagnostics presentation logic for the git output view.
 *
 * The view answers one question — *what did this plugin actually run, and what
 * did it say?* — so the decisions here are about turning one recorded invocation
 * into something readable: a command line that can be copied back into a
 * terminal, a duration a human can scan, and a single verdict about whether the
 * invocation is worth looking at.
 *
 * Two rules shape the rest:
 *
 * - **A failure must be visible, but not by color alone.** {@link outputTone}
 *   returns a name the stylesheet maps to a theme token, and the component also
 *   renders the exit code as text, so the state survives a monochrome display and
 *   a screen reader. No literal color appears anywhere in this path.
 * - **Empty is not the same as absent.** A command that printed nothing still
 *   has an entry; the view says so rather than rendering a blank box, because
 *   "git said nothing" is itself the diagnostic.
 * @module @local/dsh-git-scm/client/diagnostics
 */

import type { GitOutputEntry } from '../shared/index.js'

/** How one invocation reads at a glance. */
export type GitOutputTone =
  /** Exited 0. */
  | 'ok'
  /** Exited non-zero, or died from a signal. */
  | 'failed'
  /** Ran past its deadline or was cancelled. */
  | 'timedOut'

/** The three stream tabs one invocation's body is split across. */
export type GitOutputStreamId = 'stdout' | 'stderr'

/** Display order of the stream tabs; stderr first when there is any. */
export const GIT_OUTPUT_STREAM_ORDER: readonly GitOutputStreamId[] = ['stdout', 'stderr']

/**
 * Classify one invocation.
 *
 * A timeout outranks a non-zero exit: a command killed by its deadline has an
 * exit code that says nothing about the repository, and reporting it as an
 * ordinary failure would send a reader looking for a problem in their tree.
 * @param entry - the recorded invocation.
 * @returns the tone the row should be drawn in.
 */
export function outputTone(entry: GitOutputEntry): GitOutputTone {
  if (entry.timedOut) return 'timedOut'
  if (entry.exitCode === 0) return 'ok'
  return 'failed'
}

/**
 * Whether an invocation is a failure worth surfacing.
 * @param entry - the recorded invocation.
 * @returns whether the tone is not `ok`.
 */
export function outputFailed(entry: GitOutputEntry): boolean {
  return outputTone(entry) !== 'ok'
}

/**
 * How many invocations in a list failed.
 * @param entries - the recorded invocations.
 * @returns the count.
 */
export function failedCount(entries: readonly GitOutputEntry[]): number {
  let count = 0
  for (const entry of entries) {
    if (outputFailed(entry)) count += 1
  }
  return count
}

/**
 * Render one invocation's arguments as a command line.
 *
 * A `git` prefix is added so the line can be pasted into a shell, and an
 * argument containing whitespace or a quote is wrapped the way a POSIX shell
 * reads it. This is presentation only: the plugin never builds a command string
 * to execute — `./host/git.js` spawns an argv array — so a quoted argument here
 * cannot become a second command.
 * @param args - the arguments after the executable.
 * @returns the display line.
 */
export function commandLine(args: readonly string[]): string {
  return ['git', ...args].map(quoteArg).join(' ')
}

/**
 * Quote one argument when a shell would need it quoted.
 * @param arg - the raw argument.
 * @returns the argument, quoted only when necessary.
 */
function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"'\\$`|&;<>()*?[\]{}#~!]/.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

/**
 * A duration a human can scan at a glance.
 *
 * Milliseconds are not padded: `5 ms` and `5.0 s` are both read at a glance,
 * while `0.005 s` is not.
 * @param durationMs - the measured duration.
 * @returns the formatted duration.
 */
export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '—'
  if (durationMs < 1000) return `${String(Math.round(durationMs))} ms`
  return `${(durationMs / 1000).toFixed(1)} s`
}

/**
 * Render an exit code, including the "died from a signal" case the contract
 * models as `null`.
 * @param entry - the recorded invocation.
 * @returns the formatted exit code.
 */
export function formatExitCode(entry: Pick<GitOutputEntry, 'exitCode'>): string {
  if (entry.exitCode === null) return 'signal'
  return String(entry.exitCode)
}
