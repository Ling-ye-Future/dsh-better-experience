import { open as openFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type GitCommitDiffRequest, type GitCommitDiffValue, type GitCommitFilesRequest, type GitCommitFilesValue, type GitDiffRequest, type GitDiffValue, type GitShowFileRequest, type GitShowFileValue } from '../shared/index.js'
import { type DiscoveredRepository } from './discover.js'
import { GitScmError } from './errors.js'
import { pathspecArgs, runGit, runGitHead } from './git.js'
import { assertRepoId, assertRepoPath, isWithinRoot } from './paths.js'
import { COMMIT_GENERATION_LIMITS, commitGenerationKey, type CommitGenerationChange } from './commit-message.js'
import { NULL_DEVICES, splitAggregatedDiff, DIFF_FLAGS, BINARY_MARKER } from './service-diff-helpers.js'
import { CANONICAL_OBJECT_ID, parseNameStatus, parseNumstat } from './service-history-helpers.js'
import { requireString } from './service-request.js'
import type { GitScmOperationContext } from './service-context.js'

type OperationContext = Pick<GitScmOperationContext, 'deadlineMs' | 'diff' | 'executable' | 'firstParent' | 'isUntracked' | 'maxDiffBytes' | 'repository' | 'resolveCommitHash' | 'services'>

export async function runDiff(this: OperationContext, request: GitDiffRequest, signal?: AbortSignal): Promise<GitDiffValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const path = assertRepoPath(body['path'], 'path')
  const area = body['area']
  if (area !== 'staged' && area !== 'worktree') {
    throw new GitScmError('git-scm/invalid-request', 'area must be "staged" or "worktree"')
  }

  const { repository } = await this.repository(sessionId, repoId, signal)

  // The absolute path is checked against the root before git ever sees it, as
  // a second, independent fence behind `assertRepoPath`.
  const absolute = join(repository.root, path)
  if (!isWithinRoot(repository.root, absolute)) {
    throw new GitScmError(
      'git-scm/path-outside-repository',
      `path ${JSON.stringify(path)} escapes its repository root`,
    )
  }

  // Only an untracked file needs the empty-side comparison; everything else
  // is compared against the index or HEAD by git itself.
  const untracked =
    area === 'worktree' ? await this.isUntracked(repository, path, signal) : false

  const options = {
    cwd: repository.root,
    headChars: this.maxDiffBytes,
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  }

  if (!untracked) {
    const args =
      area === 'staged'
        ? ['diff', '--cached', ...DIFF_FLAGS, ...pathspecArgs([path])]
        : ['diff', ...DIFF_FLAGS, ...pathspecArgs([path])]
    const result = await runGitHead(this.executable, this.services, { ...options, args })
    return {
      path,
      area,
      text: result.text,
      truncated: result.truncated,
      binary: BINARY_MARKER.test(result.text),
    }
  }

  // An untracked file is compared against the empty side. `--no-index` exits
  // 1 to mean "these differ", which is the normal answer here, so a non-zero
  // exit is only a real failure when it is not that one.
  let diagnostic: string | undefined
  for (const nullDevice of NULL_DEVICES) {
    try {
      const result = await runGitHead(this.executable, this.services, {
        ...options,
        args: ['diff', '--no-index', ...DIFF_FLAGS, ...pathspecArgs([nullDevice, path])],
        tolerateNonZero: true,
      })
      if (result.exitCode === 0 || result.exitCode === 1) {
        return {
          path,
          area,
          text: result.text,
          truncated: result.truncated,
          binary: BINARY_MARKER.test(result.text),
        }
      }
      diagnostic = result.stderr
    } catch (error) {
      // A deadline or cancellation must not be retried against another
      // spelling; only a genuine usage failure moves to the next candidate.
      if (!(error instanceof GitScmError)) throw error
      if (error.code !== 'git-scm/git-failed') throw error
      diagnostic = error.detail ?? error.message
    }
  }
  throw new GitScmError(
    'git-scm/git-failed',
    `could not diff the untracked path ${JSON.stringify(path)} against an empty side`,
    diagnostic,
  )
}

