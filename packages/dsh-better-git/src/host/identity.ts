import { createHash, randomUUID } from 'node:crypto'

import {
  GIT_IDENTITY_EMAIL_LIMIT,
  GIT_IDENTITY_LIMIT,
  GIT_IDENTITY_NAME_LIMIT,
  type GitCommitIdentity,
  type GitIdentityEdit,
  type GitSavedIdentity,
} from '../shared/index.js'
import { GitScmError } from './errors.js'

const invalidCharacters = /[<>\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u
const emailShape = /^[^\s@]+@[^\s@]+$/u
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u

export function assertCommitIdentity(value: unknown): GitCommitIdentity {
  const object = value as Partial<Record<keyof GitCommitIdentity, unknown>> | null | undefined
  const name = object?.name
  const email = object?.email
  if (typeof name !== 'string' || typeof email !== 'string' || invalidCharacters.test(name) || invalidCharacters.test(email)) {
    throw new GitScmError('git-scm/identity-invalid', 'a valid Git name and email are required')
  }
  const trimmed = { name: name.trim(), email: email.trim() }
  if (trimmed.name === '' || trimmed.name.length > GIT_IDENTITY_NAME_LIMIT ||
      trimmed.email.length > GIT_IDENTITY_EMAIL_LIMIT || !emailShape.test(trimmed.email)) {
    throw new GitScmError('git-scm/identity-invalid', 'a valid Git name and email are required')
  }
  return trimmed
}

export function assertIdentityId(value: unknown): string {
  if (typeof value === 'string' && uuid.test(value)) return value
  throw new GitScmError('git-scm/invalid-request', 'invalid identity ID')
}

export function assertIdentityRevision(value: unknown): string {
  if (typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)) return value
  throw new GitScmError('git-scm/invalid-request', 'invalid identity library revision')
}

/** Read the raw config (in the editor) or the current volatile value (in a route). */
export function readSavedIdentities(value: unknown): readonly GitSavedIdentity[] {
  if (value === undefined) return []
  try {
    if (!Array.isArray(value) || value.length > GIT_IDENTITY_LIMIT) throw new TypeError()
    const ids = new Set<string>()
    const profiles: GitSavedIdentity[] = []
    for (const entry of value as unknown[]) {
      const identity = assertCommitIdentity(entry)
      const id = assertIdentityId((entry as { id?: unknown }).id)
      if (ids.has(id) || profiles.some((profile) => sameIdentity(profile, identity))) throw new TypeError()
      ids.add(id)
      profiles.push({ id, ...identity })
    }
    return profiles
  } catch {
    throw new GitScmError('git-scm/identity-unavailable', 'the configured identity library is invalid')
  }
}

export function identityRevision(profiles: readonly GitSavedIdentity[]): string {
  return createHash('sha256').update(JSON.stringify(profiles)).digest('hex')
}

export function identityConflict(): GitScmError {
  return new GitScmError('git-scm/identity-conflict', 'the saved identities changed; reload and select again')
}

function sameIdentity(a: GitCommitIdentity, b: GitCommitIdentity): boolean {
  return a.name === b.name && a.email === b.email
}

export function editIdentityList(profiles: readonly GitSavedIdentity[], edit: GitIdentityEdit): readonly GitSavedIdentity[] {
  if (edit.action !== 'add' && !profiles.some((profile) => profile.id === edit.id)) throw identityConflict()
  if (edit.action === 'delete') return profiles.filter((profile) => profile.id !== edit.id)
  if (profiles.some((profile) => (edit.action === 'add' || profile.id !== edit.id) && sameIdentity(profile, edit.identity))) {
    throw new GitScmError('git-scm/identity-duplicate', 'this name and email are already saved')
  }
  if (edit.action === 'update') {
    return profiles.map((profile) => profile.id === edit.id ? { id: edit.id, ...edit.identity } : profile)
  }
  if (profiles.length >= GIT_IDENTITY_LIMIT) {
    throw new GitScmError('git-scm/identity-limit', 'the identity library is full')
  }
  return [...profiles, { id: randomUUID(), ...edit.identity }]
}

export function parseGitAuthorIdentity(output: string): GitCommitIdentity | null {
  const match = /^(.+) <([^<>\r\n]+)> -?\d+ [+-]\d{4}\r?\n?$/u.exec(output)
  return match?.[1] !== undefined && match[2] !== undefined ? { name: match[1], email: match[2] } : null
}

export function gitCommitIdentityEnvironment(identity: GitCommitIdentity): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  }
}
