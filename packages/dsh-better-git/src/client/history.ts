/**
 * History presentation logic: the commit graph, the ordering controls, and the
 * ref lists.
 *
 * Everything the history view decides that is not "draw a box" lives here rather
 * than inside a component, so it can be tested without a DOM. Three problems are
 * solved:
 *
 * 1. **Lane assignment.** A list of commits with parent links becomes, for each
 *    commit, a lane and the segments that connect it to the rows around it.
 * 2. **The view's own controls.** Sort key, direction, the debounced search box,
 *    and the filter fields, all normalized to what the wire contract accepts.
 * 3. **Refs.** Branches, remote branches, and tags grouped for display, with the
 *    names the branch filter offers.
 *
 * ## What the graph needs from the Host, and why it is stated here
 *
 * The lane assignment requires **non-increasing commit time** — a parent never
 * appears before its child. That is what `date` descending and `topological`
 * give. The contract's other two orders (`author`, `message`) sort by a field
 * unrelated to time and so cannot carry a graph; {@link isGraphOrder} is the one
 * predicate that decides it, and the view draws edges only when it holds.
 * {@link layoutCommitGraph} still accepts any order without throwing — it simply
 * draws what the list describes — so a Host that sorted differently degrades to a
 * messy drawing instead of an exception. That looseness is deliberate: a client
 * that crashed on an unexpected order would be worse than one that draws it.
 *
 * ## The lane algorithm
 *
 * One pass over the rows, maintaining the lanes that are still "waiting" for a
 * commit. Each lane holds the hash of the commit it is waiting for, or `null` for
 * a lane with no expected commit (which exists only in the instant between a
 * merge consuming several lanes and being placed into one of them).
 *
 * Per commit:
 *
 * - It takes over the leftmost lane waiting for it, or — when no lane waits for
 *   it, which is the first row and the first row of each disjoint chain — a free
 *   lane at the left.
 * - Every other lane that was waiting for it is a merge, and those lanes close
 *   here, each drawn sloping into the commit's own lane so the row reads as the
 *   join it is.
 * - An opening row receives its parent edges. `parents[0]` continues the commit's
 *   own lane; every other parent is routed to a lane already waiting for that
 *   commit, or to a free lane, and its segment springs rightwards from the commit.
 *
 * A merge therefore leaves its extra lanes spent. They are not compacted while
 * other lines still run to their right — closing them would drag those lines
 * sideways and make a long-lived branch wander across the drawing. They are
 * reused by the next commit that needs a lane, and {@link compactLanes} reclaims
 * any that end up past the rightmost live line.
 */
import type {
  GitLogCommit,
  GitLogSort,
  GitLogValue,
  GitRef,
  GitRefsValue,
  GitRemoteInfo,
  GitSortDirection,
} from '../shared/index.js'
import type { GitScmLocaleKey } from './locales.js'

// ── The graph ────────────────────────────────────────────────────────────────

/** How one lane segment relates to the commit on its row. */
export type GitGraphSegmentKind =
  /** The commit's own lane: a dot, or the vertical line through it. */
  | 'node'
  /** A lane that connects straight through this row. */
  | 'pass'
  /** A lane that begins at this row: a parent's own lane, opening rightwards. */
  | 'branch'
  /** A lane that ends at this row, sloping in: a merge edge or a converging lane. */
  | 'join'

/** One drawn lane segment, positioned in lane widths from the left edge. */
export interface GitGraphSegment {
  /** Column the segment starts in. */
  readonly from: number
  /** Column the segment ends in; equal to `from` for a vertical run. */
  readonly to: number
  readonly kind: GitGraphSegmentKind
}

/**
 * Directional curve connecting two lanes on one commit row.
 *
 * Unlike {@link GitGraphSegment}, which normalizes `from <= to`, this preserves
 * which column the curve leaves (`fromLane`) and which column it arrives at
 * (`toLane`) so both leftward and rightward forks/merges render accurately.
 */
export interface GitGraphDirectedEdge {
  readonly kind: 'join' | 'branch'
  readonly fromLane: number
  readonly toLane: number
  readonly colorLane: number
}

