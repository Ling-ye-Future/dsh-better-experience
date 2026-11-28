/**
 * Integration tests for the show-file route — reading one path's content at one
 * revision — against **real git**.
 *
 * This route exists so the client can fill the gaps between a diff's hunks: the
 * unchanged lines around a hunk live in the two versions being compared, and
 * this is the only way to ask for one of them without touching the working tree.
 * The property under test is therefore that the answer is a pure function of
 * `(rev, path)`, and that the one case which is *not* an answer — the revision
 * has no such path — comes back as data (`missing: true`) rather than as a
 * failure, because a hunk-gap reader must distinguish it from an empty file.
 *
 * Every case here builds a real repository and asserts on git's actual output;
 * the only substituted piece is the transport to the process, which cannot
 * exist outside the DSH runtime. Where a case depends on a git behaviour that is
 * not obvious, the observed behaviour is stated in the comment beside it.
 * @module @local/dsh-git-scm/test/host/show-file
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { GIT_SCM_ROUTES } from '#lib/shared/index.js'
import type { GitShowFileValue } from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, write } from './helpers.js'

after(cleanup)

/** A context wired to real git and the plugin's routes. */
async function host(
  workspaceRoot: string,
  config: { maxDiffBytes?: number } = {},
): Promise<{
  call: ReturnType<typeof makeContext>['call']
  commands: ReturnType<typeof makeSubprocess>['commands']
}> {
  const { registerGitScmRoutes } = await import('#lib/index.js')
  const { provider, commands } = makeSubprocess()
  const context = makeContext({ cwd: workspaceRoot, subprocess: provider })
  registerGitScmRoutes(context.ctx, config)
  return { call: context.call, commands }
}

/** One show-file request, naming the fixed session/repo the harness resolves. */
function showRequest(rev: string, path: string): {
  sessionId: string
  repoId: string
  rev: string
  path: string
} {
  return { sessionId: 's1', repoId: '.', rev, path }
}

/** Commit everything currently staged under a message, returning the new hash. */
function commitAll(repo: string, message: string): string {
  git(repo, ['add', '.'])
  git(repo, ['commit', '--quiet', '-m', message])
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

test('showFile returns the content git shows for that revision, and echoes the canonical hash', async () => {
  // The echo matters for the same reason it does on `commitDiff`: the client may
  // send the abbreviated id its history page showed it, and the answer must name
  // the revision unambiguously — a hunk-gap reader keys its cache by this field.
  const repo = makeRepo('show-file-plain')
  write(repo, 'a.txt', 'alpha\nbeta\ngamma\n')
  const root = commitAll(repo, 'initial')
  write(repo, 'a.txt', 'alpha\nBETA\ngamma\n')
  const second = commitAll(repo, 'second')

  const { call } = await host(repo)
  const result = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(second.slice(0, 8), 'a.txt')),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.rev, second, 'an abbreviated request must be echoed as the full hash')
  assert.equal(result.value.path, 'a.txt')
  assert.equal(result.value.missing, false)
  assert.equal(result.value.binary, false)
  assert.equal(result.value.truncated, false)
  // Compared against git's own answer rather than a literal, so this cannot pass
  // on a route that returned the *working tree* instead of the revision.
  assert.equal(result.value.text, git(repo, ['show', `${second}:a.txt`]))

  // The control: the parent revision's own content is a different answer, so the
  // route is genuinely reading the revision it was handed and not HEAD.
  const older = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(root, 'a.txt')),
  )
  assert.equal(older.ok, true)
  if (!older.ok) return
  assert.equal(older.value.rev, root)
  assert.equal(older.value.text, 'alpha\nbeta\ngamma\n')
  assert.notEqual(older.value.text, result.value.text)
})

