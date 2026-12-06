/**
 * High-signal pre-commit privacy & local-path scanner for staged unified diffs.
 *
 * Scans ONLY newly added (`+`) lines in `git diff --cached --unified=0` so
 * deleting secrets or editing untouched code never triggers false positives.
 * Findings report only `path:line: category` and never echo raw secret or path
 * text back over RPC or into logs.
 * @module @local/dsh-git-scm/host/privacy
 */

export type PrivacyFindingCategory =
  | 'possible embedded credential'
  | 'possible machine-specific absolute path'

export interface PrivacyFinding {
  readonly path: string
  readonly line: number
  readonly category: PrivacyFindingCategory
}

const FIXTURE_ROOTS = new Set([
  'app', 'apps', 'outside', 'plugin', 'proj', 'project', 'repo', 'res',
  'secret', 'somewhere', 'temp', 'tmp', 'windows', 'work', 'workspace',
])
const FIXTURE_USERS = new Set(['alice', 'dev', 'me', 'user', '..', '.dsh-better-ssh'])
const FIXTURE_FILE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures)\//i

const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/
const KNOWN_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,}|sk-[A-Za-z0-9_-]{20,})\b/
const SECRET_ASSIGN_RE = /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret)\s*[:=]\s*['"]([A-Za-z0-9_\-./+=]{16,})['"]/i
const PLACEHOLDER_SECRET_RE = /(?:example|placeholder|dummy|sample|test|fake|mock|your[_-]|changeme|replace|xxxx|0000)/i

const DRIVE_PATH_RE = /\b[A-Z]:[\\/]+([\w. -]+)[\\/]+(?:([\w.-]+))?/gi
const HOME_PATH_RE = /(?:^|[^\w/])(\/(?:Users|home)\/([\w.-]+))(?=\/|['"\s]|$)/g

const MAX_FINDINGS_REPORTED = 20

function hasCredential(line: string): boolean {
  if (PRIVATE_KEY_RE.test(line) || KNOWN_TOKEN_RE.test(line)) return true
  const assign = SECRET_ASSIGN_RE.exec(line)
  if (assign && !PLACEHOLDER_SECRET_RE.test(assign[1] ?? '')) return true
  return false
}

function hasLocalMachinePath(filePath: string, line: string): boolean {
  const isFixture = FIXTURE_FILE_RE.test(filePath)
  const windowsHit = [...line.matchAll(DRIVE_PATH_RE)].some(([, root, user]) => {
    const dir = (root ?? '').trim().toLowerCase()
    return !isFixture || !(FIXTURE_ROOTS.has(dir) || (dir === 'users' && FIXTURE_USERS.has(user ?? '')))
  })
  if (windowsHit) return true
  return [...line.matchAll(HOME_PATH_RE)].some((match) => {
    if (isFixture && FIXTURE_USERS.has(match[2] ?? '')) return false
    return true
  })
}

function normalizeDiffPath(raw: string): string {
  const trimmed = raw.trim()
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed
  return unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted
}

/**
 * Scan the output of `git diff --cached --unified=0 --no-color` for possible
 * credentials or machine-specific local absolute paths in added lines.
 */
export function scanStagedDiffForPrivacy(diffText: string): readonly PrivacyFinding[] {
  if (!diffText) return []
  const findings: PrivacyFinding[] = []
  let currentFile = ''
  let currentLine = 0

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      currentFile = ''
      currentLine = 0
      continue
    }
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim()
      currentFile = target === '/dev/null' ? '' : normalizeDiffPath(target)
      continue
    }
    if (rawLine.startsWith('@@ ')) {
      const hunk = /\+(\d+)(?:,\d+)?/.exec(rawLine)
      currentLine = hunk ? Number(hunk[1]) : 0
      continue
    }
    if (!currentFile || !rawLine.startsWith('+') || rawLine.startsWith('+++')) continue

    const added = rawLine.slice(1)
    const lineNo = currentLine > 0 ? currentLine : 1
    currentLine += 1

    if (hasCredential(added)) {
      findings.push({ path: currentFile, line: lineNo, category: 'possible embedded credential' })
    }
    if (hasLocalMachinePath(currentFile, added)) {
      findings.push({ path: currentFile, line: lineNo, category: 'possible machine-specific absolute path' })
    }
  }
  return findings
}

/** Format sanitized `path:line: category` lines without echoing sensitive text. */
export function formatPrivacyFindings(findings: readonly PrivacyFinding[]): string {
  const shown = findings.slice(0, MAX_FINDINGS_REPORTED)
  const lines = shown.map((f) => `${f.path}:${String(f.line)}: ${f.category}`)
  const remaining = findings.length - shown.length
  if (remaining > 0) lines.push(`...and ${String(remaining)} more`)
  return lines.join('\n')
}