/** One commit's place in the graph. */
export interface GitGraphRow {
  /** The commit's lane, counted in lane widths from the left. */
  readonly lane: number
  /** 0-based position in the value this layout was computed from. */
  readonly index: number
  /** The segments this row draws, ordered left to right. */
  readonly segments: readonly GitGraphSegment[]
  /** True when any segment is wider than the row, so the graph needs the room. */
  readonly opensLane: boolean
  /** True when an upper lane entered this commit's node from a child row above. */
  readonly hasChildAbove: boolean
  /** True when this commit continues downward to a first parent on its own lane. */
  readonly hasParentBelow: boolean
  /** Lanes passing straight through this row from top (`0%`) to bottom (`100%`). */
  readonly passLanes: readonly number[]
  /** Directional fork (`branch`) and convergence (`join`) curves on this row. */
  readonly directedEdges: readonly GitGraphDirectedEdge[]
  /** Active lanes exiting the bottom of this row (for expanded-detail rail continuation). */
  readonly outgoingLanes: readonly number[]
}

/** A laid-out history: the rows, in the order they were given. */
export interface GitGraphLayout {
  readonly rows: readonly GitGraphRow[]
  /**
   * The widest lane count over the whole list.
   *
   * Every row is padded to this so the text of two rows always starts at the
   * same place; a graph whose text column moved row by row would be unreadable.
   */
  readonly lanes: number
}

/**
 * Lay out the commit graph for one history page.
 *
 * @param commits - commits in the order the Host returned them. For a graph to
 *   mean anything this must be non-increasing in commit time; see the module doc.
 * @returns one row per commit, plus the lane count to reserve.
 */
export function layoutCommitGraph(commits: readonly GitLogCommit[]): GitGraphLayout {
  /** lane index → the hash that lane is waiting for; `null` accepts anything. */
  let lanes: (string | null)[] = []
  const rows: GitGraphRow[] = []
  let widest = 0

  /**
   * Find the leftmost lane that may be used for `hash`.
   *
   * A lane already waiting for the hash is preferred over an idle one: taking an
   * idle lane instead would abandon the line that was leading to this commit.
   * @param hash - the commit the lane must be waiting for.
   * @param taken - lanes already decided on this row.
   * @returns the lane index, opening a new lane when every one is spoken for.
   */
  const route = (hash: string, taken: ReadonlySet<number>): number => {
    for (let index = 0; index < lanes.length; index += 1) {
      if (!taken.has(index) && lanes[index] === hash) return index
    }
    for (let index = 0; index < lanes.length; index += 1) {
      if (!taken.has(index) && lanes[index] === null) return index
    }
    lanes.push(null)
    return lanes.length - 1
  }

  for (let index = 0; index < commits.length; index += 1) {
    const commit = commits[index]
    if (commit === undefined) continue
    const { hash, parents } = commit

    // Snapshot active lanes entering from the row above before mutating `lanes`.
    const activeAtTop = new Set<number>()
    for (let col = 0; col < lanes.length; col += 1) {
      if (lanes[col] !== null) activeAtTop.add(col)
    }

    // Every lane waiting for this commit. The leftmost of them becomes the
    // commit's own; the others are lanes that converge here.
    const waiting: number[] = []
    for (let lane = 0; lane < lanes.length; lane += 1) {
      if (lanes[lane] === hash) waiting.push(lane)
    }

    const lane = waiting.length > 0 ? (waiting[0] ?? 0) : route(hash, new Set<number>())
    const hasChildAbove = waiting.includes(lane)
    const taken = new Set<number>([lane])
    const segments: GitGraphSegment[] = []
    const directedEdges: GitGraphDirectedEdge[] = []
    const reusedParentLanes = new Set<number>()
    let maxRowColumn = lane

    /**
     * A segment between two lanes, always stored left-to-right.
     *
     * The endpoints are normalized because the drawing only cares which two x
     * positions a line spans, but the model's invariant — an edge never runs
     * right-to-left — is what lets the renderer assume `from <= to`. A merge
     * whose second parent sits in a lane to the right of the merge's own lane
     * would otherwise produce a backwards edge.
     */
    const span = (left: number, right: number, kind: GitGraphSegmentKind): GitGraphSegment =>
      left <= right ? { from: left, to: right, kind } : { from: right, to: left, kind }

    // The converging lanes are placed first and release their columns once joined,
    // so a completed side branch does not linger as a zombie rail below its base.
    for (const other of waiting) {
      if (other === lane) continue
      lanes[other] = null
      maxRowColumn = Math.max(maxRowColumn, other)
      segments.push(span(other, lane, 'join'))
      directedEdges.push({
        kind: 'join',
        fromLane: other,
        toLane: lane,
        colorLane: other,
      })
    }

    // This commit's own first parent continues its lane. An empty parent list is
    // the end of the line, so the lane is left idle and stays free for whatever
    // comes after it.
    const first = parents[0]
    const hasParentBelow = first !== undefined
    if (first !== undefined) {
      lanes[lane] = first
      taken.add(lane)
    } else {
      lanes[lane] = null
    }

    // A merge's remaining parents are routed to a lane already waiting for them,
    // or to an idle one.
    for (const parent of parents) {
      if (parent === first) continue
      const target = route(parent, taken)
      if (target === lane) {
        // A second parent equal to the first is malformed and cannot happen; the
        // branch is kept so a hostile input cannot make two lines share a column.
        continue
      }
      const existing = lanes[target]
      const alreadyRunning = activeAtTop.has(target) && existing === parent
      lanes[target] = parent
      taken.add(target)
      maxRowColumn = Math.max(maxRowColumn, target)
      directedEdges.push({
        kind: 'branch',
        fromLane: lane,
        toLane: target,
        colorLane: target,
      })
      if (alreadyRunning) {
        // Keep the existing column's straight-through rail intact while also
        // branching into it via `directedEdges`.
        reusedParentLanes.add(target)
        continue
      }
      segments.push(span(target, lane, 'branch'))
    }

    compactLanes(lanes, lane + 1)
    segments.push({ from: lane, to: lane, kind: 'node' })
    const passLanes: number[] = []
    for (let column = 0; column < lanes.length; column += 1) {
      if (reusedParentLanes.has(column)) {
        passLanes.push(column)
        segments.push({ from: column, to: column, kind: 'pass' })
        continue
      }
      if (column === lane || taken.has(column)) continue
      if (lanes[column] === null) continue
      passLanes.push(column)
      segments.push({ from: column, to: column, kind: 'pass' })
    }
    segments.sort((left, right) => left.from - right.from || left.to - right.to)

    const outgoingLanes: number[] = []
    for (let column = 0; column < lanes.length; column += 1) {
      if (lanes[column] !== null) outgoingLanes.push(column)
    }

    widest = Math.max(widest, lanes.length, maxRowColumn + 1)
    rows.push({
      lane,
      index,
      segments,
      opensLane: segments.some((segment) => segment.to > segment.from),
      hasChildAbove,
      hasParentBelow,
      passLanes,
      directedEdges,
      outgoingLanes,
    })
  }

  return { rows, lanes: Math.max(widest, 1) }
}