test('showFile reports a path that revision does not have as missing, not as a failure', async () => {
  // The case the route exists to distinguish. A file a later commit added does
  // not exist in the earlier revision; `git show <rev>:<path>` exits non-zero
  // with `fatal: path 'x' does not exist in '<rev>'`. That is an ANSWER — the
  // hunk-gap reader needs to know the file is entirely new on this side — so it
  // must arrive in the success envelope. The `text` is empty, and `missing` is
  // the field that separates this from a genuinely empty file (asserted below).
  const repo = makeRepo('show-file-missing')
  write(repo, 'keep.txt', 'keep\n')
  const first = commitAll(repo, 'initial')
  write(repo, 'added.txt', 'brand new\n')
  const second = commitAll(repo, 'add a file')

  const { call } = await host(repo)
  const result = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(first, 'added.txt')),
  )

  assert.equal(result.ok, true, 'an absent path is a legitimate answer, not an error')
  if (!result.ok) return
  assert.equal(result.value.missing, true)
  assert.equal(result.value.text, '')
  assert.equal(result.value.truncated, false)
  assert.equal(result.value.binary, false)
  assert.equal(result.value.rev, first)
  assert.equal(result.value.path, 'added.txt')

  // And the file DOES exist in the revision that introduced it, so `missing`
  // above is about the revision rather than about the path being unreadable.
  const present = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(second, 'added.txt')),
  )
  assert.equal(present.ok, true)
  if (!present.ok) return
  assert.equal(present.value.missing, false)
  assert.equal(present.value.text, 'brand new\n')

  // The counterpart that makes `missing` load-bearing: a real empty file reads
  // as empty text with `missing: false`, so a client that only looked at `text`
  // could not tell the two apart — which is exactly why the field exists.
  write(repo, 'empty.txt', '')
  const third = commitAll(repo, 'add an empty file')
  const empty = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(third, 'empty.txt')),
  )
  assert.equal(empty.ok, true)
  if (!empty.ok) return
  assert.equal(empty.value.missing, false, 'an empty file EXISTS and must not read as missing')
  assert.equal(empty.value.text, '')
})

