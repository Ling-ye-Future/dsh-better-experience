import { join } from 'node:path'
import { GIT_SCM_NETWORK_LIMITS, type GitCloneRequest, type GitCloneValue, type GitCommitIdentity, type GitInitRequest, type GitInitValue, type GitInitWithIdentityRequest, type GitInitWithIdentityValue, type GitResetRequest, type GitResetValue, type GitRevertRequest, type GitRevertValue, type GitStashListRequest, type GitStashListValue } from '../shared/index.js'
import { assertCloneFolder, assertCloneUrl } from './branch-names.js'
import { GitScmError } from './errors.js'
import { cancelledError, runGit } from './git.js'
import { assertCommitIdentity } from './identity.js'
import { assertRepoId, isWithinRoot } from './paths.js'
import { readRepositorySnapshot } from './status.js'
import { mapLimit } from './service-diff-helpers.js'
import { readResetMode, firstLine } from './service-history-helpers.js'
import { requireString } from './service-request.js'
import type { GitScmOperationContext } from './service-context.js'

type OperationContext = Pick<GitScmOperationContext, 'chains' | 'deadlineMs' | 'executable' | 'initialize' | 'invalidateDiscovery' | 'mutate' | 'repository' | 'resolveCommitHash' | 'runDiscovery' | 'services' | 'stashEntries' | 'workspace' | 'writeDefaultIdentity' | 'writeWorktree'>

export async function runClone(this: OperationContext, request: GitCloneRequest, signal?: AbortSignal): Promise<GitCloneValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  // `repoId` is optional here and is only validated, never resolved: a clone
  // creates its target rather than acting on a repository the Session already
  // discovered, so a request from a workspace with no repository — or one
  // carrying an identity discovery has since retired — is legitimate, and the
  // value is not used. An empty string means "no identity given".
  if (typeof body['repoId'] === 'string' && body['repoId'] !== '') assertRepoId(body['repoId'])
  const folder = assertCloneFolder(typeof body['folder'] === 'string' ? body['folder'] : '')
  const url = assertCloneUrl(typeof body['url'] === 'string' ? body['url'] : '')

  const workspaceRoot = await this.workspace(sessionId, signal)
  const target = join(workspaceRoot, folder)
  if (!isWithinRoot(workspaceRoot, target) || target === workspaceRoot) {
    throw new GitScmError('git-scm/clone-refused', `the target folder ${JSON.stringify(folder)} does not resolve inside the Session workspace`)
  }

  const exists = await runGit(this.executable, this.services, {
    cwd: workspaceRoot,
    args: ['rev-parse', '--resolve-git-dir', folder],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  if (exists.exitCode === 0) {
    throw new GitScmError('git-scm/clone-refused', `the folder ${JSON.stringify(folder)} already contains a git repository`)
  }

  await this.chains.run(`clone\u0000${sessionId}`, async () => {
    // The clone runs from the *workspace*, not from a repository: the target
    // is a sibling of the repositories the Session already has, and `folder`
    // is relative to the workspace root. The network bounds are spelled out
    // because `networkOptions` takes a repository this request may not have.
    await runGit(this.executable, this.services, {
      cwd: workspaceRoot,
      args: ['clone', url, folder],
      stdoutBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
      stderrBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
      deadlineMs: GIT_SCM_NETWORK_LIMITS.deadlineMs,
      ...(signal === undefined ? {} : { signal }),
    })
    return undefined
  })

  this.invalidateDiscovery()
  const discovery = await this.runDiscovery(workspaceRoot, signal, true)
  const repositories = await mapLimit(discovery.repositories, 4, (candidate) =>
    readRepositorySnapshot(this.executable, this.services, candidate, signal),
  )
  return {
    applied: true,
    path: target,
    repositories,
    scanTruncated: discovery.scanTruncated,
    workspaceRoot,
  }
}

export async function runInit(this: OperationContext, request: GitInitRequest, signal?: AbortSignal): Promise<GitInitValue> {
  const { identitySaved: _identitySaved, ...initialized } = await this.initialize(request, signal)
  return initialized
}

export async function runInitWithIdentity(this: OperationContext, request: GitInitWithIdentityRequest, signal?: AbortSignal): Promise<GitInitWithIdentityValue> {
  return this.initialize(request, signal, assertCommitIdentity(request.identity))
}

export async function runInitialize(this: OperationContext, request: GitInitRequest,
  signal: AbortSignal | undefined,
  identity?: GitCommitIdentity,
): Promise<GitInitWithIdentityValue> {
  const sessionId = requireString(request as unknown as Record<string, unknown>, 'sessionId')
  const initialized = await this.writeWorktree(
    async () => ({ root: await this.workspace(sessionId, signal) }),
    signal,
    async ({ root }) => {
      // Check *inside* the write queue, including for two Sessions in the same directory.
      const inside = await runGit(this.executable, this.services, {
        cwd: root, args: ['rev-parse', '--show-toplevel'], readOnly: true, tolerateNonZero: true,
        signal, deadlineMs: this.deadlineMs,
      })
      if (inside.exitCode === 0) {
        throw new GitScmError('git-scm/init-refused', 'the workspace already belongs to a git repository at ' + (inside.stdout.trim() || root))
      }
      if (signal?.aborted === true) throw cancelledError()
      // No branch choice or first commit. After dispatch, finish the init and requested
      // config attempt even if the sidebar is closed (each git call has a deadline).
      await runGit(this.executable, this.services, { cwd: root, args: ['init'], deadlineMs: this.deadlineMs })
      return { workspaceRoot: root, identitySaved: identity !== undefined && await this.writeDefaultIdentity(root, identity) }
    },
  )
  const { workspaceRoot } = initialized
  this.invalidateDiscovery()
  const discovery = await this.runDiscovery(workspaceRoot, signal, true)
  const repositories = await mapLimit(discovery.repositories, 4, (candidate) =>
    readRepositorySnapshot(this.executable, this.services, candidate, signal),
  )
  return {
    ...initialized,
    applied: true,
    path: workspaceRoot,
    repositories,
    scanTruncated: discovery.scanTruncated,
  }
}

export async function runStashList(this: OperationContext, request: GitStashListRequest, signal?: AbortSignal): Promise<GitStashListValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const { repository } = await this.repository(sessionId, repoId, signal)
  return { entries: await this.stashEntries(repository, signal) }
}

