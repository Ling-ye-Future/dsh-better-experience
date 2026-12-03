import { type GitChangeEntry } from '../shared/index.js'

/**
 * Candidate spellings of the empty side of an untracked-file comparison.
 *
 * Showing an untracked file's contents as a diff means comparing it against an
 * empty side, which git expresses with its null device. Git for Windows accepts
 * both spellings in different builds — the POSIX `/dev/null` and the native
 * `nul` — and the wrong one is a fatal usage error rather than a diff, so both
 * are tried in order and the first that behaves like a diff wins. The
 * discriminator is the exit code: `--no-index` exits 0 when the sides are
 * identical, 1 when they differ, and 128+ on a fatal error.
 */
export const NULL_DEVICES: readonly string[] =
  process.platform === 'win32' ? ['/dev/null', 'nul'] : ['/dev/null']

/** Run a list of tasks with a bounded number in flight. */
export async function mapLimit<Item, Value>(
  items: readonly Item[],
  limit: number,
  task: (item: Item) => Promise<Value>,
): Promise<Value[]> {
  const results: Value[] = new Array<Value>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      const item = items[index]
      if (item === undefined) return
      results[index] = await task(item)
    }
  })
  await Promise.all(workers)
  return results
}

/** Compare two change lists for the `applied` flag. */
export function sameChanges(
  left: readonly GitChangeEntry[],
  right: readonly GitChangeEntry[],
): boolean {
  if (left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    return (
      other !== undefined &&
      entry.path === other.path &&
      entry.area === other.area &&
      entry.status === other.status &&
      entry.from === other.from
    )
  })
}

/** Split an aggregated `git diff` body into per-file patches keyed by repo path. */
export function splitAggregatedDiff(
  text: string,
  knownPaths: ReadonlySet<string>,
  streamTruncated: boolean,
): ReadonlyMap<string, { readonly text: string; readonly binary: boolean; readonly truncated: boolean }> {
  const out = new Map<string, { readonly text: string; readonly binary: boolean; readonly truncated: boolean }>()
  if (text === '') return out
  const starts: number[] = []
  if (text.startsWith('diff --git ')) starts.push(0)
  let searchFrom = 0
  for (;;) {
    const found = text.indexOf('\ndiff --git ', searchFrom)
    if (found === -1) break
    starts.push(found + 1)
    searchFrom = found + 12
  }
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!
    const end = i + 1 < starts.length ? starts[i + 1]! : text.length
    const patch = text.slice(start, end)
    const lineEnd = patch.indexOf('\n')
    const headerLine = (lineEnd === -1 ? patch : patch.slice(0, lineEnd)).replace(/\r$/, '')
    const rest = headerLine.slice('diff --git '.length)
    let matchedPath: string | undefined
    if (rest.startsWith('a/') && rest.length >= 7 && (rest.length - 5) % 2 === 0) {
      const len = (rest.length - 5) / 2
      const left = rest.slice(2, 2 + len)
      const sep = rest.slice(2 + len, 5 + len)
      const right = rest.slice(5 + len)
      if (sep === ' b/' && left === right && knownPaths.has(right)) {
        matchedPath = right
      }
    }
    if (matchedPath === undefined) {
      for (const candidate of knownPaths) {
        if (
          patch.includes(`\n+++ b/${candidate}\n`) ||
          patch.includes(`\n--- a/${candidate}\n`) ||
          rest.endsWith(` b/${candidate}`) ||
          rest.endsWith(` "b/${candidate.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
        ) {
          matchedPath = candidate
          break
        }
      }
    }
    if (matchedPath !== undefined) {
      const isLast = i === starts.length - 1
      out.set(matchedPath, {
        text: patch,
        binary: BINARY_MARKER.test(patch),
        truncated: isLast && streamTruncated,
      })
    }
  }
  return out
}

/** Flags every diff command carries, so the output is deterministic and inert. */
export const DIFF_FLAGS: readonly string[] = [
  '--no-color',
  // An external diff driver or a textconv filter is a configured program this
  // plugin would otherwise execute on request. Neither is needed to show a
  // unified diff, so both are off.
  '--no-ext-diff',
  '--no-textconv',
]

/** Git's own marker for a binary body. */
export const BINARY_MARKER = /^(Binary files |GIT binary patch)/m
