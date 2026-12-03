import { GIT_SCM_NETWORK_LIMITS, type GitBranchCreateRequest, type GitBranchDeleteRequest, type GitBranchRenameRequest, type GitBranchValue, type GitCheckoutRequest, type GitCheckoutValue, type GitFetchRequest, type GitMutationValue, type GitPullRequest, type GitPushRequest, type GitRemoteConfigRequest, type GitStashPopRequest, type GitStashRequest, type GitStashValue, type GitSyncRequest } from '../shared/index.js'
import { assertRemoteUrl, assertSafeName } from './branch-names.js'
import { type DiscoveredRepository } from './discover.js'
import { GitScmError } from './errors.js'
import { runGit } from './git.js'
import { assertRepoId } from './paths.js'
import { readRepositorySnapshot } from './status.js'
import { sameChanges } from './service-diff-helpers.js'
import { type DraftMutation } from './service-mutation-value.js'
import { firstLine, listRefs } from './service-history-helpers.js'
import { requireString, requireString2 } from './service-request.js'
import type { GitScmOperationContext } from './service-context.js'

type OperationContext = Pick<GitScmOperationContext, 'assertRemoteExists' | 'assertUpstream' | 'deadlineMs' | 'executable' | 'mutate' | 'networkOptions' | 'refsValue' | 'services' | 'stashEntries' | 'sync' | 'upstreamTarget'>

export function runSync(this: OperationContext, sessionId: string,
  repoId: string,
  signal: AbortSignal | undefined,
  operation: (repository: DiscoveredRepository) => Promise<DraftMutation>,
): Promise<GitMutationValue> {
  return this.mutate(sessionId, repoId, signal, operation)
}

export function runNetworkOptions(this: OperationContext, repository: DiscoveredRepository, signal?: AbortSignal) {
  return {
    cwd: repository.root,
    stdoutBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
    stderrBytes: GIT_SCM_NETWORK_LIMITS.outputBytes,
    ...(signal === undefined ? {} : { signal }),
    deadlineMs: GIT_SCM_NETWORK_LIMITS.deadlineMs,
  }
}

