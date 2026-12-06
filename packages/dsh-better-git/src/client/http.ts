/**
 * HTTP carrier for the Host's `/api` git routes.
 *
 * Every route in this plugin is a `POST` carrying a JSON body and answering with
 * a {@link GitScmResult} envelope. Two rules shape this module:
 *
 * 1. **The path is document-relative.** {@link GIT_SCM_ROUTES} holds absolute
 *    paths (`/api/git.refresh`); the browser-side form drops the leading slash
 *    (`api/git.refresh`), which is the same thing the shipped
 *    `dsh-client-ui-open-in-app` client does with
 *    `"/open-in-app/apps".slice(1)`. An absolute path would escape a
 *    sub-path deployment.
 * 2. **Authentication is ambient.** The routes sit under Connection's `/api`
 *    fence, so the browser's own same-origin cookie authenticates the call.
 *    This module therefore sets no credential and no token header: `fetch`'s
 *    default `same-origin` credentials mode is exactly right, and a hand-rolled
 *    token would be a second, weaker authentication path.
 *
 * Business failures arrive as `200` with `{ ok: false, … }` on purpose, so the
 * HTTP status is consulted only for the cases where no handler ran. See
 * `./errors.js` for that split.
 * @module @local/dsh-git-scm/client/http
 */

import type { GitCommitWithIdentityRequest, GitIdentityRequest, GitInitWithIdentityRequest, GitRemoteConfigChange, GitScmResult, GitScmRoute } from '../shared/index.js'
import {
  failureError,
  isAbortError,
  networkError,
  readEnvelope,
  transportError,
  unrecognizedError,
} from './errors.js'

/**
 * The `fetch`-shaped function this client calls.
 *
 * Injected rather than reached for directly so the store is drivable from a test
 * with a stand-in, and so the panel's ordering rules can be exercised without a
 * server. The default is the platform `fetch`.
 */
export type GitScmFetch = (input: string, init: RequestInit) => Promise<Response>

/** The platform `fetch`, used when the caller injects none. */
export const defaultGitScmFetch: GitScmFetch = (input, init) => fetch(input, init)

/**
 * The browser-relative path for one route.
 * @param route - an absolute route from {@link GIT_SCM_ROUTES}.
 * @returns the same path without its leading slash.
 */
export function routePath(route: GitScmRoute): string {
  return route.slice(1)
}

/** The request body of one route, as this plugin always sends it. */
export interface GitScmRequestBody {
  /** The Session the Host resolves the working directory from. Never a path. */
  readonly sessionId: string
  /** The Host's own repository identity, when the route names one. */
  readonly repoId?: string
  /** Repository-relative paths, when the route names a set. */
  readonly paths?: readonly string[]
  /** One repository-relative path, when the route names one. */
  readonly path?: string
  /** Which side of the index the route reads, when it reads one. */
  readonly area?: string
  /** The commit message, when the route commits. */
  readonly message?: string
  /** Explicit second-step confirmation to proceed past a pre-commit privacy warning. */
  readonly allowPrivacyBypass?: boolean
  readonly language?: 'zh' | 'en'
  /** How many commits the history route returns. */
  readonly limit?: number
  /** How many commits the history route skips, for paging. */
  readonly skip?: number
  /** How the history route orders commits. */
  readonly sort?: string
  /** Which way the history route orders them. */
  readonly direction?: string
  /** Case-insensitive substring the history route matches. */
  readonly search?: string
  /** Author filter for the history route. */
  readonly author?: string
  /** Branch or ref the history route restricts itself to. */
  readonly branch?: string
  // Stage 3 fields.
  /** The remote a network route acts on, when one is named. */
  readonly remote?: string
  /** The branch a push or checkout names, when one is named. */
  readonly name?: string
  /** A branch's new name, when the route renames one. */
  readonly to?: string
  /** A branch's rename source, when the route renames one. */
  readonly from?: string
  /** A start point, when the route creates a branch at one. */
  readonly start?: string
  /** The stash entry index, when the route pops one. */
  readonly index?: number
  /** The target folder of a clone. */
  readonly folder?: string
  /** The remote URL of a clone or remote edit; null clears a push URL. */
  readonly url?: string | null
  readonly action?: GitRemoteConfigChange['action']
  /** Generic flag switches the network routes accept. */
  readonly prune?: boolean
  readonly create?: boolean
  readonly checkout?: boolean
  readonly force?: boolean
  readonly setUpstream?: boolean
  readonly includeUntracked?: boolean
  // Stage 5 fields.
  /** The commit a rollback names, as the history read reported it. */
  readonly hash?: string
  /** How far back a reset moves. */
  readonly mode?: string
  // Stage 6 fields.
  /**
   * The commit whose changed files or whose one path's diff is being read.
   *
   * Distinct from {@link hash}: a rollback *acts* on a commit and passes it as
   * `hash`, while these two read-only routes *describe* one and name it
   * `commit`, matching the request types they are built from.
   */
  readonly commit?: string
  // Stage 7 fields.
  /**
   * The revision the show-file route reads one path at.
   *
   * Distinct from {@link commit}: the two routes take the same kind of value but
   * are separate request types on the Host, and the gap reader names a revision
   * rather than "the commit the panel is showing" — the cache it fills is keyed
   * by exactly this string.
   */
  readonly rev?: string
}

