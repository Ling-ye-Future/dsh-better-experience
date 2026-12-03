import { type GitDiscoverValue, type GitOutputEntry, type GitRepositorySnapshot } from '../shared/index.js'
import { type GitChangeGroupId } from './changes.js'
import { GIT_HISTORY_DEFAULT_FILTERS } from './history.js'
import { type GitBrowseState, type GitScmStoreState } from './store-types.js'

/**
 * Identity of one recorded invocation.
 *
 * A command's start time plus its arguments: two invocations of the same command
 * can and do start in the same millisecond — `status` is run repeatedly per
 * request — so the timestamp alone would collide and make two rows share a React
 * key.
 * @param entry - the recorded invocation.
 * @returns a key unique within one repository's output list.
 */
export function outputEntryKey(entry: GitOutputEntry): string {
  // Length-prefixed: `['a','b']` and `['a\u0000b']` would otherwise join to the
  // same byte sequence, and two invocations of one argv in the same millisecond
  // would already collide on the timestamp alone.
  return `${String(entry.at)}\u0000${entry.args.map((arg) => `${arg.length}:${arg}`).join('\u0000')}`
}

/**
 * The key one group's collapse state is stored under.
 * @param repoId - the repository.
 * @param group - the group.
 * @returns the map key.
 */
export function groupKey(repoId: string, group: GitChangeGroupId): string {
  return `${repoId}\u0000${group}`
}

/**
 * The key one directory's collapse state inside a change group is stored under.
 * @param repoId - the repository.
 * @param group - the change group.
 * @param dirPath - repository-relative directory path without trailing slash.
 * @returns the map key.
 */
export function changeDirKey(repoId: string, group: GitChangeGroupId, dirPath: string): string {
  return `${repoId}\u0000${group}\u0000${dirPath}`
}

/**
 * Replace one repository in a list, keeping its position.
 *
 * A snapshot whose repository is not in the list is appended rather than dropped:
 * the Host cannot currently produce that, but silently losing a repository the
 * user can see would be worse than showing it at the end.
 * @param repositories - the current list.
 * @param snapshot - the replacement.
 * @returns the new list.
 */
export function replaceRepository(
  repositories: readonly GitRepositorySnapshot[],
  snapshot: GitRepositorySnapshot,
): readonly GitRepositorySnapshot[] {
  const index = repositories.findIndex((row) => row.repoId === snapshot.repoId)
  if (index < 0) return [...repositories, snapshot]
  const next = repositories.slice()
  next[index] = snapshot
  return next
}

/**
 * Merge a discovery result into the current list.
 *
 * Membership comes from the discovery result — it is authoritative about what
 * exists, so a repository absent from it is dropped. A snapshot the ordering guard
 * did not accept stays as the list already had it, and a repository the list has
 * never seen is taken from the result because there is nothing to protect.
 * @param current - the current list.
 * @param value - the discovery result.
 * @param accepted - the repoIds this discovery result may write.
 * @returns the merged list.
 */
export function mergeDiscovery(
  current: readonly GitRepositorySnapshot[],
  value: GitDiscoverValue,
  accepted: readonly string[],
): readonly GitRepositorySnapshot[] {
  const allowed = new Set(accepted)
  const byId = new Map<string, GitRepositorySnapshot>()
  for (const row of current) byId.set(row.repoId, row)
  const next: GitRepositorySnapshot[] = []
  for (const row of value.repositories) {
    const existing = byId.get(row.repoId)
    next.push(allowed.has(row.repoId) || existing === undefined ? row : existing)
  }
  return next
}

/** An empty browse state for one Session. */
function emptyBrowse(): GitBrowseState {
  return {
    view: 'changes',
    repoId: null,
    filters: GIT_HISTORY_DEFAULT_FILTERS,
    historyPhase: 'idle',
    commits: [],
    historyTruncated: false,
    historyNextSkip: null,
    historyError: null,
    selectedCommit: null,
    expandedCommits: {},
    commitFiles: {},
    fileListing: 'tree',
    filesCollapsed: false,
    collapsedCommitDirs: {},
    refsPhase: 'idle',
    refs: null,
    refsError: null,
    collapsedRefGroups: {},
    outputPhase: 'idle',
    output: [],
    outputError: null,
    openOutputEntry: null,
    stashes: [],
    stashPhase: 'idle',
    stashError: null,
    revertConflict: false,
  }
}

/**
 * An empty state for one Session.
 * @param sessionId - the Session every request names.
 * @param refreshIntervalMs - the interval restored from storage.
 * @returns the state.
 */
export function emptyState(sessionId: string, refreshIntervalMs: number): GitScmStoreState {
  return {
    sessionId,
    discovering: false,
    loaded: false,
    live: false,
    repositories: [],
    scanTruncated: false,
    workspaceRoot: '',
    error: null,
    collapsedRepositories: {},
    collapsedGroups: {},
    drafts: {},
    draftBodies: {},
    commitGenerations: {},
    identityLibrary: null,
    identityLookups: {},
    identityChoices: {},
    identityRecovery: null,
    savingIdentities: false,
    busy: {},
    remoteOperations: {},
    repositoryErrors: {},
    diff: null,
    showFiles: {},
    browse: emptyBrowse(),
    initializing: false,
    refreshIntervalMs,
    changeListing: 'list',
    collapsedChangeDirs: {},
    diffWordWrap: false,
  }
}

/**
 * Replace one key of a `Record` without mutating it.
 * @param record - the current record.
 * @param key - the key to write.
 * @param value - the value, or `undefined` to remove the key.
 * @returns the new record.
 */
export function withKey<Value>(
  record: Readonly<Record<string, Value>>,
  key: string,
  value: Value | undefined,
): Readonly<Record<string, Value>> {
  const next: Record<string, Value> = { ...record }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

/** Keep repository IDs (including names like "constructor") out of object prototypes. */
export const identityScopeKey = (repoId?: string): string => repoId === undefined ? '' : 'repo:' + repoId

/** An absent choice intentionally means Git's default; a stale one never does. */
export function identityChoiceIsCurrent(state: GitScmStoreState, repoId: string): boolean {
  const key = identityScopeKey(repoId)
  const choice = state.identityChoices[key]
  return choice === undefined || (state.identityLookups[key]?.phase === 'ready' &&
    state.identityLibrary?.revision === choice.libraryRevision && state.identityLibrary.profiles.some((profile) => profile.id === choice.identityId))
}