export async function runFetch(this: OperationContext, request: GitFetchRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const prune = body['prune'] === true
  const remote = typeof body['remote'] === 'string' && body['remote'] !== '' ? assertSafeName(body['remote'], 'remote') : undefined

  return this.sync(sessionId, repoId, signal, async (repository) => {
    if (remote !== undefined) await this.assertRemoteExists(repository, remote, signal)
    const args = remote === undefined ? ['fetch', '--all'] : ['fetch', remote]
    if (prune) args.push('--prune')
    const result = await runGit(this.executable, this.services, {
      ...this.networkOptions(repository, signal),
      args,
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
    }
  })
}

export async function runPull(this: OperationContext, request: GitPullRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const remote = typeof body['remote'] === 'string' && body['remote'] !== '' ? assertSafeName(body['remote'], 'remote') : undefined
  const branch = typeof body['branch'] === 'string' && body['branch'] !== '' ? assertSafeName(body['branch'], 'branch') : undefined
  const setUpstream = body['setUpstream'] === true
  if ((remote === undefined) !== (branch === undefined)) {
    throw new GitScmError('git-scm/invalid-request', 'a pull names either both remote and branch, or neither')
  }
  return this.sync(sessionId, repoId, signal, async (repository) => {
    const target: string[] = []
    if (remote === undefined || branch === undefined) {
      await this.assertUpstream(repository, signal)
    } else {
      // The explicit path exists for a repository whose branch tracks
      // nothing: an unborn one, or a branch created locally. It merges the
      // named remote branch with the same --ff-only rule and never guesses
      // a destination.
      await this.assertRemoteExists(repository, remote, signal)
      // Options come before the positional arguments: git would otherwise
      // read a trailing --set-upstream as a ref name.
      if (setUpstream) target.push('--set-upstream')
      target.push(remote, branch)
    }
    const result = await runGit(this.executable, this.services, {
      ...this.networkOptions(repository, signal),
      args: ['pull', '--ff-only', ...target],
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
    }
  })
}

export async function runPush(this: OperationContext, request: GitPushRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const remote = typeof body['remote'] === 'string' && body['remote'] !== '' ? assertSafeName(body['remote'], 'remote') : undefined
  const branch = typeof body['branch'] === 'string' && body['branch'] !== '' ? assertSafeName(body['branch'], 'branch') : undefined
  const setUpstream = body['setUpstream'] === true

  return this.sync(sessionId, repoId, signal, async (repository) => {
    const known = await listRefs(this.executable, this.services, repository, signal)
    if (branch !== undefined && !known.names.has(branch)) {
      throw new GitScmError('git-scm/branch-not-found', `branch ${JSON.stringify(branch)} is not a ref of this repository`)
    }
    if (remote !== undefined) await this.assertRemoteExists(repository, remote, signal)

    // `git push -u` with no destination is not the same request as
    // `git push -u origin main`: git refuses the bare form on a branch that
    // tracks nothing, which is exactly the branch this flag exists for. So a
    // `setUpstream` push fills in the two names git needs, from facts the Host
    // reads itself — the current branch, and the remote this repository has —
    // rather than leaving the caller to repeat what the repository already
    // knows.
    const args = ['push']
    if (setUpstream) args.push('-u')
    if (remote !== undefined && branch !== undefined) args.push(remote, branch)
    else if (setUpstream) {
      const target = await this.upstreamTarget(repository, branch, remote, known, signal)
      args.push(target.remote, target.branch)
    } else {
      await this.assertUpstream(repository, signal, 'push')
    }
    const result = await runGit(this.executable, this.services, {
      ...this.networkOptions(repository, signal),
      args,
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
    }
  })
}

export async function runSync_(this: OperationContext, request: GitSyncRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  return this.sync(sessionId, repoId, signal, async (repository) => {
    await this.assertUpstream(repository, signal)
    const pulled = await runGit(this.executable, this.services, {
      ...this.networkOptions(repository, signal),
      args: ['pull', '--ff-only'],
    })
    const pushed = await runGit(this.executable, this.services, {
      ...this.networkOptions(repository, signal),
      args: ['push'],
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    const detail = firstLine(pushed.stderr) ?? firstLine(pulled.stderr) ?? firstLine(pulled.stdout)
    return { applied: true, detail, repository: after }
  })
}

export async function runRemoteConfig(this: OperationContext, request: GitRemoteConfigRequest, signal?: AbortSignal): Promise<GitMutationValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const name = assertSafeName(requireString2(body, 'name'), 'remote name')
  const action = body['action']
  if (action !== 'add' && action !== 'set-fetch-url' && action !== 'set-push-url') {
    throw new GitScmError('git-scm/invalid-request', 'unknown remote configuration action')
  }
  const change = action === 'set-push-url'
    ? { action, url: body['url'] === null ? null : assertRemoteUrl(body['url']) } as const
    : { action, url: assertRemoteUrl(body['url']) } as const

  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const result = (applied: boolean): DraftMutation => ({ applied, detail: undefined, repository: undefined })
    const configFailure = () => new GitScmError('git-scm/remote-config-failed', 'Git could not read or write the repository configuration; check its permissions and config lock')
    const run = async (args: readonly string[], readOnly = false, tolerateNonZero = false) => {
      try {
        return await runGit(this.executable, this.services, {
          cwd: repository.root,
          args,
          readOnly,
          tolerateNonZero,
          sensitive: true,
          signal,
          deadlineMs: this.deadlineMs,
        })
      } catch (error) {
        if (error instanceof GitScmError && error.code === 'git-scm/git-failed') throw configFailure()
        throw error
      }
    }
    const names = await run(['remote'], true)
    if (names.stdoutTruncated) throw configFailure()
    const exists = names.stdout.split(/\r?\n/).includes(name)
    if (change.action === 'add') {
      if (exists) throw new GitScmError('git-scm/remote-already-exists', 'that remote name is already in use')
      const valid = await run(['check-ref-format', `refs/remotes/${name}/HEAD`], true, true)
      if (valid.exitCode !== 0) throw new GitScmError('git-scm/invalid-request', 'that name cannot be used for a Git remote')
      // No -f: this only writes the URL and the standard fetch refspec.
      await run(['remote', 'add', '--', name, change.url])
      return result(true)
    }
    if (!exists) throw new GitScmError('git-scm/remote-not-found', 'that remote is no longer configured')

    const { action, url } = change
    const key = `remote.${name}.${action === 'set-fetch-url' ? 'url' : 'pushurl'}`
    const localFlags = ['--local', '--no-includes']
    const read = async (flags: readonly string[]): Promise<string> => {
      const result = await run(['config', ...flags, '--null', '--show-origin', '--show-scope', '--get-all', '--', key], true, true)
      if (result.exitCode === 1 && result.stdout === '') return '' // no such key
      if (result.exitCode !== 0 || result.stdoutTruncated) throw configFailure()
      return result.stdout
    }
    const [effective, local] = await Promise.all([read(['--includes']), read(localFlags)])
    // One entry is scope NUL, path NUL, value NUL. Comparing provenance as
    // well as values catches included or wider settings even when they agree.
    const fields = local.split('\u0000')
    if (effective !== local || (local !== '' && (fields.length !== 4 || fields[0] !== 'local'))) {
      throw new GitScmError('git-scm/remote-config-conflict', 'this address has multiple values or comes from another Git configuration file; use Git to edit it')
    }
    if (url === null ? local === '' : fields[2] === url) return result(false)
    // Do not use --replace-all or --unset-all: don't overwrite multiple
    // addresses if another Git command changed the configuration meanwhile.
    await run(url === null
      ? ['config', ...localFlags, '--unset', '--', key]
      : ['config', ...localFlags, '--', key, url])
    return result(true)
  })
}

export async function runCheckout(this: OperationContext, request: GitCheckoutRequest, signal?: AbortSignal): Promise<GitCheckoutValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const branch = assertSafeName(requireString2(body, 'branch'), 'branch')
  const create = body['create'] === true

  const value = await this.mutate<GitCheckoutValue>(sessionId, repoId, signal, async (repository) => {
    const known = await listRefs(this.executable, this.services, repository, signal)
    if (!create && !known.names.has(branch)) {
      throw new GitScmError(
        'git-scm/branch-not-found',
        `branch ${JSON.stringify(branch)} is not a ref of this repository`,
      )
    }

    const args = create ? ['checkout', '-b', branch] : ['checkout', branch]
    // A checkout that would clobber local edits is refused by git; the panel
    // shows the specific conflict code rather than a generic git failure.
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      args,
    })
    if (result.exitCode !== 0) {
      throw new GitScmError(
        'git-scm/checkout-conflict',
        `checkout of ${JSON.stringify(branch)} was refused; local changes would be overwritten`,
        result.stderr,
      )
    }
    const head = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['symbolic-ref', '--short', 'HEAD'],
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
      branch: head.exitCode === 0 ? head.stdout.trim() : branch,
    }
  })

  const extra = value as GitMutationValue & { branch?: string }
  return {
    applied: value.applied,
    ...(value.detail === undefined ? {} : { detail: value.detail }),
    ...(value.repository === undefined ? {} : { repository: value.repository }),
    branch: extra.branch ?? branch,
  }
}

