import { join } from 'node:path'
import { type GitCommitIdentity, type GitCommitRequest, type GitCommitWithIdentityRequest, type GitIdentityDefaultValue, type GitIdentityEdit, type GitIdentityLibrary, type GitIdentityRequest, type GitIdentitySelection, type GitIdentityValue, type GitMutationValue, type GitPathsRequest, type GitSavedIdentity } from '../shared/index.js'
import { GitScmError } from './errors.js'
import { cancelledError, pathspecArgs, runGit } from './git.js'
import { assertCommitIdentity, assertIdentityId, assertIdentityRevision, editIdentityList, gitCommitIdentityEnvironment, identityConflict, identityRevision, parseGitAuthorIdentity, readSavedIdentities } from './identity.js'
import { assertRepoId } from './paths.js'
import { formatPrivacyFindings, scanStagedDiffForPrivacy } from './privacy.js'
import { readRepositorySnapshot } from './status.js'
import { sameChanges } from './service-diff-helpers.js'
import { firstLine } from './service-history-helpers.js'
import { requireString } from './service-request.js'
import type { GitScmOperationContext } from './service-context.js'

type OperationContext = Pick<GitScmOperationContext, 'commitIndex' | 'config' | 'deadlineMs' | 'defaultIdentity' | 'executable' | 'identityEditor' | 'identityLibrary' | 'mutate' | 'readPathsRequest' | 'repository' | 'services' | 'workspace' | 'writeDefaultIdentity' | 'writeWorktree'>

export async function runStage(this: OperationContext, request: GitPathsRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const { sessionId, repoId, paths } = this.readPathsRequest(request)
  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['add', ...pathspecArgs(paths)],
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: !sameChanges(before.changes, after.changes),
      detail: firstLine(result.stderr) || firstLine(result.stdout),
      repository: after,
    }
  })
}

export async function runUnstage(this: OperationContext, request: GitPathsRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const { sessionId, repoId, paths } = this.readPathsRequest(request)
  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    const args = before.unborn === true
      ? ['update-index', '--force-remove', ...pathspecArgs(paths)]
      : ['restore', '--staged', ...pathspecArgs(paths)]

    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: !sameChanges(before.changes, after.changes),
      detail: firstLine(result.stderr) || firstLine(result.stdout),
      repository: after,
    }
  })
}

export async function runDiscard(this: OperationContext, request: GitPathsRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const { sessionId, repoId, paths } = this.readPathsRequest(request)
  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)

    const discardable = new Set(
      before.changes
        .filter((entry) => entry.area === 'worktree' && entry.status !== 'untracked' && entry.status !== 'conflicted')
        .map((entry) => entry.path),
    )
    const untracked = paths.filter((path) => {
      if (discardable.has(path)) return false
      return before.changes.some((entry) => entry.path === path && entry.status === 'untracked')
    })
    if (untracked.length > 0) {
      throw new GitScmError(
        'git-scm/invalid-request',
        `discard is refused for untracked paths, whose contents git cannot restore: ${untracked.join(', ')}`,
      )
    }

    const notDiscardable = paths.filter((path) => !discardable.has(path))
    if (notDiscardable.length > 0) {
      throw new GitScmError(
        'git-scm/invalid-request',
        `discard is refused for paths that are not tracked working-tree modifications: ${notDiscardable.join(', ')}`,
      )
    }
    // The authoritative gate: whatever the snapshot said, git itself decides
    // whether each path is in the index.
    const tracked = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['ls-files', '--error-unmatch', ...pathspecArgs(paths)],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    if (tracked.exitCode !== 0) {
      throw new GitScmError(
        'git-scm/invalid-request',
        'discard is refused: at least one path is not tracked by this repository',
        tracked.stderr,
      )
    }

    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['restore', '--worktree', ...pathspecArgs(paths)],
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: !sameChanges(before.changes, after.changes),
      detail: firstLine(result.stderr) || firstLine(result.stdout),
      repository: after,
    }
  })
}

export async function runCommit(this: OperationContext, request: GitCommitRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  return this.commitIndex(request, signal)
}

export async function runCommitWithIdentity(this: OperationContext, request: GitCommitWithIdentityRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  return this.commitIndex(request, signal, {
    identityId: assertIdentityId(request.identityId),
    libraryRevision: assertIdentityRevision(request.libraryRevision),
  })
}

function isPrivacyCheckEnabled(config: OperationContext['config']): boolean {
  const raw = config.privacyCheckBeforeCommit
  if (raw === undefined) return true
  if (typeof raw === 'boolean') return raw
  return raw.get() !== false
}