/**
 * Drop the lanes past the rightmost one that is still leading somewhere.
 *
 * A lane left idle by a merge may sit to the right of every live line, and
 * leaving it would pad every row by a column nothing ever draws in. Object lanes
 * *between* live ones are deliberately kept: they are the reserved space the next
 * opening lane uses, and reclaiming them would shift a live line sideways.
 *
 * The floor is the commit's own lane plus one. A commit that ends a line — a root,
 * or a merge's second parent that is itself a root — leaves its own lane idle, and
 * reclaiming *that* column would put this row's node outside the reserved width.
 * @param lanes - the lane array, mutated in place.
 * @param floor - the smallest length to keep, so the current row still fits.
 */
/**
 * Prune parent references absent from a filtered commit list when free-text or
 * author filtering hides intermediate commits, preventing dangling parent hashes
 * from opening dozens of unclosed lanes.
 */
export function prepareCommitsForGraph(
  commits: readonly GitLogCommit[],
  isTextFiltered: boolean,
): readonly GitLogCommit[] {
  if (!isTextFiltered || commits.length === 0) return commits
  const present = new Set<string>()
  for (const commit of commits) present.add(commit.hash)
  return commits.map((commit) => {
    if (commit.parents.every((parent) => present.has(parent))) return commit
    return {
      ...commit,
      parents: commit.parents.filter((parent) => present.has(parent)),
    }
  })
}

function compactLanes(lanes: (string | null)[], floor: number): void {
  let end = lanes.length
  while (end > floor && lanes[end - 1] === null) end -= 1
  lanes.length = end
}

// ── The ordering controls ────────────────────────────────────────────────────

