import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { Config, apply } from '#lib/index.js'
import {
  GIT_SCM_ROUTES as routes,
  type GitCommitIdentity,
  type GitIdentityDefaultValue,
  type GitIdentityLibrary,
  type GitIdentityValue,
  type GitInitWithIdentityValue,
} from '#lib/shared/index.js'
import { cleanup, envelope, git, makeContext, makeRepo, makeSubprocess, tempDir, write } from './helpers.js'

after(cleanup)

const author = { name: '李雷 — Docs Team', email: 'docs@example.invalid' }
const original = { name: 'Test Global', email: 'global@example.invalid' }
const configure = { action: 'read', sessionId: 'one' }
const repoRequest = { sessionId: 'one', repoId: '.' }

/** Emulate the DSH editor's raw config transform and the Loader's volatile read. */
function profile() {
  let raw: Record<string, unknown> = { deadlineMs: 15_000 }
  let queued = Promise.resolve()
  const entry = {}
  const editor = {
    edit(target: object, change: (config: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
      assert.equal(target, entry)
      const next = queued.then(() => {
        const value = change(structuredClone(raw))
        Config(value) // The actual shipped schema must accept the config the editor would persist.
        raw = value
      })
      queued = next.catch(() => {})
      return next
    },
  }
  return { entry, editor, raw: () => raw }
}

function rig(dirs: Record<string, string>, saved?: ReturnType<typeof profile>, failEmail = () => false) {
  const globalFolder = tempDir('identity-config')
  const configFile = join(globalFolder, 'gitconfig')
  const globalConfig = '[user]\n  name = Test Global\n  email = global@example.invalid\n'
  write(globalFolder, 'gitconfig', globalConfig)
  const { provider, commands } = makeSubprocess()
  const context = makeContext({ cwdForSession: (sessionId) => dirs[sessionId], subprocess: {
    ...provider,
    spawn(spec: Parameters<typeof provider.spawn>[0]) {
      if (spec.argv[1] === 'config' && spec.argv.includes('user.email') && failEmail()) throw new Error('fake config failure')
      return provider.spawn({ ...spec, env: {
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: configFile, GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: undefined,
        GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
        ...spec.env,
      } })
    },
  } })
  if (saved !== undefined) {
    const view = context.ctx as unknown as { get(name: string): unknown }
    const previous = view.get.bind(view)
    Object.assign(context.ctx, { fiber: { entry: saved.entry }, get: (name: string) => name === 'configEditor' ? saved.editor : previous(name) })
  }
  apply(context.ctx, {
    ...Config(saved?.raw()),
    ...(saved === undefined ? {} : { commitIdentities: { get: () => Config(saved.raw()).commitIdentities.get() } }),
  })
  const call = async <Value = unknown>(path: string, input: unknown) => envelope<Value>(await context.call(path, input))
  const ok = async <Value = unknown>(path: string, input: unknown): Promise<Value> => {
    const result = await call<Value>(path, input)
    assert.ok(result.ok, JSON.stringify(result))
    return result.value
  }
  return { ok, call, commands, assertGlobalUnchanged: () => assert.equal(readFileSync(configFile, 'utf8'), globalConfig) }
}

const local = (cwd: string): GitCommitIdentity => ({
  name: git(cwd, ['config', '--local', '--get', 'user.name']).trim(),
  email: git(cwd, ['config', '--local', '--get', 'user.email']).trim(),
})

const stage = (cwd: string, text: string): void => {
  write(cwd, 'content.txt', text)
  git(cwd, ['add', '--', 'content.txt'])
}

test('initialization previews the Git default then saves only the confirmed local identity', async () => {
  const dir = tempDir('identity-init')
  const host = rig({ one: dir }, profile())
  const before = await host.ok<GitIdentityValue>(routes.identity, configure)
  assert.deepEqual(before.defaultIdentity, original)
  assert.equal(existsSync(join(dir, '.git')), false)
  const initialized = await host.ok<GitInitWithIdentityValue>(routes.initWithIdentity, { sessionId: 'one', identity: author })
  assert.equal(initialized.identitySaved, true)
  assert.equal(initialized.repositories[0]?.unborn, true)
  assert.deepEqual(local(dir), author)
  const after = await host.ok<GitIdentityValue>(routes.identity, { ...configure, ...repoRequest })
  assert.deepEqual(after.defaultIdentity, author)
  assert.deepEqual(after.profiles, [], 'confirming initialization does not add a saved identity')
  host.assertGlobalUnchanged()
  const output = await host.ok(routes.output, repoRequest)
  assert.ok(!JSON.stringify(output).includes(author.email), 'config values must not appear in diagnostics')
})

test('a partial default write preserves the new repo and retries without running git init again', async () => {
  const dir = tempDir('identity-partial')
  let failEmail = true
  const host = rig({ one: dir }, undefined, () => failEmail)
  const initialized = await host.ok<GitInitWithIdentityValue>(routes.initWithIdentity, { sessionId: 'one', identity: author })
  assert.equal(initialized.identitySaved, false)
  assert.equal(initialized.repositories[0]?.repoId, '.')
  assert.equal(git(dir, ['config', '--local', 'user.name']).trim(), author.name)
  failEmail = false
  const retry = await host.ok<GitIdentityDefaultValue>(routes.identity, { ...repoRequest, action: 'set-default', identity: author })
  assert.deepEqual(retry, { identitySaved: true, defaultIdentity: author })
  assert.deepEqual(local(dir), author)
  assert.equal(host.commands.filter(({ argv }) => argv[1] === 'init').length, 1)
  host.assertGlobalUnchanged()
})

test('two sessions cannot both initialize the same worktree or overwrite its confirmed default', async () => {
  const dir = tempDir('identity-init-race')
  const host = rig({ one: dir, two: dir })
  const [one, two] = await Promise.all([
    host.call(routes.initWithIdentity, { sessionId: 'one', identity: author }),
    host.call(routes.initWithIdentity, { sessionId: 'two', identity: original }),
  ])
  assert.ok(one.ok !== two.ok)
  const loser = one.ok ? two : one
  assert.ok(!loser.ok)
  assert.equal(loser.code, 'git-scm/init-refused')
  assert.deepEqual(local(dir), one.ok ? author : original)
})

test('a saved identity is used for both Git fields exactly once, without persisting to the repository', async () => {
  const one = makeRepo('identity-commit')
  const two = makeRepo('identity-second-repo')
  // A dedicated config value would defeat a mere user.name override.
  git(one, ['config', 'author.name', 'Repository Author'])
  git(one, ['config', 'committer.name', 'Repository Committer'])
  const saved = profile()
  const host = rig({ one, two }, saved)
  const before = await host.ok<GitIdentityValue>(routes.identity, configure)
  const library = await host.ok<GitIdentityLibrary>(routes.identity, { sessionId: 'one', action: 'add', revision: before.revision, identity: author })
  const entry = library.profiles[0]
  assert.ok(entry)
  assert.equal(saved.raw()['deadlineMs'], 15_000, 'preserve other profile settings')
  // Restart the plugin. A different Session and repository see the same saved config.
  const nextHost = rig({ one, two }, saved)
  const shared = await nextHost.ok<GitIdentityValue>(routes.identity, { ...configure, sessionId: 'two', repoId: '.' })
  assert.deepEqual(shared.profiles, library.profiles)
  assert.equal(shared.revision, library.revision)

  stage(one, 'one\n')
  await nextHost.ok(routes.commitWithIdentity, { ...repoRequest, message: 'selected', libraryRevision: library.revision, identityId: entry.id })
  const fields = ['log', '-1', '--format=%an|%ae|%cn|%ce']
  const selectedFields = [author.name, author.email, author.name, author.email].join('|')
  assert.equal(git(one, fields).trim(), selectedFields)
  const first = git(one, ['rev-parse', 'HEAD']).trim()
  assert.deepEqual(local(one), { name: 'DSH Test', email: 'test@example.invalid' })
  stage(one, 'two\n')
  await nextHost.ok(routes.commit, { ...repoRequest, message: 'use default' })
  assert.equal(git(one, fields).trim(), 'Repository Author|test@example.invalid|Repository Committer|test@example.invalid')
  assert.equal(git(one, ['rev-parse', 'HEAD^']).trim(), first, 'prior commit was not rewritten')
  assert.equal(git(one, [...fields, first]).trim(), selectedFields)
  nextHost.assertGlobalUnchanged()
})

test('library edits detect conflicts and prevent commits under changed or removed identities', async () => {
  const dir = makeRepo('identity-stale')
  const host = rig({ one: dir, two: dir }, profile())
  const { revision } = await host.ok<GitIdentityValue>(routes.identity, configure)
  const add = await host.ok<GitIdentityLibrary>(routes.identity, { sessionId: 'one', action: 'add', revision, identity: author })
  const id = add.profiles[0]?.id
  assert.ok(id)
  const updates = await Promise.all(['one', 'two'].map((sessionId) =>
    host.call<GitIdentityLibrary>(routes.identity, { sessionId, action: 'update', revision: add.revision, id, identity: { ...author, name: sessionId } })))
  const winner = updates.find((result) => result.ok)
  const loser = updates.find((result) => !result.ok)
  assert.ok(winner?.ok && loser !== undefined && !loser.ok)
  assert.equal(loser.code, 'git-scm/identity-conflict')
  assert.equal(winner.value.profiles[0]?.id, id)
  stage(dir, 'uncommitted\n')
  const commit = { ...repoRequest, message: 'do not commit', identityId: id }
  const edited = await host.call(routes.commitWithIdentity, { ...commit, libraryRevision: add.revision })
  assert.ok(!edited.ok)
  assert.equal(edited.code, 'git-scm/identity-conflict')
  const deleted = await host.ok<GitIdentityLibrary>(routes.identity, { sessionId: 'one', action: 'delete', id, revision: winner.value.revision })
  const removed = await host.call(routes.commitWithIdentity, { ...commit, libraryRevision: deleted.revision })
  assert.ok(!removed.ok)
  assert.equal(removed.code, 'git-scm/identity-conflict')
  assert.equal(host.commands.some(({ argv }) => argv[1] === 'commit'), false)
  assert.equal(git(dir, ['diff', '--cached', '--name-only']).trim(), 'content.txt')
})

test('invalid identities, unknown sessions and read-only profiles do not write', async () => {
  const dir = tempDir('identity-invalid')
  const host = rig({ one: dir })
  const before = await host.ok<GitIdentityValue>(routes.identity, configure)
  assert.equal(before.canManage, false)
  const badInit = await host.call(routes.initWithIdentity, { sessionId: 'one', identity: { ...author, email: 'a@example.invalid\n' } })
  assert.ok(!badInit.ok)
  assert.equal(badInit.code, 'git-scm/identity-invalid')
  const noSession = await host.call(routes.identity, { ...configure, sessionId: 'unknown' })
  assert.ok(!noSession.ok)
  assert.equal(noSession.code, 'git-scm/session-unavailable')
  const noEditor = await host.call(routes.identity, { sessionId: 'one', action: 'add', revision: before.revision, identity: author })
  assert.ok(!noEditor.ok)
  assert.equal(noEditor.code, 'git-scm/identity-unavailable')
  assert.equal(existsSync(join(dir, '.git')), false)
  host.assertGlobalUnchanged()
})
