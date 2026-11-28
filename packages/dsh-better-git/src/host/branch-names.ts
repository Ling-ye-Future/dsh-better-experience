/**
 * Stage-3 name validation: branch names, remote names, and clone targets.
 *
 * Every Stage-3 operation hands a caller-supplied *name* to git — a branch to
 * check out or delete, a remote to fetch, a folder to clone into. The fence is
 * the same one Stage 2 built for `branch` filters: a name is only ever passed
 * to git after it matches something the Host derived from the repository
 * itself, or after it passes git's own ref-name grammar for a name the user is
 * creating. A name is never spliced into a shell string — commands are argv
 * arrays — so the validation exists to stop option injection (`-` prefixed
 * values reaching git's option parser) and path escape, not shell escape.
 * @module @local/dsh-git-scm/host/branch-names
 */

import { isAbsolute } from 'node:path'

import { GitScmError } from './errors.js'

/**
 * Reject a name that git's option parser could read as an option or a revision
 * expression, before any repository-specific check runs.
 * @param name - the caller-supplied name.
 * @param field - the request field the name came from, for the error message.
 * @returns the name, unchanged, when it is acceptable.
 * @throws {GitScmError} `git-scm/invalid-request` for a name git must never see.
 */
export function assertSafeName(name: string, field: string): string {
  if (name === '' || name.length > 200) {
    throw new GitScmError('git-scm/invalid-request', `${field} must be a non-empty name of at most 200 characters`)
  }
  if (name.startsWith('-') || name.includes('--')) {
    throw new GitScmError('git-scm/invalid-request', `${field} must not begin with or contain "--"`)
  }
  // git check-ref-format --branch also rejects these; the ASCII control range
  // and the characters git names "forbidden" are checked here so a hostile
  // name is refused before git is ever spawned.
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new GitScmError('git-scm/invalid-request', `${field} must not contain control characters`)
  }
  if (/[ ~^:?*[\\]/.test(name)) {
    throw new GitScmError('git-scm/invalid-request', `${field} contains a character git ref names forbid`)
  }
  if (name.endsWith('.lock') || name.includes('..') || name.endsWith('.') || name.includes('@{')) {
    throw new GitScmError('git-scm/invalid-request', `${field} uses a sequence git ref names forbid`)
  }
  if (name.startsWith('/') || name.endsWith('/')) {
    throw new GitScmError('git-scm/invalid-request', `${field} must not begin or end with a slash`)
  }
  if (name.includes('//')) {
    throw new GitScmError('git-scm/invalid-request', `${field} must not contain consecutive slashes`)
  }
  return name
}

/**
 * Validate a clone target folder: one path segment, no traversal, no existing
 * directory. This is the fence that keeps clone inside the Session workspace —
 * the value is joined to the workspace root by the caller *after* this check,
 * and the joined path is checked with `isWithinRoot` again, so both layers
 * must fail for an escape to succeed.
 * @param folder - the caller-supplied folder name.
 * @returns the folder, unchanged, when it is a safe single segment.
 * @throws {GitScmError} `git-scm/clone-refused` for anything but a plain name.
 */
export function assertCloneFolder(folder: string): string {
  if (folder === '' || folder.length > 100) {
    throw new GitScmError('git-scm/clone-refused', 'the target folder must be a name of 1–100 characters')
  }
  if (folder === '.' || folder === '..') {
    throw new GitScmError('git-scm/clone-refused', 'the target folder must not be a relative dot segment')
  }
  if (/[/\\]/.test(folder)) {
    throw new GitScmError('git-scm/clone-refused', 'the target folder must be a single directory name')
  }
  if (/[\u0000-\u001f\u007f<>:"|?*]/.test(folder)) {
    throw new GitScmError('git-scm/clone-refused', 'the target folder contains a character not allowed in a directory name')
  }
  if (folder.startsWith('.') || folder.startsWith('-')) {
    throw new GitScmError('git-scm/clone-refused', 'the target folder must not begin with a dot or a dash')
  }
  return folder
}

/**
 * Validate a clone URL well enough to refuse the clearly wrong before git is
 * spawned. Git performs the real validation; this exists so the panel can show
 * a specific refusal instead of git's usage error.
 * @param url - the caller-supplied URL.
 * @returns the URL, unchanged, when it looks like a clone source.
 * @throws {GitScmError} `git-scm/clone-refused` for an empty or clearly non-URL value.
 */
export function assertCloneUrl(url: string): string {
  const trimmed = url.trim()
  if (trimmed === '' || trimmed.length > 2000) {
    throw new GitScmError('git-scm/clone-refused', 'the URL must be a non-empty remote URL')
  }
  // scp-like syntax (git@host:path), file paths (including Windows drive
  // letters and UNC shares), and the URL schemes git itself accepts are all
  // legitimate clone sources: a local path is how a bare repository on the
  // same machine is addressed.
  if (
    /^(https?|git|ssh|file):\/\//i.test(trimmed) ||
    /^[\w.-]+@[\w.-]+:/.test(trimmed) ||
    trimmed.includes('://') ||
    /^([A-Za-z]:)?[\\/]/.test(trimmed)
  ) {
    return trimmed
  }
  // A relative local path is also legal for git, but refusing it here keeps
  // the target unambiguous; a caller who means a local repository can send
  // the absolute path.
  throw new GitScmError('git-scm/clone-refused', 'the URL is not a remote URL git would recognize')
}

/** Validate a URL before persisting it as a destination for future Git commands. */
export function assertRemoteUrl(value: unknown): string {
  if (typeof value === 'string' && value.length <= 2000 && !/[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    const url = value.trim()
    if (isAbsolute(url)) return url

    // Git also accepts SCP-style SSH addresses. The path may start with '/',
    // but not with ':' or '//', which could denote a helper or URI scheme.
    if (/^(?:[\w.-]+@)?(?:[\w][\w.-]*|\[[\da-f:.]+\]):(?!:|\/\/)[^\s:?#]+$/i.test(url)) return url

    const match = /^(https?|ssh|git|file):\/\/([^/]*)/.exec(url)
    if (match !== null && !/[\s?#\\]/.test(url)) {
      const authority = match[2] ?? ''
      const at = authority.lastIndexOf('@')
      if (at === -1 || (match[1] === 'ssh' && at > 0 && !/[:@]/.test(authority.slice(0, at)))) {
        try {
          const parsed = new URL(url)
          if (match[1] === 'file' ? url[match[0].length] === '/' : parsed.hostname !== '' && authority !== '') return url
        } catch {
          // Do not echo a malformed URL: it may contain credentials.
        }
      }
    }
  }
  throw new GitScmError('git-scm/remote-url-invalid', 'use an HTTP(S), Git or SSH URL, a file URL, or an absolute path; URL passwords, queries and fragments are not accepted')
}