/** Every sort key the history view offers, in the order the control lists them. */
export const GIT_LOG_SORTS: readonly GitLogSort[] = ['date', 'author', 'message', 'topological']

/** The direction the view opens in: newest first, which is what a log means. */
export const GIT_LOG_DEFAULT_DIRECTION: GitSortDirection = 'desc'

/**
 * Whether an ordering can carry a commit graph.
 *
 * `date` and `topological` both place a commit before its children, which is the
 * one property the lane layout needs. `author` and `message` order by an
 * unrelated field and interleave parents with children, so the view draws the
 * rows without edges in those orders rather than drawing a wrong graph.
 * @param sort - the active sort key.
 * @param direction - the active direction.
 * @returns whether edges should be drawn.
 */
export function isGraphOrder(sort: GitLogSort, direction: GitSortDirection): boolean {
  if (sort === 'topological') return true
  return sort === 'date' && direction === 'desc'
}

/** Dictionary key naming one sort option. */
const SORT_LABEL_KEY: Readonly<Record<GitLogSort, GitScmLocaleKey>> = {
  date: 'history.sort.date',
  author: 'history.sort.author',
  message: 'history.sort.message',
  topological: 'history.sort.topological',
}

/**
 * The dictionary key naming a sort option.
 * @param sort - the sort key.
 * @returns the key to translate.
 */
export function sortLabelKey(sort: GitLogSort): GitScmLocaleKey {
  return SORT_LABEL_KEY[sort]
}

/**
 * Normalize a value the sort control handed back to a sort key.
 *
 * A `<select>` hands back a string, and a wrong one must not reach the wire: an
 * unrecognized value falls back to the default rather than being sent.
 * @param value - the raw value.
 * @returns a key from {@link GIT_LOG_SORTS}.
 */
export function normalizeSort(value: string): GitLogSort {
  for (const sort of GIT_LOG_SORTS) {
    if (sort === value) return sort
  }
  return 'date'
}

/**
 * Normalize a value the direction control handed back.
 * @param value - the raw value.
 * @returns `'asc'` or `'desc'`.
 */
export function normalizeDirection(value: string): GitSortDirection {
  return value === 'asc' ? 'asc' : 'desc'
}

/** The page size one history read asks for unless the user asks for more. */
export const HISTORY_PAGE_SIZE = 100

/** What one history read is issued with. */
export interface GitHistoryQuery {
  readonly sort: GitLogSort
  readonly direction: GitSortDirection
  /** Committed search text. Never the raw in-flight input. */
  readonly search: string
  /** Committed author filter. */
  readonly author: string
  /** Committed branch filter; empty means every branch. */
  readonly branch: string
  /** How many commits the read may return. */
  readonly limit: number
  /** How many to skip, for a "load more". */
  readonly skip: number
}

/** The filters and ordering the history view is currently showing. */
export interface GitHistoryFilters {
  readonly sort: GitLogSort
  readonly direction: GitSortDirection
  readonly search: string
  readonly author: string
  readonly branch: string
}

/** The filters a freshly opened history view starts from. */
export const GIT_HISTORY_DEFAULT_FILTERS: GitHistoryFilters = {
  sort: 'date',
  direction: GIT_LOG_DEFAULT_DIRECTION,
  search: '',
  author: '',
  branch: '',
}

/**
 * Whether two filter sets describe the same read.
 *
 * Whitespace around a filter is not a difference: the query trims first, so a
 * keystroke that adds a trailing space must not invalidate an in-flight read and
 * re-issue an identical one.
 * @param left - one set.
 * @param right - another.
 * @returns whether they would produce the same request.
 */
export function sameFilters(left: GitHistoryFilters, right: GitHistoryFilters): boolean {
  return (
    left.sort === right.sort &&
    left.direction === right.direction &&
    left.search.trim() === right.search.trim() &&
    left.author.trim() === right.author.trim() &&
    left.branch === right.branch
  )
}

/**
 * Build the query for the first page of a filter set.
 *
 * Every field is always present, including the empty ones: the contract marks
 * them optional, and sending an explicit empty string says "no filter" without
 * relying on the Host's treatment of an absent key.
 * @param filters - the active filters.
 * @param skip - how many commits to skip; `0` for the first page.
 * @returns the query to send.
 */