/**
 * Build the body for one route, omitting every field the route does not take.
 *
 * The fields are copied one at a time rather than spread. Under
 * `exactOptionalPropertyTypes` a spread of an all-optional object widens each
 * property to `T | undefined`, which is a different type from an absent property;
 * copying explicitly keeps "absent" meaning absent. An explicit `null` is
 * preserved when a field's contract uses it, such as clearing a push URL.
 * @param sessionId - the Session to act in.
 * @param extra - the route's own fields.
 * @returns the JSON-ready body.
 */
export function requestBody(
  sessionId: string,
  extra: Omit<GitScmRequestBody, 'sessionId'> = {},
): GitScmRequestBody {
  const body: {
    sessionId: string
    repoId?: string
    paths?: readonly string[]
    path?: string
    area?: string
    message?: string
    language?: 'zh' | 'en'
    limit?: number
    skip?: number
    sort?: string
    direction?: string
    search?: string
    author?: string
    branch?: string
    remote?: string
    name?: string
    to?: string
    from?: string
    start?: string
    index?: number
    folder?: string
    url?: string | null
    action?: GitRemoteConfigChange['action']
    prune?: boolean
    create?: boolean
    checkout?: boolean
    force?: boolean
    setUpstream?: boolean
    includeUntracked?: boolean
    hash?: string
    mode?: string
    commit?: string
    rev?: string
  } = { sessionId }
  if (extra.repoId !== undefined) body.repoId = extra.repoId
  if (extra.paths !== undefined) body.paths = extra.paths
  if (extra.path !== undefined) body.path = extra.path
  if (extra.area !== undefined) body.area = extra.area
  if (extra.message !== undefined) body.message = extra.message
  if (extra.language !== undefined) body.language = extra.language
  if (extra.limit !== undefined) body.limit = extra.limit
  if (extra.skip !== undefined) body.skip = extra.skip
  if (extra.sort !== undefined) body.sort = extra.sort
  if (extra.direction !== undefined) body.direction = extra.direction
  if (extra.search !== undefined) body.search = extra.search
  if (extra.author !== undefined) body.author = extra.author
  if (extra.branch !== undefined) body.branch = extra.branch
  if (extra.remote !== undefined) body.remote = extra.remote
  if (extra.name !== undefined) body.name = extra.name
  if (extra.to !== undefined) body.to = extra.to
  if (extra.from !== undefined) body.from = extra.from
  if (extra.start !== undefined) body.start = extra.start
  if (extra.index !== undefined) body.index = extra.index
  if (extra.folder !== undefined) body.folder = extra.folder
  if (extra.url !== undefined) body.url = extra.url
  if (extra.action !== undefined) body.action = extra.action
  if (extra.prune !== undefined) body.prune = extra.prune
  if (extra.create !== undefined) body.create = extra.create
  if (extra.checkout !== undefined) body.checkout = extra.checkout
  if (extra.force !== undefined) body.force = extra.force
  if (extra.setUpstream !== undefined) body.setUpstream = extra.setUpstream
  if (extra.includeUntracked !== undefined) body.includeUntracked = extra.includeUntracked
  if (extra.hash !== undefined) body.hash = extra.hash
  if (extra.mode !== undefined) body.mode = extra.mode
  if (extra.commit !== undefined) body.commit = extra.commit
  if (extra.rev !== undefined) body.rev = extra.rev
  return body
}

/**
 * Call one route and unwrap its envelope.
 *
 * @param fetcher - the `fetch`-shaped carrier.
 * @param route - the route to call.
 * @param payload - the JSON body, always carrying `sessionId`.
 * @param signal - cancels the request; an abort is rethrown untouched so callers
 * can tell "cancelled" from "failed".
 * @param validate - optional route-value guard at the network trust boundary.
 * @returns the envelope's value.
 * @throws {GitScmClientError} for every failure that is not an abort.
 */
export async function callGitScm<Value>(
  fetcher: GitScmFetch,
  route: GitScmRoute,
  payload: GitScmRequestBody | GitIdentityRequest | GitInitWithIdentityRequest | GitCommitWithIdentityRequest,
  signal: AbortSignal,
  validate?: (value: unknown) => value is Value,
): Promise<Value> {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }
  // `exactOptionalPropertyTypes` forbids writing `signal: undefined`, and the
  // property must be absent rather than present-and-undefined for `fetch` to
  // treat the request as uncancellable.
  init.signal = signal

  let response: Response
  try {
    response = await fetcher(routePath(route), init)
  } catch (error) {
    // An abort is the caller's own doing, so it is not a failure to report.
    if (isAbortError(error)) throw error
    throw networkError(error instanceof Error ? error.message : String(error))
  }

  // Below the envelope: no handler ran, so the status is the only signal.
  if (!response.ok) {
    throw transportError(response.status, `git-scm: ${route} answered HTTP ${String(response.status)}`)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw unrecognizedError(response.status)
  }

  const envelope: GitScmResult<unknown> | null = readEnvelope(body)
  if (envelope === null) throw unrecognizedError(response.status)
  if (!envelope.ok) throw failureError(envelope)
  if (validate !== undefined && !validate(envelope.value)) throw unrecognizedError(response.status)
  return envelope.value as Value
}