export async function runCommitIndex(this: OperationContext, request: GitCommitRequest,
  signal: AbortSignal | undefined,
  selection?: GitIdentitySelection,
): Promise<GitMutationValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const message = typeof body['message'] === 'string' ? body['message'].trim() : ''
  const allowPrivacyBypass = body['allowPrivacyBypass'] === true
  if (message === '') {
    throw new GitScmError('git-scm/empty-message', 'the commit message must not be empty')
  }

  return this.mutate(sessionId, repoId, signal, async (repository) => {
    // The snapshot already read for the mutation answers "is anything
    // staged?" without a second git process, and porcelain v2 answers it
    // correctly on an unborn branch — where a `diff --cached` against a
    // missing HEAD is version-dependent.
    const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    if (!before.hasStagedChanges && before.counts.conflicted === 0) {
      throw new GitScmError('git-scm/nothing-staged', 'the index has nothing staged to commit')
    }

    if (isPrivacyCheckEnabled(this.config) && !allowPrivacyBypass) {
      const stagedDiff = await runGit(this.executable, this.services, {
        cwd: repository.root,
        args: ['diff', '--cached', '--unified=0', '--no-color'],
        readOnly: true,
        tolerateNonZero: true,
        sensitive: true,
        stdoutBytes: 512_000,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      })
      if (stagedDiff.exitCode === 0 && stagedDiff.stdout !== '') {
        const findings = scanStagedDiffForPrivacy(stagedDiff.stdout)
        if (findings.length > 0) {
          throw new GitScmError(
            'git-scm/privacy-findings',
            'staged changes contain possible credentials or local machine paths',
            formatPrivacyFindings(findings),
          )
        }
      }
    }

    let identity: GitSavedIdentity | undefined
    if (selection !== undefined) {
      const library = this.identityLibrary()
      identity = library.profiles.find((profile) => profile.id === selection.identityId)
      if (library.revision !== selection.libraryRevision || identity === undefined) throw identityConflict()
    }
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['commit', '-m', message],
      ...(identity === undefined ? {} : { env: gitCommitIdentityEnvironment(identity), sensitive: true }),
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: true,
      detail: identity === undefined ? firstLine(result.stdout) || firstLine(result.stderr) : undefined,
      repository: after,
    }
  })
}

export async function runIdentity(this: OperationContext, request: GitIdentityRequest, signal?: AbortSignal): Promise<GitIdentityValue | GitIdentityLibrary | GitIdentityDefaultValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  if (request.action === 'read') {
    const cwd = request.repoId === undefined
      ? await this.workspace(sessionId, signal)
      : (await this.repository(sessionId, assertRepoId(request.repoId), signal)).repository.root
    return { ...this.identityLibrary(), defaultIdentity: await this.defaultIdentity(cwd, signal) }
  }
  if (request.action === 'set-default') {
    const repoId = assertRepoId(request.repoId)
    const identity = assertCommitIdentity(request.identity)
    return this.writeWorktree(
      async () => (await this.repository(sessionId, repoId, signal)).repository,
      signal,
      async ({ root }) => ({
        identitySaved: await this.writeDefaultIdentity(root, identity),
        defaultIdentity: await this.defaultIdentity(root),
      }),
    )
  }
  let edit: GitIdentityEdit
  switch (request.action) {
    case 'add': edit = { action: 'add', identity: assertCommitIdentity(request.identity) }; break
    case 'update': edit = { action: 'update', id: assertIdentityId(request.id), identity: assertCommitIdentity(request.identity) }; break
    case 'delete': edit = { action: 'delete', id: assertIdentityId(request.id) }; break
    default: throw new GitScmError('git-scm/invalid-request', 'unknown identity action')
  }
  const revision = assertIdentityRevision(request.revision)
  await this.workspace(sessionId, signal)
  const writeConfig = this.identityEditor()
  if (writeConfig === undefined) {
    throw new GitScmError('git-scm/identity-unavailable', 'this DSH profile cannot save identities')
  }
  try {
    await writeConfig((current) => {
      if (signal?.aborted === true) throw cancelledError()
      const profiles = readSavedIdentities(current['commitIdentities'])
      if (revision !== identityRevision(profiles)) throw identityConflict()
      return { ...current, commitIdentities: editIdentityList(profiles, edit) }
    })
  } catch (error) {
    if (error instanceof GitScmError) throw error
    throw new GitScmError('git-scm/identity-save-failed', 'DSH could not save the identity library')
  }
  return this.identityLibrary()
}

export function runIdentityLibrary(this: OperationContext): GitIdentityLibrary {
  const configured = this.config.commitIdentities
  const value = configured !== undefined && 'get' in configured ? configured.get() : configured
  const profiles = readSavedIdentities(value)
  return { profiles, revision: identityRevision(profiles), canManage: this.identityEditor() !== undefined }
}

export function runIdentityEditor(this: OperationContext) {
  const configured = this.config.commitIdentities
  // Only advertise writes when this Host will see the editor's volatile updates.
  return configured !== undefined && 'get' in configured ? this.services.editOwnConfig?.() : undefined
}

export async function runDefaultIdentity(this: OperationContext, cwd: string, signal?: AbortSignal): Promise<GitCommitIdentity | null> {
  try {
    const result = await runGit(this.executable, this.services, {
      cwd, args: ['var', 'GIT_AUTHOR_IDENT'], readOnly: true, tolerateNonZero: true,
      sensitive: true, stdoutBytes: 4096, signal, deadlineMs: this.deadlineMs,
    })
    return result.exitCode === 0 && !result.stdoutTruncated ? parseGitAuthorIdentity(result.stdout) : null
  } catch (error) {
    if (signal?.aborted === true) throw error
    return null
  }
}

export async function runWriteDefaultIdentity(this: OperationContext, cwd: string, identity: GitCommitIdentity): Promise<boolean> {
  try {
    // Each Git rewrite is atomic, not the pair. Report a partial result and permit retry.
    // Once started, finish the attempt even when the browser leaves the page.
    for (const [key, value] of [['user.name', identity.name], ['user.email', identity.email]] as const) {
      await runGit(this.executable, this.services, {
        cwd, args: ['config', '--local', '--no-includes', '--replace-all', '--', key, value],
        sensitive: true, deadlineMs: this.deadlineMs,
      })
    }
    return true
  } catch {
    return false
  }
}
