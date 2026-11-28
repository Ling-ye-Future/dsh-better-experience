/**
 * Host-side record of recent git invocations — the "show git output" view.
 *
 * This is a diagnostic aid, not an audit log. It lives in the Host process,
 * is never persisted, and holds only the last few commands so a failure the
 * user just saw can be explained. Recording is a fire-and-forget call from the
 * command layer; the ring never blocks or fails a git command.
 *
 * **No credential material is ever recorded.** The arguments are the command
 * line (which never carries credentials in this plugin — every path goes after
 * `--`, and nothing is passed through a shell), and the streams are clipped to
 * {@link GIT_SCM_OUTPUT_LIMITS.streamChars}. Nothing here is written to disk.
 * @module @local/dsh-git-scm/host/output
 */
import { GIT_SCM_OUTPUT_LIMITS, type GitOutputEntry, type GitOutputValue } from '../shared/index.js'

/**
 * One record before it is clipped into a {@link GitOutputEntry}.
 *
 * Kept as a separate shape so `record` can accept exactly what the command
 * layer already has — including the repository the command ran in, which the
 * command layer knows and the ring does not.
 */
export interface GitOutputRecord {
  /** Arguments after the `git` executable. */
  readonly args: readonly string[]
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly timedOut: boolean
  /** Absolute repository root the command ran in. */
  readonly cwd: string
}

/**
 * A bounded ring of recent git invocations.
 *
 * One instance per Host process. `record` never throws and never awaits, so a
 * diagnostic that goes wrong cannot take a git command down with it.
 */
export class GitOutputRing {
  private readonly entries: GitOutputEntry[] = []

  /** @param capacity - retained entries; defaults to the contract's limit. */
  constructor(private readonly capacity: number = GIT_SCM_OUTPUT_LIMITS.entries) {}

  /** Record one finished invocation. */
  record(item: GitOutputRecord): void {
    try {
      this.entries.push({
        at: Date.now(),
        args: [...item.args],
        exitCode: item.exitCode,
        stdout: clip(item.stdout),
        stderr: clip(item.stderr),
        durationMs: item.durationMs,
        timedOut: item.timedOut,
        cwd: item.cwd,
      })
      while (this.entries.length > this.capacity) this.entries.shift()
    } catch {
      // A recorder that throws would take a git command down with it. The ring
      // is a diagnostic, so it is deliberately fire-and-forget.
    }
  }

  /**
   * Read the ring, newest first.
   * @param repoRoot - when given, only commands that ran in this directory are returned.
   * @returns the entries, most recent first.
   */
  read(repoRoot?: string): GitOutputValue {
    const list = [...this.entries].reverse()
    return {
      entries: repoRoot === undefined ? list : list.filter((entry) => entry.cwd === repoRoot),
    }
  }
}

/** Clip one stream to the contract's per-stream ceiling. */
function clip(text: string): string {
  return text.length > GIT_SCM_OUTPUT_LIMITS.streamChars
    ? text.slice(0, GIT_SCM_OUTPUT_LIMITS.streamChars)
    : text
}

export type { GitOutputEntry, GitOutputValue }
