import { type GitMutationValue, type GitRefsValue, type GitRepositorySnapshot } from '../shared/index.js'

/**
 * A mutation result before absent fields are dropped.
 *
 * `exactOptionalPropertyTypes` makes `{ detail?: string }` refuse an explicit
 * `undefined`, so the operation builds this draft — where `detail` is honestly
 * `string | undefined` — and {@link cleanMutation} converts it to the wire
 * shape with the key absent rather than present-and-undefined.
 */
export interface DraftMutation {
  readonly applied: boolean
  readonly detail: string | undefined
  readonly repository: GitRepositorySnapshot | undefined
  /**
   * The repository's refs after the change, when the operation maintains the
   * branch tree (Stage-3 branch CRUD). Absent elsewhere, and dropped by
   * {@link cleanMutation} when absent.
   */
  readonly refs?: GitRefsValue | undefined
  /**
   * The branch HEAD names after a checkout. Absent elsewhere, and dropped by
   * {@link cleanMutation} when absent.
   */
  readonly branch?: string | undefined
  /**
   * Whether git stopped mid-operation with conflict markers in the working
   * tree, which only a revert can report. Absent for every other operation and
   * dropped by {@link cleanMutation} when absent, so the field reaches the wire
   * only when the operation actually had an answer to give.
   */
  readonly conflicted?: boolean | undefined
}

/**
 * Drop an absent `detail`, so the envelope carries no `undefined` field.
 *
 * `exactOptionalPropertyTypes` makes this a type requirement, but it is also a
 * wire requirement: `JSON.stringify` would drop the key anyway, and building
 * the object without it keeps the value JSON-round-trippable in memory too.
 * @param value - the draft mutation result.
 * @returns the same result with `detail` present only when it has a value.
 */
export function cleanMutation(value: DraftMutation): GitMutationValue {
  const applied = { applied: value.applied }
  const withRepository =
    value.repository === undefined ? applied : { ...applied, repository: value.repository }
  const withRefs = value.refs === undefined ? withRepository : { ...withRepository, refs: value.refs }
  const withBranch = value.branch === undefined ? withRefs : { ...withRefs, branch: value.branch }
  const withConflicted =
    value.conflicted === undefined ? withBranch : { ...withBranch, conflicted: value.conflicted }
  if (value.detail === undefined || value.detail === '') return withConflicted
  return { ...withConflicted, detail: value.detail }
}