export function buildHistoryQuery(filters: GitHistoryFilters, skip = 0): GitHistoryQuery {
  return {
    sort: filters.sort,
    direction: filters.direction,
    search: filters.search.trim(),
    author: filters.author.trim(),
    branch: filters.branch,
    limit: HISTORY_PAGE_SIZE,
    skip: Math.max(0, Math.trunc(skip)),
  }
}

/**
 * The largest skip value that can still return something.
 *
 * The contract caps one read at `GIT_SCM_LOG_LIMITS.maxCount` commits. A page
 * that starts at or beyond that ceiling can never return a row, so the "load
 * more" control is not offered there.
 * @param loaded - how many commits the view already holds.
 * @param maxCount - the contract's ceiling on one read.
 * @returns whether a further page can exist.
 */
export function canLoadMore(truncated: boolean, loaded: number, maxCount: number): boolean {
  return truncated && loaded < maxCount
}

/**
 * Append a page to the rows already held, dropping any commit already present.
 *
 * The Host's skip is a position, not a cursor, so a commit created between two
 * reads shifts the page boundary and the next page can repeat a row. A repeated
 * hash would produce two React children with the same key, so the duplicate is
 * dropped here rather than at the render.
 * @param current - the rows already held.
 * @param next - the rows that just arrived.
 * @returns the merged list.
 */
export function appendPage(
  current: readonly GitLogCommit[],
  next: GitLogValue,
): readonly GitLogCommit[] {
  const seen = new Set(current.map((commit) => commit.hash))
  const merged = [...current]
  for (const commit of next.commits) {
    if (seen.has(commit.hash)) continue
    seen.add(commit.hash)
    merged.push(commit)
  }
  return merged
}

// ── Filtering, applied locally to the page on screen ─────────────────────────

/**
 * Whether one commit matches a case-insensitive substring search.
 *
 * Applied to the author, the author's e-mail, and the subject — the three fields
 * the contract names. The Host applies the same rule in its bounded search
 * window; this exists so the rows already held keep matching while a new read is
 * in flight, instead of the list flickering back to unfiltered.
 * @param commit - the commit.
 * @param search - the substring; empty matches everything.
 * @returns whether the commit is a match.
 */
export function commitMatches(commit: GitLogCommit, search: string): boolean {
  const needle = search.trim().toLowerCase()
  if (needle === '') return true
  return (
    commit.subject.toLowerCase().includes(needle) ||
    commit.author.toLowerCase().includes(needle) ||
    commit.authorEmail.toLowerCase().includes(needle)
  )
}

/**
 * Whether one commit's author matches an author filter.
 * @param commit - the commit.
 * @param author - the substring; empty matches every author.
 * @returns whether the commit is a match.
 */
export function authorMatches(commit: GitLogCommit, author: string): boolean {
  const needle = author.trim().toLowerCase()
  if (needle === '') return true
  return (
    commit.author.toLowerCase().includes(needle) || commit.authorEmail.toLowerCase().includes(needle)
  )
}

/**
 * Narrow the rows on screen to the active filters.
 * @param commits - the rows currently held.
 * @param filters - the active filters.
 * @returns the rows that match.
 */
export function filterCommits(
  commits: readonly GitLogCommit[],
  filters: Pick<GitHistoryFilters, 'search' | 'author'>,
): readonly GitLogCommit[] {
  if (filters.search.trim() === '' && filters.author.trim() === '') return commits
  return commits.filter(
    (commit) => commitMatches(commit, filters.search) && authorMatches(commit, filters.author),
  )
}

// ── Refs ─────────────────────────────────────────────────────────────────────

/** The three collapsible ref groups. */
export type GitRefGroupId = 'branches' | 'remotes' | 'tags'

/** Display order of the ref groups: local, then remote, then tags. */
export const GIT_REF_GROUP_ORDER: readonly GitRefGroupId[] = ['branches', 'remotes', 'tags']

/** Dictionary key naming each ref group. */
const REF_GROUP_LABEL_KEY: Readonly<Record<GitRefGroupId, GitScmLocaleKey>> = {
  branches: 'refs.group.branches',
  remotes: 'refs.group.remotes',
  tags: 'refs.group.tags',
}

/**
 * The dictionary key naming a ref group.
 * @param group - the group.
 * @returns the key to translate.
 */
export function refGroupLabelKey(group: GitRefGroupId): GitScmLocaleKey {
  return REF_GROUP_LABEL_KEY[group]
}

