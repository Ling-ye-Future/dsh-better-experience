import { GIT_SCM_ROUTES, gitScmSuccess, type GitBranchCreateRequest, type GitBranchDeleteRequest, type GitBranchRenameRequest, type GitCheckoutRequest, type GitCloneRequest, type GitCommitDiffRequest, type GitCommitFilesRequest, type GitCommitRequest, type GitCommitWithIdentityRequest, type GitDiffRequest, type GitFetchRequest, type GitIdentityRequest, type GitInitRequest, type GitInitWithIdentityRequest, type GitLogRequest, type GitPathsRequest, type GitPullRequest, type GitPushRequest, type GitRemoteConfigRequest, type GitResetRequest, type GitRevertRequest, type GitSessionRequest, type GitShowFileRequest, type GitStashListRequest, type GitStashPopRequest, type GitStashRequest, type GitSyncRequest } from '../shared/index.js'
import { GitScmError, toFailure } from './errors.js'
import { assertRepoId } from './paths.js'
import { type HostServiceView } from './services.js'
import { generateCommitMessage } from './commit-message.js'
import type { GitScmHost } from './service.js'
import { envelopeResponse, readJsonBody, requireString } from './service-request.js'
import type { Context } from '@deepseek-ai/cordis'

export function installGitScmRoutes(ctx: Context, host: GitScmHost, services: HostServiceView): void {
  /**
   * Build one route handler from a Host operation.
   * @param operation - the operation, given the parsed body and a signal.
   * @returns the Fetch handler.
   */
  const handler = (
    operation: (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
  ): ((request: Request) => Promise<Response>) => {
    return async (request: Request): Promise<Response> => {
      try {
        const body = await readJsonBody(request)
        const value = await operation(body, request.signal)
        return envelopeResponse(gitScmSuccess(value))
      } catch (error) {
        return envelopeResponse(toFailure(error))
      }
    }
  }

  /** One route per operation, each POST with a JSON body. */
  const routes: ReadonlyArray<{ path: string; operation: (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown> }> = [
    {
      path: GIT_SCM_ROUTES.discover,
      operation: (body, signal) =>
        host.discover(body as unknown as GitSessionRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.refresh,
      operation: (body, signal) =>
        host.refresh(requireString(body, 'sessionId'), assertRepoId(body['repoId']), signal),
    },
    {
      path: GIT_SCM_ROUTES.diff,
      operation: (body, signal) => host.diff(body as unknown as GitDiffRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.commitFiles,
      operation: (body, signal) => host.commitFiles(body as unknown as GitCommitFilesRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.commitDiff,
      operation: (body, signal) => host.commitDiff(body as unknown as GitCommitDiffRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.showFile,
      operation: (body, signal) => host.showFile(body as unknown as GitShowFileRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stage,
      operation: (body, signal) => host.stage(body as unknown as GitPathsRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.unstage,
      operation: (body, signal) => host.unstage(body as unknown as GitPathsRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.discard,
      operation: (body, signal) => host.discard(body as unknown as GitPathsRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.generateCommitMessage,
      operation: async (body, signal) => {
        const sessionId = requireString(body, 'sessionId')
        const repoId = assertRepoId(body['repoId'])
        const language = body['language']
        if (language !== 'zh' && language !== 'en') throw new GitScmError('git-scm/invalid-request', 'language must be zh or en')
        return generateCommitMessage(services, { sessionId, repoId, language }, {
          root: async (abort) => (await host.repository(sessionId, repoId, abort)).repository.root,
          snapshot: (abort) => host.refresh(sessionId, repoId, abort),
          diff: (path, area, abort) => host.diff({ sessionId, repoId, path, area }, abort),
          diffBatch: (changes, abort) => host.diffBatch(sessionId, repoId, changes, abort),
        }, signal)
      },
    },
    {
      path: GIT_SCM_ROUTES.commit,
      operation: (body, signal) => host.commit(body as unknown as GitCommitRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.commitWithIdentity,
      operation: (body, signal) => host.commitWithIdentity(body as unknown as GitCommitWithIdentityRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.identity,
      operation: (body, signal) => host.identity(body as unknown as GitIdentityRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.log,
      operation: (body, signal) => host.log(body as unknown as GitLogRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.refs,
      operation: (body, signal) =>
        host.refs(body as unknown as { readonly sessionId: string; readonly repoId: string }, signal),
    },
    {
      path: GIT_SCM_ROUTES.output,
      operation: (body, signal) =>
        host.output(body as unknown as { readonly sessionId: string; readonly repoId: string }, signal),
    },
    // Stage 3 — network sync, branch tree, stash, and clone.
    {
      path: GIT_SCM_ROUTES.fetch,
      operation: (body, signal) => host.fetch(body as unknown as GitFetchRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.pull,
      operation: (body, signal) => host.pull(body as unknown as GitPullRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.push,
      operation: (body, signal) => host.push(body as unknown as GitPushRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.sync,
      operation: (body, signal) => host.sync_(body as unknown as GitSyncRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.remoteConfig,
      operation: (body, signal) => host.remoteConfig(body as unknown as GitRemoteConfigRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.checkout,
      operation: (body, signal) => host.checkout(body as unknown as GitCheckoutRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.branchCreate,
      operation: (body, signal) => host.branchCreate(body as unknown as GitBranchCreateRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.branchRename,
      operation: (body, signal) => host.branchRename(body as unknown as GitBranchRenameRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.branchDelete,
      operation: (body, signal) => host.branchDelete(body as unknown as GitBranchDeleteRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stash,
      operation: (body, signal) => host.stash(body as unknown as GitStashRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stashPop,
      operation: (body, signal) => host.stashPop(body as unknown as GitStashPopRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.clone,
      operation: (body, signal) => host.clone(body as unknown as GitCloneRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.init,
      operation: (body, signal) => host.init(body as unknown as GitInitRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.initWithIdentity,
      operation: (body, signal) => host.initWithIdentity(body as unknown as GitInitWithIdentityRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.stashList,
      operation: (body, signal) => host.stashList(body as unknown as GitStashListRequest, signal),
    },
    // Stage 5 — rollback.
    {
      path: GIT_SCM_ROUTES.revert,
      operation: (body, signal) => host.revert(body as unknown as GitRevertRequest, signal),
    },
    {
      path: GIT_SCM_ROUTES.reset,
      operation: (body, signal) => host.reset(body as unknown as GitResetRequest, signal),
    },
  ]

  const connection = services.connection()
  const register = connection?.fetch.register
  if (typeof register !== 'function') {
    throw new Error(
      'git-scm: ctx.connection.fetch.register is unavailable; the plugin cannot serve its routes',
    )
  }

  for (const route of routes) {
    const fetch = handler(route.operation)
    ctx.effect(
      () =>
        register({
          path: route.path,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch,
        }),
      `git-scm: ${route.path} route`,
    )
  }
}