export async function runDiffBatch(this: OperationContext, sessionId: string,
  repoId: string,
  changes: readonly CommitGenerationChange[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, GitDiffValue>> {
  const out = new Map<string, GitDiffValue>()
  if (changes.length === 0) return out
  const { repository } = await this.repository(sessionId, repoId, signal)

  const validChanges = changes.filter((entry) => {
    const path = assertRepoPath(entry.path, 'path')
    const absolute = join(repository.root, path)
    if (!isWithinRoot(repository.root, absolute)) {
      throw new GitScmError('git-scm/path-outside-repository', `path ${JSON.stringify(path)} escapes its repository root`)
    }
    return true
  })

  const stagedPaths = Array.from(
    new Set(validChanges.filter((entry) => entry.area === 'staged').map((entry) => entry.path)),
  )
  const worktreeTrackedPaths = Array.from(
    new Set(
      validChanges
        .filter((entry) => entry.area === 'worktree' && entry.status !== 'untracked')
        .map((entry) => entry.path),
    ),
  )
  const untrackedPaths = Array.from(
    new Set(
      validChanges
        .filter((entry) => entry.area === 'worktree' && entry.status === 'untracked')
        .map((entry) => entry.path),
    ),
  )

  const headChars = Math.max(this.maxDiffBytes, COMMIT_GENERATION_LIMITS.inputBytes * 2)
  const runBatchDiff = async (area: 'staged' | 'worktree', paths: readonly string[]): Promise<void> => {
    if (paths.length === 0) return
    const args =
      area === 'staged'
        ? ['-c', 'core.quotePath=false', 'diff', '--cached', '--no-renames', ...DIFF_FLAGS, ...pathspecArgs(paths)]
        : ['-c', 'core.quotePath=false', 'diff', '--no-renames', ...DIFF_FLAGS, ...pathspecArgs(paths)]
    const result = await runGitHead(this.executable, this.services, {
      cwd: repository.root,
      args,
      headChars,
      readOnly: true,
      ...(signal === undefined ? {} : { signal }),
      ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
    })
    const patches = splitAggregatedDiff(result.text, new Set(paths), result.truncated)
    for (const path of paths) {
      const patch = patches.get(path)
      out.set(commitGenerationKey(area, path), {
        path,
        area,
        text: patch?.text ?? '',
        truncated: patch?.truncated ?? result.truncated,
        binary: patch?.binary ?? false,
      })
    }
  }

  await runBatchDiff('staged', stagedPaths)
  await runBatchDiff('worktree', worktreeTrackedPaths)

  const maxReadBytes = COMMIT_GENERATION_LIMITS.diffBytes + 1
  for (const path of untrackedPaths) {
    signal?.throwIfAborted()
    const absolute = join(repository.root, path)
    try {
      const handle = await openFile(absolute, 'r')
      try {
        const buffer = Buffer.allocUnsafe(maxReadBytes)
        let offset = 0
        while (offset < maxReadBytes) {
          const { bytesRead } = await handle.read(buffer, offset, maxReadBytes - offset, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
        }
        const slice = buffer.subarray(0, offset)
        const probeEnd = Math.min(slice.length, 8192)
        let binary = false
        for (let i = 0; i < probeEnd; i += 1) {
          if (slice[i] === 0) {
            binary = true
            break
          }
        }
        if (binary) {
          out.set(commitGenerationKey('worktree', path), {
            path,
            area: 'worktree',
            text: `Binary files /dev/null and b/${path} differ\n`,
            truncated: false,
            binary: true,
          })
        } else {
          const clipped = slice.length > COMMIT_GENERATION_LIMITS.diffBytes
          const raw = (clipped ? slice.subarray(0, COMMIT_GENERATION_LIMITS.diffBytes) : slice).toString('utf8')
          const lines = raw === '' ? [] : (raw.endsWith('\n') ? raw.slice(0, -1).split('\n') : raw.split('\n'))
          const patch =
            lines.length === 0
              ? `--- /dev/null\n+++ b/${path}\n`
              : `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`
          out.set(commitGenerationKey('worktree', path), {
            path,
            area: 'worktree',
            text: patch,
            truncated: clipped,
            binary: false,
          })
        }
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (signal?.aborted) throw error
      // Fallback to standard single-file diff if file vanished or was a directory/submodule.
      out.set(commitGenerationKey('worktree', path), await this.diff({ sessionId, repoId, path, area: 'worktree' }, signal))
    }
  }

  return out
}

export async function runCommitFiles(this: OperationContext, request: GitCommitFilesRequest,
  signal?: AbortSignal,
): Promise<GitCommitFilesValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const { repository } = await this.repository(sessionId, repoId, signal)
  const hash = await this.resolveCommitHash(repository, body['commit'], signal)

  const firstParent = await this.firstParent(repository, hash, signal)
  // The two readings differ only in `--name-status` versus `--numstat`, and
  // both are given the same revisions so the counts describe the same
  // comparison as the statuses. `--root` is what lets the parentless case be
  // read at all.
  const args =
    firstParent === undefined
      ? ['diff-tree', '--root', '-r', '--no-commit-id', '--name-status', '-z', '--find-renames', hash]
      : ['diff-tree', '-r', '--no-commit-id', '--name-status', '-z', '--find-renames', firstParent, hash]
  const numstatArgs =
    firstParent === undefined
      ? ['diff-tree', '--root', '-r', '--no-commit-id', '--numstat', '-z', '--find-renames', hash]
      : ['diff-tree', '-r', '--no-commit-id', '--numstat', '-z', '--find-renames', firstParent, hash]

  const result = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args,
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })

  const counts = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args: numstatArgs,
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })

  // Joined on the destination path, which is the one key both readings share:
  // `--numstat` keys a rename by its new path just as `--name-status` reports
  // the new path last.
  const numstat = parseNumstat(counts.stdout)
  const files = parseNameStatus(result.stdout).map((entry) => {
    const counted = numstat.get(entry.path)
    // Absent counts stay absent rather than becoming `undefined` fields, which
    // `exactOptionalPropertyTypes` forbids and which would claim a known
    // `undefined` where the contract says "not countable".
    return counted === undefined
      ? entry
      : { ...entry, additions: counted.additions, deletions: counted.deletions }
  })
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return { files }
}

