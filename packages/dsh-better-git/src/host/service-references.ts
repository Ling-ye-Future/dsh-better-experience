import { join } from 'node:path'
import { type GitRefsValue, type GitStashEntry } from '../shared/index.js'
import { type DiscoveredRepository } from './discover.js'
import { GitScmError } from './errors.js'
import { runGit } from './git.js'
import { OBJECT_ID, CANONICAL_OBJECT_ID, listRefs, listRemotes } from './service-history-helpers.js'
import type { GitScmOperationContext } from './service-context.js'

type OperationContext = Pick<GitScmOperationContext, 'configuredRemote' | 'deadlineMs' | 'executable' | 'services'>

export async function runResolveCommitHash(this: OperationContext, repository: DiscoveredRepository,
  input: unknown,
  signal?: AbortSignal,
): Promise<string> {
  if (typeof input !== 'string' || input === '') {
    throw new GitScmError('git-scm/invalid-request', 'hash must be a non-empty string')
  }
  if (!OBJECT_ID.test(input)) {
    throw new GitScmError(
      'git-scm/commit-not-found',
      'hash must be a hexadecimal object id, not a revision expression',
    )
  }

  const result = await runGit(this.executable, this.services, {
    cwd: repository.root,
    // `^{commit}` peels a tag or other object to the commit it names, and
    // makes a non-commit (a blob, a tree) fail instead of resolving.
    args: ['rev-parse', '--verify', `${input}^{commit}`],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  const resolved = result.exitCode === 0 ? result.stdout.trim() : ''
  if (!CANONICAL_OBJECT_ID.test(resolved)) {
    throw new GitScmError(
      'git-scm/commit-not-found',
      `the repository has no commit ${JSON.stringify(input)}`,
      result.stderr,
    )
  }
  return resolved
}

export async function runStashEntries(this: OperationContext, repository: DiscoveredRepository, signal?: AbortSignal): Promise<readonly GitStashEntry[]> {
  const result = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args: ['stash', 'list', '--format=%gd%x1f%h%x1f%gs'],
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  const entries: GitStashEntry[] = []
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const fields = trimmed.split('\u001f')
    const ref = fields[0] ?? ''
    const hash = fields[1] ?? ''
    const message = fields.slice(2).join('\u001f')
    // The ref is git's own `stash@{N}`; N is the plain index the client
    // echoes back and the Host re-validates.
    const match = /^stash@\{(\d+)\}$/.exec(ref)
    if (match === null) continue
    entries.push({ index: Number.parseInt(match[1] ?? '0', 10), message, hash })
  }
  return entries
}

export async function runRefsValue(this: OperationContext, repository: DiscoveredRepository, signal?: AbortSignal): Promise<GitRefsValue> {
  const { refs } = await listRefs(this.executable, this.services, repository, signal)
  const remotes = await listRemotes(this.executable, this.services, repository, signal)
  const head = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args: ['symbolic-ref', '--short', 'HEAD'],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  const current = head.exitCode === 0 ? head.stdout.trim() : undefined
  const branches = refs
    .filter((ref) => ref.kind === 'branch')
    .sort((left, right) => (left.name === current ? -1 : right.name === current ? 1 : left.name < right.name ? -1 : 1))
  return {
    branches: current === undefined ? branches : branches.map((ref) => (ref.name === current ? { ...ref, isHead: true } : ref)),
    remoteBranches: refs.filter((ref) => ref.kind === 'remote-branch'),
    tags: refs.filter((ref) => ref.kind === 'tag'),
    remotes,
  }
}

export async function runAssertRemoteExists(this: OperationContext, repository: DiscoveredRepository,
  remote: string,
  signal?: AbortSignal,
): Promise<void> {
  const remotes = await listRemotes(this.executable, this.services, repository, signal)
  if (!remotes.some((entry) => entry.name === remote)) {
    throw new GitScmError('git-scm/branch-not-found', `remote ${JSON.stringify(remote)} is not configured on this repository`)
  }
}

export async function runUpstreamTarget(this: OperationContext, repository: DiscoveredRepository,
  branch: string | undefined,
  remote: string | undefined,
  known: { readonly names: ReadonlySet<string> },
  signal?: AbortSignal,
): Promise<{ readonly remote: string; readonly branch: string }> {
  const remotes = await listRemotes(this.executable, this.services, repository, signal)
  const tracked = remote === undefined ? await this.configuredRemote(repository, signal) : undefined
  const only = remotes.length === 1 ? remotes[0]?.name : undefined
  const chosen = remote ?? tracked ?? only
  if (chosen === undefined) {
    throw new GitScmError(
      'git-scm/sync-conflict',
      remotes.length === 0
        ? 'no remote is configured, so there is nothing to set as an upstream; add one first'
        : `this repository has ${remotes.length} remotes and nothing says which one to push to; name it`,
    )
  }
  if (!remotes.some((entry) => entry.name === chosen)) {
    throw new GitScmError('git-scm/branch-not-found', `remote ${JSON.stringify(chosen)} is not configured on this repository`)
  }
  if (branch !== undefined) return { remote: chosen, branch }

  const head = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args: ['symbolic-ref', '--short', 'HEAD'],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  const current = head.exitCode === 0 ? head.stdout.trim() : ''
  if (current === '' || !known.names.has(current)) {
    throw new GitScmError(
      'git-scm/no-upstream',
      'HEAD names no branch of this repository, so there is no branch to give an upstream',
      head.stderr,
    )
  }
  return { remote: chosen, branch: current }
}

export async function runConfiguredRemote(this: OperationContext, repository: DiscoveredRepository, signal?: AbortSignal): Promise<string | undefined> {
  const result = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args: ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  if (result.exitCode !== 0) return undefined
  const upstream = result.stdout.trim()
  const slash = upstream.indexOf('/')
  return slash <= 0 ? undefined : upstream.slice(0, slash)
}

export async function runAssertUpstream(this: OperationContext, repository: DiscoveredRepository,
  signal?: AbortSignal,
  action: 'pull' | 'push' = 'pull',
): Promise<void> {
  const result = await runGit(this.executable, this.services, {
    cwd: repository.root,
    // The long spelling: `@{u}` is ambiguous on some git versions, and
    // `@{upstream}` is the documented full form.
    args: ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  if (result.exitCode !== 0) {
    throw new GitScmError(
      'git-scm/no-upstream',
      action === 'push'
        ? 'the current branch has no upstream; use “push and set upstream” first'
        : 'the current branch has no upstream to pull from; pull an explicit remote branch, or push with “set upstream” first',
      result.stderr,
    )
  }
}