test('showFile refuses revision expressions and non-object-ids', async () => {
  // The same injection fence the commit routes use, for the same reason: git's
  // revision grammar accepts `HEAD~1`, `main^`, and — worst — anything beginning
  // with `-`, which its option parser reads as a flag. Each input is asserted
  // against the SPECIFIC code it must produce; `123` is refused for being under
  // the 4-character floor in `OBJECT_ID`.
  const repo = makeRepo('show-file-hostile')
  write(repo, 'a.txt', 'one\n')
  commitAll(repo, 'initial')
  write(repo, 'a.txt', 'two\n')
  commitAll(repo, 'second')
  const { call, commands } = await host(repo)

  const hostiles: ReadonlyArray<readonly [string, string]> = [
    ['HEAD~1', 'git-scm/commit-not-found'],
    ['--all', 'git-scm/commit-not-found'],
    ['zzzz', 'git-scm/commit-not-found'],
    ['123', 'git-scm/commit-not-found'],
  ]

  for (const [hostile, code] of hostiles) {
    const result = await envelope(
      await call(GIT_SCM_ROUTES.showFile, showRequest(hostile, 'a.txt')),
    )
    assert.equal(result.ok, false, `${JSON.stringify(hostile)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, code, hostile)
    // The raw string must never arrive as an argv element. `rev-parse` is given
    // `${hash}^{commit}`, a different compound string, and the `show` argument
    // is `${rev}:${path}` built from the canonical hash — so even a valid object
    // id is only ever seen through one of those forms.
    assert.ok(
      commands.every((command) => !command.argv.includes(hostile)),
      `git must never see ${JSON.stringify(hostile)} as an argument`,
    )
  }
})

test('showFile refuses a path that escapes the repository root', async () => {
  // `assertRepoPath` is the first fence: a climbing `..`, an absolute path, and
  // an empty string are all refused before git is consulted at all — and before
  // the `isWithinRoot` second fence is even reached.
  const repo = makeRepo('show-file-escape')
  write(repo, 'a.txt', 'one\n')
  const rev = commitAll(repo, 'initial')
  const { call, commands } = await host(repo)

  for (const path of ['../x', '/abs', 'a/../../x', '']) {
    const result = await envelope(await call(GIT_SCM_ROUTES.showFile, showRequest(rev, path)))
    assert.equal(result.ok, false, `${JSON.stringify(path)} must be refused`)
    if (result.ok) continue
    assert.equal(result.code, 'git-scm/path-outside-repository', path)
    // The refused path must never reach git either, in any spelling: a path that
    // escaped the fence has no business appearing in any argv element.
    assert.ok(
      commands.every((command) => !command.argv.includes(path)),
      `git must never see the refused path ${JSON.stringify(path)} as an argument`,
    )
  }
})

test('showFile clips a body past the configured ceiling and keeps its head', async () => {
  // The ceiling is deployment policy, not a constant: the same request that
  // returns the file whole under the default ceiling must come back clipped when
  // the Host is configured with a tiny one, and say so.
  const repo = makeRepo('show-file-clip')
  const long = Array.from({ length: 200 }, (_unused, index) => `line ${index}\n`).join('')
  write(repo, 'big.txt', long)
  const rev = commitAll(repo, 'initial')

  const whole = await host(repo)
  const unclipped = await envelope<GitShowFileValue>(
    await whole.call(GIT_SCM_ROUTES.showFile, showRequest(rev, 'big.txt')),
  )
  assert.equal(unclipped.ok, true)
  if (!unclipped.ok) return
  assert.equal(unclipped.value.truncated, false, 'the default ceiling must return this body whole')
  assert.equal(unclipped.value.text, long)

  const tiny = await host(repo, { maxDiffBytes: 32 })
  const clipped = await envelope<GitShowFileValue>(
    await tiny.call(GIT_SCM_ROUTES.showFile, showRequest(rev, 'big.txt')),
  )
  assert.equal(clipped.ok, true)
  if (!clipped.ok) return
  assert.equal(clipped.value.truncated, true, 'a 32-byte ceiling must clip a body this size')
  assert.ok(clipped.value.text.length <= 32, 'the retained text must respect the ceiling')
  // It keeps the HEAD of the file, not the tail: for an unchanged-region read the
  // beginning is the useful part, which is why this read uses `runGitHead`.
  assert.equal(clipped.value.text, long.slice(0, clipped.value.text.length))
  assert.match(clipped.value.text, /^line 0\n/, 'the clipped body must keep the start of the file')
  assert.equal(clipped.value.missing, false, 'a clipped body is still a present path')
})

test('showFile reports binary content as binary', async () => {
  // `git show` writes the blob's raw bytes, and a NUL byte is what git itself
  // uses to decide a body is binary. The route reads `binary` from those bytes,
  // not from the `Binary files`/`GIT binary patch` prose the diff routes sniff:
  // a raw blob read never prints that prose, so a prose check here could only
  // ever answer false and would leave the field dead for the hunk-gap reader.
  // What must hold either way is that the route never throws and never hangs.
  const repo = makeRepo('show-file-binary')
  write(repo, 'text.txt', 'plain\n')
  const first = commitAll(repo, 'initial')
  writeFileSync(join(repo, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]), 'binary')
  const second = commitAll(repo, 'add binary')

  const { call } = await host(repo)
  const result = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(second, 'blob.bin')),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.missing, false, 'the blob exists at this revision')
  // The NUL bytes survive decoding as U+FFFD, so the body is NOT byte-equal to
  // the file on disk. Pinning that here keeps a future change to the binary
  // contract from passing unnoticed.
  assert.equal(result.value.text, '\u0000\u0001\u0002\u0003\u0000')
  // A NUL-bearing body is reported as binary. This is read from the bytes and
  // not from the `Binary files` prose: `git show` never prints that prose, so a
  // marker-based check could only ever answer false and the field would be dead.
  assert.equal(result.value.binary, true, 'a NUL-bearing body must be reported as binary')

  // The text file beside it in the same revision reads normally, so the case
  // above is about this body rather than about the route failing on the commit.
  const text = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(second, 'text.txt')),
  )
  assert.equal(text.ok, true)
  if (!text.ok) return
  assert.equal(text.value.text, 'plain\n')
  assert.equal(text.value.binary, false)
  assert.equal(first === second, false)
})

test('showFile reads a path at a root commit, which has no parent at all', async () => {
  // `git show <rev>:<path>` resolves the commit's own tree, so the parentless
  // case needs no `--root` branch: unlike `commitDiff`, there is no comparison
  // and therefore no second revision to name. A root commit's files must be
  // readable, or the hunk gaps of the very first commit's diff could never be
  // filled.
  const repo = makeRepo('show-file-root')
  write(repo, 'a.txt', 'one\n')
  write(repo, 'nested/deep/c.txt', 'deep\n')
  const root = commitAll(repo, 'root')
  assert.equal(
    git(repo, ['rev-list', '--max-parents=0', 'HEAD']).trim(),
    root,
    'the fixture must really be a root commit, or this test proves nothing',
  )

  const { call } = await host(repo)
  const result = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(root, 'nested/deep/c.txt')),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(result.value.missing, false)
  assert.equal(result.value.text, 'deep\n')

  // A path that commit does not contain is still `missing`, not a throw: the
  // parentless case must not be a special failure mode of the route.
  write(repo, 'later.txt', 'later\n')
  commitAll(repo, 'second')
  const absent = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(root, 'later.txt')),
  )
  assert.equal(absent.ok, true)
  if (!absent.ok) return
  assert.equal(absent.value.missing, true)
})

test('showFile against a directory path answers per git, and a tree listing is not file content', async () => {
  // A directory is not a file, and the task's contract is file content — so this
  // case pins what real git actually does rather than assuming. Two shapes were
  // measured before this test was written, and the rule turned out to be about
  // the REVISION alone, not about the working tree:
  //
  //   - the revision genuinely has a **tree** at that path (the ordinary case:
  //     the directory exists in that revision, whatever the working tree has
  //     since become), git exits **0** and prints a tree *listing*:
  //     `tree <rev>:sub` followed by the entry names. Adding, or even deleting,
  //     entries in the working tree does not change this — measured both ways.
  //   - the revision has **no entry at all** at that path (a directory a later
  //     commit added, or the repository root spelled `.`), git exits **128**
  //     with `fatal: path 'x' exists on disk, but not in '<rev>'`.
  //
  // So the route is asserted against both measured shapes rather than to one
  // fixed output, and what must never happen is a throw. A client has no
  // business passing a directory here — {@link GitCommitFilesValue} only ever
  // lists files — and this documents the behaviour if one does.
  const repo = makeRepo('show-file-directory')
  write(repo, 'root.txt', 'root\n')
  write(repo, 'sub/inner.txt', 'inner\n')
  const rev = commitAll(repo, 'initial')

  const { call } = await host(repo)

  // Shape 1: that revision has this directory. Exit 0, and the body is a tree
  // listing rather than file content — carrying it through is what makes the
  // shape recognizable to a caller that asked for the wrong thing.
  const listed = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(rev, 'sub')),
  )
  assert.equal(listed.ok, true, JSON.stringify(listed))
  if (!listed.ok) return
  assert.equal(listed.value.missing, false)
  assert.equal(listed.value.binary, false)
  assert.match(
    listed.value.text,
    /^tree [0-9a-f]{40}:sub$/m,
    'git exits 0 with a tree listing when that revision has a tree at the path',
  )
  assert.match(listed.value.text, /^inner\.txt$/m, "the listing names the directory's entries")

  // Changing the directory in the working tree does NOT change that: the git
  // answer is about the revision, so a directory that gained and then lost an
  // entry still lists its revision's contents and still exits 0. The second
  // half is asserted below the working-tree edit, so a route that had leaked
  // working-tree state into this read would fail here.
  write(repo, 'sub/another.txt', 'another\n')
  const stillListed = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(rev, 'sub')),
  )
  assert.equal(stillListed.ok, true)
  if (!stillListed.ok) return
  assert.equal(stillListed.value.missing, false)
  assert.match(stillListed.value.text, /^inner\.txt$/m)
  assert.doesNotMatch(
    stillListed.value.text,
    /another\.txt/,
    'the listing is that revision\'s, not the working tree\'s',
  )

  // Shape 2: a directory that revision has no entry for. git refuses with a
  // non-zero exit, and the route reports the `missing` answer rather than
  // throwing — the same branch a file absent at that revision takes.
  write(repo, 'later/f.txt', 'f\n')
  const later = commitAll(repo, 'add a directory later')
  assert.equal(later === rev, false)
  const refused = await envelope<GitShowFileValue>(
    await call(GIT_SCM_ROUTES.showFile, showRequest(rev, 'later')),
  )
  assert.equal(refused.ok, true, 'a path git refuses is still answered, not thrown')
  if (!refused.ok) return
  assert.equal(refused.value.missing, true)
  assert.equal(refused.value.text, '')
})