export async function runCommitDiff(this: OperationContext, request: GitCommitDiffRequest,
  signal?: AbortSignal,
): Promise<GitCommitDiffValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const path = assertRepoPath(body['path'], 'path')
  const { repository } = await this.repository(sessionId, repoId, signal)
  const hash = await this.resolveCommitHash(repository, body['commit'], signal)

  // The absolute path is checked against the root before git ever sees it, as
  // a second, independent fence behind `assertRepoPath` — the same pair the
  // working-tree diff route uses.
  const absolute = join(repository.root, path)
  if (!isWithinRoot(repository.root, absolute)) {
    throw new GitScmError(
      'git-scm/path-outside-repository',
      `path ${JSON.stringify(path)} escapes its repository root`,
    )
  }

  const firstParent = await this.firstParent(repository, hash, signal)
  const args =
    firstParent === undefined
      ? ['diff-tree', '--root', '-p', '--no-commit-id', ...DIFF_FLAGS, '--find-renames', hash, ...pathspecArgs([path])]
      : ['diff', firstParent, hash, ...DIFF_FLAGS, '--find-renames', ...pathspecArgs([path])]

  const result = await runGitHead(this.executable, this.services, {
    cwd: repository.root,
    args,
    headChars: this.maxDiffBytes,
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })

  return {
    commit: hash,
    // The comparison's old side, echoed so a client reading the unchanged
    // lines around a hunk asks the parent for them. Absent for a root
    // commit, whose old side is the empty tree and has no hash to name.
    ...(firstParent === undefined ? {} : { parent: firstParent }),
    path,
    text: result.text,
    truncated: result.truncated,
    binary: BINARY_MARKER.test(result.text),
  }
}