export async function runRevert(this: OperationContext, request: GitRevertRequest, signal?: AbortSignal): Promise<GitRevertValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])

  return this.mutate<GitRevertValue>(sessionId, repoId, signal, async (repository) => {
    const hash = await this.resolveCommitHash(repository, body['hash'], signal)

    // A merge commit has two or more parents, and `git revert` refuses one
    // without a mainline. `cat-file -p` prints the commit object itself, so
    // one `parent ` header per parent is the whole answer — there is no walk
    // to bound and no paging flag that could change it. A failure here is
    // impossible in practice: `resolveCommitHash` just proved the object
    // exists, and it is only unreachable if another process pruned it in
    // between, in which case read-only `git-failed` is the honest answer.
    const commit = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['cat-file', '-p', hash],
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const parentCount = commit.stdout
      .split('\n')
      .filter((line) => line.startsWith('parent ')).length

    // `--no-edit` is mandatory rather than tidy: the plugin must never open
    // an editor, and the base environment's `GIT_EDITOR=true` is a second
    // fence behind this flag, not a substitute for it.
    const args = parentCount > 1
      ? ['revert', '--no-edit', '-m', '1', hash]
      : ['revert', '--no-edit', hash]

    // Snapshot the tree before the revert: the failure path below needs this
    // to tell a conflict this revert caused from one that predates it, and
    // the read must happen before the revert runs — a snapshot taken after
    // would already include this revert's own changes.
    const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)

    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)

    if (result.exitCode === 0) {
      return {
        applied: true,
        detail: firstLine(result.stdout) ?? firstLine(result.stderr),
        repository: after,
        conflicted: false,
      }
    }
    // A non-zero exit alone cannot tell "conflicted" from "refused", and the
    // post-revert snapshot alone cannot tell a conflict this revert caused
    // from one that predates it (git refuses up front when the index already
    // has unmerged entries, applying nothing). The count must *grow* to be
    // attributable to this revert; a refusal on top of pre-existing conflicts
    // falls through to the `git-failed` throw below.
    if (after.counts.conflicted > before.counts.conflicted) {
      return {
        applied: true,
        detail: firstLine(result.stderr) ?? 'the revert left conflicts to resolve; nothing was rolled back',
        repository: after,
        conflicted: true,
      }
    }
    throw new GitScmError(
      'git-scm/git-failed',
      `revert of ${JSON.stringify(hash)} failed`,
      result.stderr,
    )
  })
}

export async function runReset(this: OperationContext, request: GitResetRequest, signal?: AbortSignal): Promise<GitResetValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const mode = readResetMode(body['mode'])

  return this.mutate<GitResetValue>(sessionId, repoId, signal, async (repository) => {
    const hash = await this.resolveCommitHash(repository, body['hash'], signal)

    // `merge-base --is-ancestor` answers through its exit code alone: 0 when
    // the commit is an ancestor of HEAD, 1 when it is not. On an unborn
    // branch HEAD does not exist, so this fails too — and refusing there is
    // correct, because a repository with no commits has no history to reset.
    const ancestor = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['merge-base', '--is-ancestor', hash, 'HEAD'],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    if (ancestor.exitCode !== 0) {
      // Read only to refine the message: the refusal itself is the same
      // either way, and an unborn branch deserves to hear which case it is
      // rather than a claim about a branch that has no commits at all.
      const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      throw new GitScmError(
        'git-scm/commit-unreachable',
        before.unborn === true
          ? `the current branch has no commits yet, so there is no history to reset to ${JSON.stringify(hash)}`
          : 'the commit is not reachable from the current branch, so reset was refused',
        ancestor.stderr,
      )
    }

    // No `tolerateNonZero`: a refusal here is a genuine failure and the
    // command layer's own `git-failed` is the right classification for it.
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['reset', `--${mode}`, hash],
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stdout) ?? firstLine(result.stderr),
      repository: after,
    }
  })
}
