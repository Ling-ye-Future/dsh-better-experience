import { resolve } from 'node:path'
import { type GitDiscoverValue, type GitRepositorySnapshot, type GitSessionRequest } from '../shared/index.js'
import { type DiscoveredRepository } from './discover.js'
import { GitScmError, errorMessage } from './errors.js'
import { readRepositorySnapshot } from './status.js'
import { mapLimit } from './service-diff-helpers.js'
import { requireString } from './service-request.js'
import type { GitScmOperationContext } from './service-context.js'

type OperationContext = Pick<GitScmOperationContext, 'executable' | 'repository' | 'runDiscovery' | 'services' | 'workspace'>

export async function runWorkspace(this: OperationContext, sessionId: string, signal?: AbortSignal): Promise<string> {
  const sessions = this.services.sessions()
  const persistence = this.services.sessionPersistence()
  // A Host that exposes neither store cannot resolve any Session at all, and
  // that is a different fact from "this Session has no cwd" — so it is
  // reported before any resolving work, not after it comes up empty.
  if (sessions === undefined && persistence === undefined) {
    throw new GitScmError(
      'git-scm/session-unavailable',
      'this Host exposes neither the live Session store nor Session persistence, so no workspace can be resolved',
    )
  }

  const live = sessions?.get(sessionId)?.header
  let stored: { readonly cwd?: string | undefined } | undefined
  if (live?.cwd === undefined && persistence !== undefined) {
    try {
      stored = (await persistence.stat(sessionId, { signal }))?.header
    } catch (error) {
      throw new GitScmError(
        'git-scm/session-unavailable',
        `no Session ${JSON.stringify(sessionId)} is available in this Host`,
        errorMessage(error),
      )
    }
  }
  const header = live?.cwd !== undefined ? live : stored

  const cwd = header?.cwd
  if (typeof cwd !== 'string' || cwd === '') {
    throw new GitScmError(
      'git-scm/session-unavailable',
      `Session ${JSON.stringify(sessionId)} has no working directory to scan`,
    )
  }
  return resolve(cwd)
}

export async function runRepository(this: OperationContext, sessionId: string,
  repoId: string,
  signal?: AbortSignal,
): Promise<{ workspaceRoot: string; repository: DiscoveredRepository }> {
  const workspaceRoot = await this.workspace(sessionId, signal)
  let discovery = await this.runDiscovery(workspaceRoot, signal, false)
  let repository = discovery.repositories.find((candidate) => candidate.repoId === repoId)
  if (repository !== undefined) return { workspaceRoot, repository }

  // Re-check without cache on a miss in case a repository was just created externally.
  discovery = await this.runDiscovery(workspaceRoot, signal, true)
  repository = discovery.repositories.find((candidate) => candidate.repoId === repoId)
  if (repository !== undefined) return { workspaceRoot, repository }

  if (discovery.repositories.length === 0) {
    throw new GitScmError(
      'git-scm/no-repository',
      'no git repository was found in the Session workspace',
    )
  }
  throw new GitScmError(
    'git-scm/repository-unavailable',
    `the Session does not currently own a repository with id ${JSON.stringify(repoId)}`,
  )
}

export async function runRefresh(this: OperationContext, sessionId: string, repoId: string, signal?: AbortSignal): Promise<GitRepositorySnapshot> {
  const { repository } = await this.repository(sessionId, repoId, signal)
  return readRepositorySnapshot(this.executable, this.services, repository, signal)
}

export async function runDiscover(this: OperationContext, request: GitSessionRequest, signal?: AbortSignal): Promise<GitDiscoverValue> {
  const sessionId = requireString(request as unknown as Record<string, unknown>, 'sessionId')
  const workspaceRoot = await this.workspace(sessionId, signal)
  const discovery = await this.runDiscovery(workspaceRoot, signal, false)

  // Snapshots are read concurrently but with a small ceiling: each one is a
  // `git status`, and 32 simultaneous git processes is not a kindness to a
  // laptop.
  const repositories = await mapLimit(discovery.repositories, 4, (repository) =>
    readRepositorySnapshot(this.executable, this.services, repository, signal),
  )

  return {
    repositories,
    scanTruncated: discovery.scanTruncated,
    workspaceRoot,
  }
}
