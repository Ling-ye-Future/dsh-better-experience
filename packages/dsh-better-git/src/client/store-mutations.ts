import { GIT_SCM_ROUTES, type GitBranchValue, type GitChangeEntry, type GitCheckoutValue, type GitCloneValue, type GitMutationValue, type GitResetValue, type GitRevertValue } from '../shared/index.js'
import { canStage } from './changes.js'
import { GitScmClientError } from './errors.js'
import { callGitScm, requestBody } from './http.js'
import { type GitScmDiffState, type GitBrowseState, type GitScmStoreState, type GitScmStore } from './store-types.js'
import { withKey, identityScopeKey, identityChoiceIsCurrent } from './store-state.js'
import { identityConflictError } from './store-requests.js'
import type { GitScmFetch } from './http.js'

interface ChangeActionsContext {
  readonly state: GitScmStoreState
  readonly fetcher: GitScmFetch
  readonly sessionId: string
  mutate(repoId: string, send: (signal: AbortSignal) => Promise<GitMutationValue>, onSuccess?: (value: GitMutationValue) => void, onFailure?: (error: GitScmClientError) => void, remote?: boolean): void
  set(patch: Partial<GitScmStoreState>): void
  setError(repoId: string, error: unknown): void
  loadIdentities(repoId?: string, replace?: boolean): void
  advanceDiffIfAffected(repoId: string, paths: readonly string[], previousChanges: readonly GitChangeEntry[], activeDiff: GitScmDiffState | null): void
}

export function createChangeActions(context: ChangeActionsContext): Pick<GitScmStore, 'stage' | 'unstage' | 'discard' | 'commit' | 'stageAllAndCommit'> {
  const { fetcher, sessionId, mutate, set, setError, loadIdentities, advanceDiffIfAffected } = context
  return {
    stage(repoId, paths) {
      if (paths.length === 0) return
      const previous = context.state.repositories.find((row) => row.repoId === repoId)?.changes ?? []
      const activeDiff = context.state.diff
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.stage,
            requestBody(sessionId, { repoId, paths }),
            signal,
          ),
        () => {
          advanceDiffIfAffected(repoId, paths, previous, activeDiff)
        },
      )
    },
    unstage(repoId, paths) {
      if (paths.length === 0) return
      const previous = context.state.repositories.find((row) => row.repoId === repoId)?.changes ?? []
      const activeDiff = context.state.diff
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.unstage,
            requestBody(sessionId, { repoId, paths }),
            signal,
          ),
        () => {
          advanceDiffIfAffected(repoId, paths, previous, activeDiff)
        },
      )
    },
    discard(repoId, paths) {
      if (paths.length === 0) return
      const previous = context.state.repositories.find((row) => row.repoId === repoId)?.changes ?? []
      const activeDiff = context.state.diff
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.discard,
            requestBody(sessionId, { repoId, paths }),
            signal,
          ),
        () => {
          advanceDiffIfAffected(repoId, paths, previous, activeDiff)
        },
      )
    },
    commit(repoId, options) {
      const title = (context.state.drafts[repoId] ?? '').trim()
      const body = (context.state.draftBodies[repoId] ?? '').trim()
      const message = body ? title + '\n\n' + body : (context.state.drafts[repoId] ?? '')
      if (title === '' || /[\r\n\u2028\u2029]/.test(title)) {
        // Refused locally with the code the Host would answer, so the panel shows
        // the identical localized copy either way.
        setError(repoId, new GitScmClientError({ kind: 'failure', code: 'git-scm/empty-message', message: '' }))
        return
      }
      const choice = context.state.identityChoices[identityScopeKey(repoId)]
      if (choice !== undefined && !identityChoiceIsCurrent(context.state, repoId)) {
        setError(repoId, identityConflictError())
        return
      }
      const allowPrivacyBypass = options?.allowPrivacyBypass === true
      mutate(
        repoId,
        (signal) => choice === undefined
          ? callGitScm<GitMutationValue>(
              fetcher,
              GIT_SCM_ROUTES.commit,
              requestBody(sessionId, allowPrivacyBypass ? { repoId, message, allowPrivacyBypass: true } : { repoId, message }),
              signal,
            )
          : callGitScm<GitMutationValue>(
              fetcher,
              GIT_SCM_ROUTES.commitWithIdentity,
              allowPrivacyBypass
                ? { sessionId, repoId, message, allowPrivacyBypass: true, identityId: choice.identityId, libraryRevision: choice.libraryRevision }
                : { sessionId, repoId, message, identityId: choice.identityId, libraryRevision: choice.libraryRevision },
              signal,
            ),
        // Preserve message and identity choice on any failure. Never retry with default identity.
        (value) => {
          if (!value.applied) return
          set({ drafts: withKey(context.state.drafts, repoId, undefined), draftBodies: withKey(context.state.draftBodies, repoId, undefined),
            identityChoices: withKey(context.state.identityChoices, identityScopeKey(repoId), undefined) })
        },
        (error) => {
          if (error.code !== 'git-scm/identity-conflict') return
          loadIdentities(repoId, true)
        },
      )
    },
    stageAllAndCommit(repoId) {
      const title = (context.state.drafts[repoId] ?? '').trim()
      const body = (context.state.draftBodies[repoId] ?? '').trim()
      const message = body ? title + '\n\n' + body : (context.state.drafts[repoId] ?? '')
      if (title === '' || /[\r\n\u2028\u2029]/.test(title)) {
        setError(repoId, new GitScmClientError({ kind: 'failure', code: 'git-scm/empty-message', message: '' }))
        return
      }
      const choice = context.state.identityChoices[identityScopeKey(repoId)]
      if (choice !== undefined && !identityChoiceIsCurrent(context.state, repoId)) {
        setError(repoId, identityConflictError())
        return
      }
      const snapshot = context.state.repositories.find((row) => row.repoId === repoId)
      const paths = snapshot === undefined
        ? []
        : Array.from(
            new Set(
              snapshot.changes
                .filter((entry) => entry.status !== 'conflicted' && canStage(entry))
                .map((entry) => entry.path),
            ),
          )
      if (paths.length === 0) return
      mutate(
        repoId,
        async (signal) => {
          await callGitScm<GitMutationValue>(
            fetcher,
            GIT_SCM_ROUTES.stage,
            requestBody(sessionId, { repoId, paths }),
            signal,
          )
          return choice === undefined
            ? callGitScm<GitMutationValue>(
                fetcher,
                GIT_SCM_ROUTES.commit,
                requestBody(sessionId, { repoId, message }),
                signal,
              )
            : callGitScm<GitMutationValue>(
                fetcher,
                GIT_SCM_ROUTES.commitWithIdentity,
                {
                  sessionId,
                  repoId,
                  message,
                  identityId: choice.identityId,
                  libraryRevision: choice.libraryRevision,
                },
                signal,
              )
        },
        (value) => {
          if (!value.applied) return
          set({
            drafts: withKey(context.state.drafts, repoId, undefined),
            draftBodies: withKey(context.state.draftBodies, repoId, undefined),
            identityChoices: withKey(context.state.identityChoices, identityScopeKey(repoId), undefined),
          })
        },
        (error) => {
          if (error.code !== 'git-scm/identity-conflict') return
          loadIdentities(repoId, true)
        },
      )
    },
  }
}