/** One ref group, ready to render. */
export interface GitRefGroup {
  readonly id: GitRefGroupId
  /** The local branches, the remote-tracking branches, or the tags. */
  readonly refs: readonly GitRef[]
  /** Configured remotes; non-empty only for the `remotes` group. */
  readonly remotes: readonly GitRemoteInfo[]
}

/**
 * Split a refs read into the three display groups, dropping empty ones.
 *
 * The groups are taken from the value's own three lists rather than by filtering
 * on `kind`: that is the grouping the Host already committed to, and re-deriving
 * it here would let the two disagree.
 * @param value - the refs read, or `null` before one has landed.
 * @returns the non-empty groups, in {@link GIT_REF_GROUP_ORDER}.
 */
export function groupRefs(value: GitRefsValue | null): readonly GitRefGroup[] {
  if (value === null) return []
  const candidates: readonly { id: GitRefGroupId; refs: readonly GitRef[]; remotes: readonly GitRemoteInfo[] }[] = [
    { id: 'branches', refs: value.branches, remotes: [] },
    { id: 'remotes', refs: value.remoteBranches, remotes: value.remotes },
    { id: 'tags', refs: value.tags, remotes: [] },
  ]
  const groups: GitRefGroup[] = []
  for (const id of GIT_REF_GROUP_ORDER) {
    const group = candidates.find((candidate) => candidate.id === id)
    if (group === undefined) continue
    if (group.refs.length === 0 && group.remotes.length === 0) continue
    groups.push(group)
  }
  return groups
}

/**
 * Every ref name the branch filter may offer.
 *
 * Local branches first — they are the ones a user browses — then remote-tracking
 * branches, then tags. De-duplicated, because the same name can be reachable
 * more than once and a duplicated `<option>` is a wrong control.
 * @param value - the refs read.
 * @returns the names, in display order.
 */
export function branchFilterNames(value: GitRefsValue | null): readonly string[] {
  if (value === null) return []
  const seen = new Set<string>()
  const names: string[] = []
  for (const ref of [...value.branches, ...value.remoteBranches, ...value.tags]) {
    if (ref.name === '' || seen.has(ref.name)) continue
    seen.add(ref.name)
    names.push(ref.name)
  }
  return names
}

/**
 * The refs pointing at one commit, in display order.
 *
 * The current branch is placed first so the one badge a user looks for is never
 * the one that got scrolled out of the row.
 * @param commit - the commit.
 * @returns its refs; empty when none point at it.
 */
export function refsOf(commit: GitLogCommit): readonly GitRef[] {
  return [...commit.refs].sort((left, right) => {
    if ((left.isHead === true) !== (right.isHead === true)) return left.isHead === true ? -1 : 1
    return refOrder(left) - refOrder(right) || compareNames(left.name, right.name)
  })
}

/**
 * Rank a ref by kind, so a badge list reads branch, remote, tag.
 * @param ref - the ref.
 * @returns its rank.
 */
function refOrder(ref: GitRef): number {
  if (ref.kind === 'branch') return 0
  if (ref.kind === 'remote-branch') return 1
  return 2
}

/**
 * Compare two names in a stable, locale-independent order.
 * @param left - one name.
 * @param right - another.
 * @returns the comparison.
 */