export async function runShowFile(this: OperationContext, request: GitShowFileRequest, signal?: AbortSignal): Promise<GitShowFileValue> {
  const body = request as unknown as Record<string, unknown>
  const sessionId = requireString(body, 'sessionId')
  const repoId = assertRepoId(body['repoId'])
  const path = assertRepoPath(body['path'], 'path')
  const { repository } = await this.repository(sessionId, repoId, signal)
  const rev = await this.resolveCommitHash(repository, body['rev'], signal)

  // The absolute path is checked against the root before git ever sees it, as
  // a second, independent fence behind `assertRepoPath` — the same pair the
  // working-tree diff and commit-diff routes use.
  const absolute = join(repository.root, path)
  if (!isWithinRoot(repository.root, absolute)) {
    throw new GitScmError(
      'git-scm/path-outside-repository',
      `path ${JSON.stringify(path)} escapes its repository root`,
    )
  }

  // Both interpolated halves are already canonical: `rev` is a full
  // hex id and `path` is normalized, `/`-separated, and cannot begin with `-`
  // (a leading segment of `-` would still be joined after `<rev>:`, which is
  // one argv element, so it can never be read as an option). `DIFF_FLAGS` can
  // have no effect on a blob read; they are carried for the same reason every
  // other read carries them — one flag set for every text read, so a future
  // driver cannot be introduced on this route alone.
  const result = await runGitHead(this.executable, this.services, {
    cwd: repository.root,
    args: ['show', `${rev}:${path}`, ...DIFF_FLAGS],
    headChars: this.maxDiffBytes,
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })

  if (result.exitCode !== 0) {
    // See the method comment: this is "that revision has no such path", not a
    // failure. The empty `text` is the same answer an empty file gives, and
    // `missing` is the field that tells the two apart.
    return { rev, path, text: '', truncated: false, binary: false, missing: true }
  }

  return {
    rev,
    path,
    text: result.text,
    truncated: result.truncated,
    // Binary is read from the bytes, not from BINARY_MARKER: that marker
    // matches git's diff prose ("Binary files ... differ"), which
    // `git show <rev>:<path>` never prints because it writes the blob's raw
    // bytes instead. A NUL byte is git's own binary criterion; the
    // replacement character is this route's equivalent signal, because
    // runGitHead decodes as UTF-8 and a binary body with no NUL in it
    // decodes to U+FFFD rather than to renderable text.
    binary: result.text.includes('\u0000') || result.text.includes('\uFFFD'),
    missing: false,
  }
}

export async function runFirstParent(this: OperationContext, repository: DiscoveredRepository,
  hash: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const commit = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args: ['cat-file', '-p', hash],
    readOnly: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  for (const line of commit.stdout.split('\n')) {
    if (line === '') break // The message body cannot supply a parent.
    if (!line.startsWith('parent ')) continue
    const parent = line.slice('parent '.length).trim()
    return parent.length === hash.length && CANONICAL_OBJECT_ID.test(parent) ? parent : undefined
  }
  return undefined
}

export async function runIsUntracked(this: OperationContext, repository: DiscoveredRepository,
  path: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await runGit(this.executable, this.services, {
    cwd: repository.root,
    args: ['ls-files', '--error-unmatch', ...pathspecArgs([path])],
    readOnly: true,
    tolerateNonZero: true,
    ...(signal === undefined ? {} : { signal }),
    ...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
  })
  return result.exitCode !== 0
}