export async function runBranchCreate(this: OperationContext, request: GitBranchCreateRequest, signal?: AbortSignal): Promise<GitBranchValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const name = assertSafeName(requireString2(body, 'name'), 'name')
  const start = typeof body['start'] === 'string' && body['start'] !== '' ? assertSafeName(body['start'], 'start') : undefined
  const checkout = body['checkout'] === true

  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const knownBefore = await listRefs(this.executable, this.services, repository, signal)
    if (knownBefore.names.has(name)) {
      throw new GitScmError('git-scm/invalid-request', `branch ${JSON.stringify(name)} already exists`)
    }
    if (start !== undefined && !knownBefore.names.has(start)) {
      throw new GitScmError('git-scm/branch-not-found', `start point ${JSON.stringify(start)} is not a ref of this repository`)
    }

    const args = start === undefined ? ['branch', name] : ['branch', name, start]
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      args,
    })
    if (checkout) {
      await runGit(this.executable, this.services, {
        cwd: repository.root,
        ...(signal === undefined ? {} : { signal }),
        ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
        args: ['checkout', name],
      })
    }
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    const refs = await this.refsValue(repository, signal)
    const head = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['symbolic-ref', '--short', 'HEAD'],
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
      refs,
      // When the caller asked to switch, the dialog re-labels itself with the
      // branch HEAD actually names; absent otherwise.
      ...(checkout && head.exitCode === 0 ? { branch: head.stdout.trim() } : {}),
    }
  })
}

