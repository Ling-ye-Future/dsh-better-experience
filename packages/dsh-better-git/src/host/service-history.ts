import { GIT_LOG_HEAD_REF, GIT_SCM_LOG_LIMITS, type GitLogCommit, type GitLogRequest, type GitLogValue, type GitOutputRequest, type GitOutputValue, type GitRefsRequest, type GitRefsValue } from '../shared/index.js'
import { GitScmError } from './errors.js'
import { runGit } from './git.js'
import { assertRepoId } from './paths.js'
import { readRepositorySnapshot } from './status.js'
import { listRefs, listRemotes, logFields, parseLog, attachRefs, clampLimit, clampSkip, normalizeText, matchesAny, matchesAuthor } from './service-history-helpers.js'
import { requireString } from './service-request.js'
import type { GitScmOperationContext } from './service-context.js'

type OperationContext = Pick<GitScmOperationContext, 'deadlineMs' | 'executable' | 'outputRing' | 'repository' | 'services'>

export async function runLog(this: OperationContext, request: GitLogRequest, signal?: AbortSignal): Promise<GitLogValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const { repository } = await this.repository(sessionId, repoId, signal)

  const limit = clampLimit(body['limit'])
  const skip = clampSkip(body['skip'])

  // The ref whitelist is the injection fence: `git log <rev>` accepts a wide
  // grammar, and the only names it is allowed to see are the ones this
  // repository actually has, plus the dedicated `GIT_LOG_HEAD_REF` sentinel
  // meaning the current `HEAD` lineage alone (`''` queries all refs).
  const knownRefs = await listRefs(this.executable, this.services, repository, signal)
  const rawBranch = typeof body['branch'] === 'string' && body['branch'] !== '' ? body['branch'] : undefined
  const headOnly = rawBranch === GIT_LOG_HEAD_REF && !knownRefs.names.has(rawBranch)
  const branch = headOnly ? undefined : rawBranch
  if (branch !== undefined && !knownRefs.names.has(branch)) {
    throw new GitScmError(
      'git-scm/invalid-request',
      `branch ${JSON.stringify(branch)} is not a ref of this repository`,
    )
  }

  const search = normalizeText(body['search'])
  const author = normalizeText(body['author'])

  // Only `date` and `topological` have a git spelling. `author` and `message`
  // are narrowed on the client, which refuses to draw the graph in those
  // orders (`isGraphOrder`), so `--date-order` is the right base here: the
  // commits still arrive, and the client re-sorts what it received.
  const order = normalizeText(body['sort']) === 'topological' ? '--topo-order' : '--date-order'

  const maxCount = GIT_SCM_LOG_LIMITS.maxCount
  const readLog = (args: readonly string[], tolerateNonZero = false) => runGit(this.executable, this.services, {
    cwd: repository.root,
    args,
    readOnly: true,
    tolerateNonZero,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })

  const headProbe = await readLog(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], true)
  const hasHeadCommit = headProbe.exitCode === 0 && headProbe.stdout.trim() !== ''
  const revArgs: readonly string[] =
    branch !== undefined
      ? ['--end-of-options', branch]
      : headOnly
        ? ['HEAD']
        : ['--branches', '--remotes', '--tags', ...(hasHeadCommit ? ['HEAD'] : [])]

  const ascending = normalizeText(body['direction']) === 'asc'
  const unfilteredDesc = search === undefined && author === undefined && !ascending

  if (unfilteredDesc && skip >= maxCount) {
    const probe = await readLog([
      'log', order, '-z', '--pretty=tformat:%H', `--skip=${maxCount}`, '--max-count=1', ...revArgs, '--',
    ], true)
    if (probe.exitCode !== 0) {
      const snapshot = await readRepositorySnapshot(this.executable, this.services, repository, signal)
      if (snapshot.unborn === true && branch === undefined) {
        return { commits: [], truncated: false, nextSkip: null }
      }
      throw new GitScmError('git-scm/git-failed', 'git log failed', probe.stderr)
    }
    return { commits: [], nextSkip: null, truncated: probe.stdout.trim() !== '' }
  }

  const pageLimit = unfilteredDesc ? Math.min(limit, maxCount - skip) : limit
  const logArgs = unfilteredDesc
    ? [
        'log', order, '-z', '--pretty=tformat:%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%s',
        ...(skip > 0 ? [`--skip=${skip}`] : []),
        `--max-count=${pageLimit + 1}`,
        ...revArgs, '--',
      ]
    : [
        'log', order, '-z', '--pretty=tformat:%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%s',
        `--max-count=${maxCount + 1}`, ...revArgs, '--',
      ]

  // Read the bounded window (or exact single page when unfiltered) without large commit bodies.
  const result = await readLog(logArgs, true)
  if (result.exitCode !== 0) {
    // A machine-readable status distinguishes unborn HEAD from a failed log.
    const snapshot = await readRepositorySnapshot(this.executable, this.services, repository, signal)
    if (snapshot.unborn === true && branch === undefined) {
      return { commits: [], truncated: false, nextSkip: null }
    }
    throw new GitScmError('git-scm/git-failed', 'git log failed', result.stderr)
  }

  const index = parseLog(logFields(result, 7))
  let page: GitLogCommit[]
  let nextSkip: number | null
  let truncated: boolean
  if (unfilteredDesc && index.length <= pageLimit + 1) {
    const hasMore = index.length > pageLimit
    page = index.slice(0, pageLimit)
    const end = skip + page.length
    nextSkip = hasMore && end < maxCount ? end : null
    truncated = hasMore
  } else {
    const matches = index.slice(0, maxCount).filter((commit) => {
      if (search !== undefined && !matchesAny(commit, search)) return false
      if (author !== undefined && !matchesAuthor(commit, author)) return false
      return true
    })
    if (ascending) matches.reverse()
    page = matches.slice(skip, skip + limit)
    const end = skip + page.length
    nextSkip = end < matches.length ? end : null
    truncated = nextSkip !== null || index.length > maxCount
  }
  let headReachable: ReadonlySet<string> | null = null
  if (page.length > 0 && hasHeadCommit && !headOnly) {
    const revList = await readLog(['rev-list', order, `--max-count=${maxCount + 1}`, 'HEAD', '--'], true)
    if (revList.exitCode === 0) {
      headReachable = new Set(revList.stdout.split(/\r?\n/).filter((line) => line !== ''))
    }
  }
  const commits: GitLogCommit[] = []
  // Keep the argument list short on Windows, including with SHA-256 IDs.
  for (let offset = 0; offset < page.length; offset += 128) {
    const batch = page.slice(offset, offset + 128)
    const bodies = logFields(await readLog([
      'log', '--no-walk=unsorted', '-z', '--pretty=tformat:%H%x00%b',
      ...batch.map((commit) => commit.hash), '--',
    ]), 2)
    if (bodies.length !== batch.length * 2 || batch.some((commit, i) => bodies[i * 2] !== commit.hash)) {
      throw new GitScmError('git-scm/git-failed', 'git log returned bodies for unexpected commits')
    }
    commits.push(...batch.map((commit, i) => ({
      ...commit,
      body: bodies[i * 2 + 1]!,
      ...(headOnly
        ? { onCurrentBranch: true }
        : headReachable !== null
          ? { onCurrentBranch: headReachable.has(commit.hash) }
          : {}),
    })))
  }
  attachRefs(commits, knownRefs.refs)
  return { commits, nextSkip, truncated }
}

export async function runRefs(this: OperationContext, request: GitRefsRequest, signal?: AbortSignal): Promise<GitRefsValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const { repository } = await this.repository(sessionId, repoId, signal)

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

export async function runOutput(this: OperationContext, request: GitOutputRequest, signal?: AbortSignal): Promise<GitOutputValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const { repository } = await this.repository(sessionId, repoId, signal)
  return this.outputRing.read(repository.root)
}