interface RepositoryActionsContext {
  readonly state: GitScmStoreState
  readonly fetcher: GitScmFetch
  readonly sessionId: string
  mutate(repoId: string, send: (signal: AbortSignal) => Promise<GitMutationValue>, onSuccess?: (value: GitMutationValue) => void, onFailure?: (error: GitScmClientError) => void, remote?: boolean): void
  mutateRemote(repoId: string, send: (signal: AbortSignal) => Promise<GitMutationValue>): void
  loadRefs(repoId: string): void
  discover(): void
  loadStash(repoId: string): void
  setBrowse(patch: Partial<GitBrowseState>): void
}

export function createRepositoryActions(context: RepositoryActionsContext): Pick<GitScmStore, 'fetch' | 'pull' | 'push' | 'sync' | 'remoteConfig' | 'checkout' | 'branchCreate' | 'branchRename' | 'branchDelete' | 'stash' | 'stashPop' | 'clone' | 'refreshStash' | 'revert' | 'reset'> {
  const { fetcher, sessionId, mutate, mutateRemote, loadRefs, discover, loadStash, setBrowse } = context
  return {
    // ── Stage 3: network sync, branch tree, stash, and clone ────────────────
    fetch(repoId, remote, prune) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.fetch,
          requestBody(sessionId, {
            repoId,
            ...(remote === undefined ? {} : { remote }),
            ...(prune === undefined ? {} : { prune }),
          }),
          signal,
        ),
      )
    },
    pull(repoId, options) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.pull,
          requestBody(sessionId, {
            repoId,
            ...(options?.remote === undefined ? {} : { remote: options.remote }),
            ...(options?.branch === undefined ? {} : { branch: options.branch }),
            ...(options?.setUpstream === undefined ? {} : { setUpstream: options.setUpstream }),
          }),
          signal,
        ),
      )
    },
    push(repoId, options) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.push,
          requestBody(sessionId, {
            repoId,
            ...(options?.remote === undefined ? {} : { remote: options.remote }),
            ...(options?.branch === undefined ? {} : { branch: options.branch }),
            ...(options?.setUpstream === undefined ? {} : { setUpstream: options.setUpstream }),
          }),
          signal,
        ),
      )
    },
    sync(repoId) {
      mutateRemote(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.sync,
          requestBody(sessionId, { repoId }),
          signal,
        ),
      )
    },
    remoteConfig(repoId, name, change, onSaved, onFailed) {
      if (context.state.browse.repoId !== repoId) return
      mutate(
        repoId,
        (signal) => callGitScm<GitMutationValue>(
          fetcher, GIT_SCM_ROUTES.remoteConfig, requestBody(sessionId, { repoId, name, ...change }), signal,
        ),
        () => {
          if (context.state.browse.repoId === repoId) loadRefs(repoId)
          onSaved()
        },
        onFailed,
      )
    },
    checkout(repoId, branch, create) {
      mutate(repoId, (signal) =>
        callGitScm<GitCheckoutValue>(
          fetcher,
          GIT_SCM_ROUTES.checkout,
          requestBody(sessionId, { repoId, branch, ...(create === undefined ? {} : { create }) }),
          signal,
        ),
      )
    },
    branchCreate(repoId, name, options) {
      mutate(repoId, (signal) =>
        callGitScm<GitBranchValue>(
          fetcher,
          GIT_SCM_ROUTES.branchCreate,
          requestBody(sessionId, {
            repoId,
            name,
            ...(options?.start === undefined ? {} : { start: options.start }),
            ...(options?.checkout === undefined ? {} : { checkout: options.checkout }),
          }),
          signal,
        ),
      )
    },
    branchRename(repoId, from, to) {
      mutate(repoId, (signal) =>
        callGitScm<GitBranchValue>(
          fetcher,
          GIT_SCM_ROUTES.branchRename,
          requestBody(sessionId, { repoId, from, to }),
          signal,
        ),
      )
    },
    branchDelete(repoId, name, force) {
      mutate(repoId, (signal) =>
        callGitScm<GitBranchValue>(
          fetcher,
          GIT_SCM_ROUTES.branchDelete,
          requestBody(sessionId, { repoId, name, ...(force === undefined ? {} : { force }) }),
          signal,
        ),
      )
    },
    stash(repoId, options) {
      mutate(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.stash,
          requestBody(sessionId, {
            repoId,
            ...(options?.message === undefined ? {} : { message: options.message }),
            ...(options?.includeUntracked === undefined ? {} : { includeUntracked: options.includeUntracked }),
          }),
          signal,
        ),
      )
    },
    stashPop(repoId, index) {
      mutate(repoId, (signal) =>
        callGitScm<GitMutationValue>(
          fetcher,
          GIT_SCM_ROUTES.stashPop,
          requestBody(sessionId, { repoId, ...(index === undefined ? {} : { index }) }),
          signal,
        ),
      )
    },
    clone(folder, url) {
      const repoId = context.state.browse.repoId
      // The clone route returns the whole post-clone repository list and no
      // single `repository`, so the `GitMutationValue` path would see no snapshot,
      // fall back to re-reading the repository that was selected *before* the
      // clone, and leave the new repository invisible until a manual refresh. A
      // discovery pass is what makes the new one appear.
      //
      // `repoId` is present because the route's request names one: it is the
      // identity the Host resolves the Session workspace from, and the clone is
      // only ever offered from a repository's own menu, so there is always one
      // selected by the time this runs. With none selected there is no
      // well-formed body to send, so nothing is issued.
      if (repoId === null) return
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitCloneValue>(
            fetcher,
            GIT_SCM_ROUTES.clone,
            requestBody(sessionId, { repoId, folder, url }),
            signal,
          ),
        () => {
          discover()
        },
      )
    },
    refreshStash() {
      const repoId = context.state.browse.repoId
      if (repoId === null) return
      loadStash(repoId)
    },
    // ── Stage 5: rollback ────────────────────────────────────────────────────
    revert(repoId, hash) {
      // A stale flag from a previous revert must not sit on screen while this one
      // is in flight: it describes a working tree this request is about to change.
      setBrowse({ revertConflict: false })
      mutate(
        repoId,
        (signal) =>
          callGitScm<GitRevertValue>(
            fetcher,
            GIT_SCM_ROUTES.revert,
            requestBody(sessionId, { repoId, hash }),
            signal,
          ),
        // A conflicting revert is a *success* on the wire — git applied the
        // inverse and left the repository for a human — so `applyMutation` treats
        // it like any other mutation and says nothing. The flag is what the
        // history view reads to say so, and it is cleared in the clean case too
        // because only one of the two can be true per revert.
        //
        // The parameter takes `mutate`'s own generic type rather than the
        // route's: `strictFunctionTypes` checks callback parameters
        // contravariantly, so a `(value: GitRevertValue) => void` here would
        // require every `GitMutationValue` to be a `GitRevertValue`, which it
        // is not — `conflicted` is this route's alone. The read is a cast at
        // the one place that knows which route ran.
        (value: GitMutationValue) => {
          setBrowse({ revertConflict: (value as GitRevertValue).conflicted === true })
        },
      )
    },
    reset(repoId, hash, mode) {
      mutate(repoId, (signal) =>
        callGitScm<GitResetValue>(
          fetcher,
          GIT_SCM_ROUTES.reset,
          requestBody(sessionId, { repoId, hash, mode }),
          signal,
        ),
      )
    },
  }
}