export async function runBranchRename(this: OperationContext, request: GitBranchRenameRequest, signal?: AbortSignal): Promise<GitBranchValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const from = assertSafeName(requireString2(body, 'from'), 'from')
  const to = assertSafeName(requireString2(body, 'to'), 'to')

  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const known = await listRefs(this.executable, this.services, repository, signal)
    if (!known.names.has(from)) {
      throw new GitScmError('git-scm/branch-not-found', `branch ${JSON.stringify(from)} is not a ref of this repository`)
    }
    if (known.names.has(to)) {
      throw new GitScmError('git-scm/invalid-request', `branch ${JSON.stringify(to)} already exists`)
    }

    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      args: ['branch', '-m', from, to],
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    const refs = await this.refsValue(repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
      refs,
    }
  })
}

export async function runBranchDelete(this: OperationContext, request: GitBranchDeleteRequest, signal?: AbortSignal): Promise<GitBranchValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const name = assertSafeName(requireString2(body, 'name'), 'name')
  const force = body['force'] === true

  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const head = await runGit(this.executable, this.services, {
      cwd: repository.root,
      args: ['symbolic-ref', '--short', 'HEAD'],
      readOnly: true,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    if (head.exitCode === 0 && head.stdout.trim() === name) {
      throw new GitScmError('git-scm/invalid-request', `branch ${JSON.stringify(name)} is checked out and cannot be deleted`)
    }
    const known = await listRefs(this.executable, this.services, repository, signal)
    if (!known.names.has(name)) {
      throw new GitScmError('git-scm/branch-not-found', `branch ${JSON.stringify(name)} is not a ref of this repository`)
    }

    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      tolerateNonZero: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      args: force ? ['branch', '-D', name] : ['branch', '-d', name],
    })
    if (result.exitCode !== 0) {
      throw new GitScmError(
        'git-scm/git-failed',
        `branch ${JSON.stringify(name)} was not deleted; its commits may not be merged`,
        result.stderr,
      )
    }
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    const refs = await this.refsValue(repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
      refs,
    }
  })
}

export async function runStash(this: OperationContext, request: GitStashRequest, signal?: AbortSignal): Promise<GitStashValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const message = typeof body['message'] === 'string' && body['message'].trim() !== '' ? body['message'].trim() : undefined
  const includeUntracked = body['includeUntracked'] === true

  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const before = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    if (!before.hasStagedChanges && before.counts.worktree === 0 && before.counts.untracked === 0) {
      throw new GitScmError('git-scm/nothing-staged', 'there is no local change to stash')
    }
    const args = ['stash', 'push']
    if (includeUntracked) args.push('-u')
    if (message !== undefined) args.push('-m', message)
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      args,
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: !sameChanges(before.changes, after.changes),
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
    }
  })
}

export async function runStashPop(this: OperationContext, request: GitStashPopRequest, signal?: AbortSignal): Promise<GitStashValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const requested = typeof body['index'] === 'number' && Number.isFinite(body['index']) ? Math.floor(body['index']) : 0

  return this.mutate(sessionId, repoId, signal, async (repository) => {
    const entries = await this.stashEntries(repository, signal)
    if (entries.length === 0) {
      throw new GitScmError('git-scm/invalid-request', 'the repository has no stash entries')
    }
    // Only the Host's own list indexes git: the client's number selects
    // *which* entry, and the value git sees is this list's, never a string.
    if (requested < 0 || requested >= entries.length) {
      throw new GitScmError('git-scm/invalid-request', `stash entry ${requested} does not exist`)
    }
    const entry = entries[requested]
    if (entry === undefined) {
      throw new GitScmError('git-scm/invalid-request', `stash entry ${requested} does not exist`)
    }
    const result = await runGit(this.executable, this.services, {
      cwd: repository.root,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
      args: ['stash', 'pop', `stash@{${entry.index}}`],
    })
    const after = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    return {
      applied: true,
      detail: firstLine(result.stderr) ?? firstLine(result.stdout),
      repository: after,
    }
  })
}