export function compareNames(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/**
 * A ref's short display form: a remote-tracking branch drops its remote prefix,
 * because the badge for `origin/main` sits next to a branch badge that may also
 * be called `main`.
 * @param ref - the ref.
 * @returns the text to draw.
 */
export function refShortName(ref: GitRef): string {
  if (ref.kind !== 'remote-branch') return ref.name
  const remote = ref.remote ?? ref.name.split('/')[0] ?? ''
  if (remote !== '' && ref.name.startsWith(`${remote}/`)) return ref.name.slice(remote.length + 1)
  return ref.name
}

/** The dictionary key naming a ref's kind, used as a badge's accessible label. */
const REF_KIND_LABEL_KEY: Readonly<Record<GitRef['kind'], GitScmLocaleKey>> = {
  'branch': 'refs.kind.branch',
  'remote-branch': 'refs.kind.remote',
  'tag': 'refs.kind.tag',
}

/**
 * The dictionary key naming a ref's kind.
 * @param kind - the ref's kind.
 * @returns the key to translate.
 */
export function refKindLabelKey(kind: GitRef['kind']): GitScmLocaleKey {
  return REF_KIND_LABEL_KEY[kind]
}

/** The single-letter badge drawn for a ref, following git's own vocabulary. */
const REF_LETTER: Readonly<Record<GitRef['kind'], string>> = {
  'branch': 'B',
  'remote-branch': 'R',
  'tag': 'T',
}

/**
 * The one-letter badge for a ref's kind.
 * @param kind - the ref's kind.
 * @returns the letter.
 */
export function refLetter(kind: GitRef['kind']): string {
  return REF_LETTER[kind]
}

// ── Time ─────────────────────────────────────────────────────────────────────

/** The unit a relative time is expressed in. */
export type GitRelativeTimeUnit = 'now' | 'minute' | 'hour' | 'day' | 'month' | 'year'

/** A relative time, as a unit, a count, and the dictionary key naming them. */
export interface GitRelativeTime {
  /** The dictionary key; its `{count}` parameter is {@link count}. */
  readonly key: GitScmLocaleKey
  readonly unit: GitRelativeTimeUnit
  /** How many units ago; `0` for {@link unit} `now`. */
  readonly count: number
}

/**
 * Express a commit's age in whole units.
 *
 * Computed here rather than through `Intl.RelativeTimeFormat` for one reason: the
 * panel must render the same numbers in both shipped languages, and an
 * `Intl`-produced string would leave the copy outside the `gitScm` namespace —
 * the one place the tab's locale is registered. The thresholds are fixed and
 * simple: under 45 seconds is "now", and each unit switches to the next at the
 * conventional fraction of it.
 * @param date - the timestamp to describe, in epoch milliseconds.
 * @param now - the current time, in epoch milliseconds.
 * @returns the unit, the count, and the key to translate.
 */
export function relativeTime(date: number, now: number): GitRelativeTime {
  if (!Number.isFinite(date)) return { key: 'history.time.unknown', unit: 'now', count: 0 }
  const delta = now - date
  // A clock skew between the Host and the browser can put a commit slightly in
  // the future; that is "just now", not a negative age.
  if (delta < 45_000) return { key: 'history.time.now', unit: 'now', count: 0 }
  const units: readonly { unit: GitRelativeTimeUnit; key: GitScmLocaleKey; seconds: number }[] = [
    { unit: 'year', key: 'history.time.year', seconds: 365 * 24 * 3600 },
    { unit: 'month', key: 'history.time.month', seconds: 30 * 24 * 3600 },
    { unit: 'day', key: 'history.time.day', seconds: 24 * 3600 },
    { unit: 'hour', key: 'history.time.hour', seconds: 3600 },
    { unit: 'minute', key: 'history.time.minute', seconds: 60 },
  ]
  for (const candidate of units) {
    if (delta >= candidate.seconds * 1000) {
      return { key: candidate.key, unit: candidate.unit, count: Math.floor(delta / (candidate.seconds * 1000)) }
    }
  }
  return { key: 'history.time.now', unit: 'now', count: 0 }
}

/**
 * Format a commit's author date in full, for the detail disclosure.
 *
 * ISO-8601 in local time with an explicit offset: unambiguous, sortable by eye,
 * and independent of the browser's locale, which is what a diagnostic needs.
 * @param date - the timestamp, in epoch milliseconds.
 * @returns the formatted date, or an em dash when it is not a number.
 */
export function formatCommitDate(date: number): string {
  if (!Number.isFinite(date)) return '—'
  const at = new Date(date)
  if (Number.isNaN(at.getTime())) return '—'
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  // `getTimezoneOffset` is minutes *behind* UTC, so its sign is inverted.
  const offset = -at.getTimezoneOffset()
  const sign = offset < 0 ? '-' : '+'
  const abs = Math.abs(offset)
  return (
    `${String(at.getFullYear())}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())} ` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

/**
 * The abbreviated form of a commit hash, for a row.
 *
 * Taken from the contract when the Host supplied it and derived otherwise, so a
 * value the Host abbreviated differently is still shown as the Host chose.
 * @param commit - the commit.
 * @returns the short hash.
 */
export function shortHash(commit: Pick<GitLogCommit, 'hash' | 'abbreviatedHash'>): string {
  if (commit.abbreviatedHash !== '') return commit.abbreviatedHash
  return commit.hash.slice(0, 8)
}
