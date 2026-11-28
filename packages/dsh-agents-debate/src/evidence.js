import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.venv',
  'venv',
  'wandb',
  '.next',
  '.turbo',
]);

const SENSITIVE_FILE_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_(?:rsa|ed25519|ecdsa)/i,
  /credentials/i,
  /secret/i,
];

const TEXT_EXTENSIONS = new Set([
  '.py', '.ipynb', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
  '.md', '.tex', '.bib', '.txt', '.log', '.csv', '.tsv', '.jsonl',
  '.sh', '.bash', '.ps1', '.c', '.cpp', '.cc', '.h', '.hpp', '.cu', '.rs', '.go',
]);

const MAX_READ_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const MAX_SNIPPET_CHARS = 14_000;

export function toPosixRelPath(rawPath = '') {
  return String(rawPath)
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .trim();
}

function isSensitiveBasename(baseName) {
  return SENSITIVE_FILE_PATTERNS.some(re => re.test(baseName));
}

function isInsideRoot(rootResolved, targetResolved) {
  const rel = path.relative(rootResolved, targetResolved);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Strictly confine file access inside workspace `cwd`, blocking `..` traversal,
 * symlink escapes outside `cwd`, and sensitive credential files.
 */
export async function resolveSafeWorkspacePath(cwd, rawRelPath = '.') {
  if (!cwd || typeof cwd !== 'string') {
    return { ok: false, error: 'missing-workspace-cwd' };
  }
  const input = String(rawRelPath ?? '.').trim();
  if (!input || input.includes('\0')) {
    return { ok: false, error: 'invalid-path' };
  }
  if (path.isAbsolute(input) && !isInsideRoot(path.resolve(cwd), path.resolve(input))) {
    return { ok: false, error: 'outside-workspace-forbidden' };
  }

  const rootReal = await realpath(cwd).catch(() => path.resolve(cwd));
  const candidate = path.resolve(rootReal, input);
  if (!isInsideRoot(rootReal, candidate)) {
    return { ok: false, error: 'path-traversal-blocked' };
  }

  const baseName = path.basename(candidate);
  if (isSensitiveBasename(baseName)) {
    return { ok: false, error: 'sensitive-file-blocked' };
  }

  const targetReal = await realpath(candidate).catch(() => null);
  if (targetReal && !isInsideRoot(rootReal, targetReal)) {
    return { ok: false, error: 'symlink-escape-blocked' };
  }

  const effectiveTarget = targetReal || candidate;
  const relPosix = toPosixRelPath(path.relative(rootReal, effectiveTarget)) || '.';
  return {
    ok: true,
    rootReal,
    absPath: effectiveTarget,
    relPosix,
  };
}

export async function listWorkspaceFiles(cwd, { dir = '.', maxEntries = 60 } = {}) {
  const resolved = await resolveSafeWorkspacePath(cwd, dir);
  if (!resolved.ok) return { ok: false, kind: 'list', error: resolved.error };

  const out = [];
  async function walk(currentAbs, depth) {
    if (out.length >= maxEntries || depth > 3) return;
    let entries = [];
    try {
      entries = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxEntries) break;
      if (entry.name.startsWith('.git') || IGNORED_DIRS.has(entry.name)) continue;
      if (isSensitiveBasename(entry.name)) continue;
      const full = path.join(currentAbs, entry.name);
      const rel = toPosixRelPath(path.relative(resolved.rootReal, full));
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        if (depth < 2) await walk(full, depth + 1);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  }

  await walk(resolved.absPath, 0);
  return {
    ok: true,
    kind: 'list',
    path: resolved.relPosix,
    files: out,
    summary: `list ${resolved.relPosix} (${out.length} entries)`,
    content: out.join('\n') || '(empty directory)',
  };
}

export async function readWorkspaceLines(cwd, { path: relPath, startLine = 1, endLine = 120 } = {}) {
  const resolved = await resolveSafeWorkspacePath(cwd, relPath);
  if (!resolved.ok) return { ok: false, kind: 'read', error: resolved.error, path: toPosixRelPath(relPath) };

  try {
    const info = await stat(resolved.absPath);
    if (!info.isFile()) return { ok: false, kind: 'read', error: 'not-a-file', path: resolved.relPosix };
    if (info.size > MAX_READ_FILE_BYTES) {
      return { ok: false, kind: 'read', error: 'file-too-large', path: resolved.relPosix };
    }
    const raw = await readFile(resolved.absPath, 'utf8');
    if (raw.includes('\0')) {
      return { ok: false, kind: 'read', error: 'binary-file-skipped', path: resolved.relPosix };
    }
    const allLines = raw.split(/\r?\n/);
    const s = Math.max(1, Math.floor(Number(startLine) || 1));
    const e = Math.min(allLines.length, Math.max(s, Math.min(s + 159, Math.floor(Number(endLine) || (s + 119)))));
    const numbered = allLines
      .slice(s - 1, e)
      .map((line, idx) => `L${s + idx}: ${line}`)
      .join('\n')
      .slice(0, MAX_SNIPPET_CHARS);

    return {
      ok: true,
      kind: 'read',
      path: resolved.relPosix,
      startLine: s,
      endLine: e,
      totalLines: allLines.length,
      summary: `${resolved.relPosix}#L${s}-L${e}`,
      content: numbered,
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'read',
      path: resolved.relPosix,
      error: err instanceof Error ? err.message : 'read-failed',
    };
  }
}

export async function tailExperimentLog(cwd, { path: relPath, tailLines = 60 } = {}) {
  const resolved = await resolveSafeWorkspacePath(cwd, relPath);
  if (!resolved.ok) return { ok: false, kind: 'tail_log', error: resolved.error, path: toPosixRelPath(relPath) };

  try {
    const info = await stat(resolved.absPath);
    if (!info.isFile()) return { ok: false, kind: 'tail_log', error: 'not-a-file', path: resolved.relPosix };
    const buf = await readFile(resolved.absPath);
    const sliceStart = Math.max(0, buf.byteLength - 65_536);
    const text = buf.subarray(sliceStart).toString('utf8');
    if (text.includes('\0')) return { ok: false, kind: 'tail_log', error: 'binary-file', path: resolved.relPosix };
    const lines = text.split(/\r?\n/);
    const count = Math.max(5, Math.min(150, Number(tailLines) || 60));
    const startIdx = Math.max(0, lines.length - count);
    const tail = lines
      .slice(startIdx)
      .map((l, idx) => `L${startIdx + idx + 1}: ${l}`)
      .join('\n')
      .slice(0, MAX_SNIPPET_CHARS);
    return {
      ok: true,
      kind: 'tail_log',
      path: resolved.relPosix,
      summary: `tail ${resolved.relPosix} (last ${lines.length - startIdx} lines)`,
      content: tail,
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'tail_log',
      path: resolved.relPosix,
      error: err instanceof Error ? err.message : 'tail-failed',
    };
  }
}

export async function grepWorkspaceText(cwd, { pattern, subDir = '.', maxMatches = 25 } = {}) {
  const query = String(pattern ?? '').trim();
  if (!query) return { ok: false, kind: 'grep', error: 'empty-pattern' };
  const resolved = await resolveSafeWorkspacePath(cwd, subDir);
  if (!resolved.ok) return { ok: false, kind: 'grep', error: resolved.error };

  const needle = query.toLowerCase();
  const matches = [];
  const matchedPaths = new Set();
  let filesVisited = 0;

  async function scanDir(dirAbs, depth) {
    if (matches.length >= maxMatches || filesVisited >= 300 || depth > 5) return;
    let entries = [];
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= maxMatches || filesVisited >= 300) break;
      if (IGNORED_DIRS.has(entry.name) || isSensitiveBasename(entry.name)) continue;
      const full = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        await scanDir(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext && !TEXT_EXTENSIONS.has(ext)) continue;
        filesVisited += 1;
        try {
          const info = await stat(full);
          if (info.size > 512_000) continue;
          const text = await readFile(full, 'utf8');
          if (text.includes('\0')) continue;
          const rel = toPosixRelPath(path.relative(resolved.rootReal, full));
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
            if (lines[i].toLowerCase().includes(needle)) {
              matchedPaths.add(rel);
              matches.push(`${rel}#L${i + 1}: ${lines[i].trim().slice(0, 180)}`);
            }
          }
        } catch {
          // Ignore unreadable file.
        }
      }
    }
  }

  await scanDir(resolved.absPath, 0);
  return {
    ok: true,
    kind: 'grep',
    pattern: query,
    matchedPaths: [...matchedPaths],
    summary: `grep "${query}" (${matches.length} matches)`,
    content: matches.join('\n') || `(no matches for "${query}")`,
  };
}

export async function inspectGitDiff(cwd, { targetPaths = [] } = {}) {
  if (!cwd) return { ok: false, kind: 'git_diff', error: 'missing-cwd' };
  try {
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd,
      windowsHide: true,
      timeout: 5000,
    });
    const changedPaths = statusOut
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => toPosixRelPath(line.slice(3).trim().replace(/^"(.*)"$/, '$1')))
      .filter(Boolean);

    const safeFilter = Array.isArray(targetPaths)
      ? targetPaths.map(toPosixRelPath).filter(Boolean)
      : [];
    const diffArgs = ['diff', 'HEAD', '--', ...safeFilter];
    let patchOut = '';
    try {
      const res = await execFileAsync('git', diffArgs, {
        cwd,
        windowsHide: true,
        timeout: 6000,
        maxBuffer: 1024 * 1024,
      });
      patchOut = res.stdout;
    } catch {
      const fallback = await execFileAsync('git', ['diff', '--', ...safeFilter], {
        cwd,
        windowsHide: true,
        timeout: 6000,
        maxBuffer: 1024 * 1024,
      }).catch(() => ({ stdout: '' }));
      patchOut = fallback.stdout;
    }

    const clippedPatch = patchOut.slice(0, MAX_SNIPPET_CHARS);
    return {
      ok: true,
      kind: 'git_diff',
      changedPaths,
      summary: `git diff (${changedPaths.length} modified/untracked)`,
      content: [
        '### git status --porcelain',
        statusOut.trim() || '(clean working tree)',
        '',
        '### git diff preview',
        clippedPatch.trim() || '(no tracked textual diff)',
      ].join('\n'),
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'git_diff',
      changedPaths: [],
      error: err instanceof Error ? err.message : 'git-unavailable',
    };
  }
}

export async function executeEvidenceQuery(cwd, spec = {}) {
  if (!spec || typeof spec !== 'object') return { ok: false, error: 'invalid-query-spec' };
  const kind = String(spec.kind || '').toLowerCase();
  switch (kind) {
    case 'list':
      return listWorkspaceFiles(cwd, spec);
    case 'read':
      return readWorkspaceLines(cwd, spec);
    case 'tail_log':
    case 'tail':
      return tailExperimentLog(cwd, spec);
    case 'grep':
      return grepWorkspaceText(cwd, spec);
    case 'git_diff':
    case 'diff':
      return inspectGitDiff(cwd, spec);
    default:
      return { ok: false, kind, error: `unsupported-evidence-kind:${kind}` };
  }
}

export async function executeEvidenceBatch(cwd, queries = [], maxQueries = 3) {
  if (!cwd || !Array.isArray(queries) || queries.length === 0) {
    return { traces: [], formattedBlock: '' };
  }
  const bounded = queries.slice(0, maxQueries);
  const results = await Promise.all(bounded.map(q => executeEvidenceQuery(cwd, q)));
  const valid = results.filter(r => r && r.ok);
  const formattedBlock = valid
    .map((r, i) => `### [Evidence #${i + 1}] ${r.summary}\n\`\`\`text\n${r.content}\n\`\`\``)
    .join('\n\n');
  return {
    traces: valid,
    formattedBlock,
  };
}

export async function buildWorkspaceBrief(cwd) {
  if (!cwd) return '';
  const [listing, gitState] = await Promise.all([
    listWorkspaceFiles(cwd, { dir: '.', maxEntries: 45 }),
    inspectGitDiff(cwd),
  ]);
  const parts = [];
  if (listing.ok && listing.files.length > 0) {
    parts.push(`工作区文件概览 (${listing.files.length} 项):\n${listing.files.join(', ')}`);
  }
  if (gitState.ok && gitState.changedPaths.length > 0) {
    parts.push(`当前未提交改动文件 (${gitState.changedPaths.length}): ${gitState.changedPaths.slice(0, 15).join(', ')}`);
  }
  return parts.join('\n\n');
}

export function collectVerifiedPathsFromTraces(traces = [], extraKnownPaths = []) {
  const paths = new Set();
  for (const p of extraKnownPaths) {
    const norm = toPosixRelPath(p);
    if (norm) paths.add(norm);
  }
  for (const t of Array.isArray(traces) ? traces : []) {
    if (!t || !t.ok) continue;
    if (typeof t.path === 'string' && t.path !== '.') {
      paths.add(toPosixRelPath(t.path));
    }
    if (Array.isArray(t.matchedPaths)) {
      for (const mp of t.matchedPaths) paths.add(toPosixRelPath(mp));
    }
    if (Array.isArray(t.changedPaths)) {
      for (const cp of t.changedPaths) paths.add(toPosixRelPath(cp));
    }
  }
  return paths;
}

/**
 * Code-level anti-hallucination citation check:
 * Scans `[Verified: path#Lstart-Lend]` tags in LLM output and checks whether `path`
 * was actually read/grepped/diffed in `executedTraces` (or `knownVerifiedPaths`).
 * Any fabricated file reference is rewritten to `[Unverified-Claim: ...]`!
 */
export function verifyEvidenceCitations(rawText = '', executedTraces = [], knownVerifiedPaths = []) {
  const allowedPaths = collectVerifiedPathsFromTraces(executedTraces, knownVerifiedPaths);
  const verifiedCitations = [];
  const unverifiedClaims = [];

  const citationRegex = /\[\s*Verified\s*:\s*([^\]]+?)\s*\]/gi;
  const sanitizedText = String(rawText ?? '').replace(citationRegex, (_fullMatch, inner) => {
    const trimmed = String(inner).trim();
    const hashIdx = trimmed.indexOf('#');
    const rawFilePart = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
    const anchorPart = hashIdx === -1 ? '' : trimmed.slice(hashIdx);
    const normFile = toPosixRelPath(rawFilePart.split(/\s+/)[0]);

    let matched = allowedPaths.has(normFile);
    if (!matched && normFile) {
      // Allow unambiguous basename match only if exactly one allowed path ends with `/${normFile}`.
      const suffixMatches = [...allowedPaths].filter(p => p === normFile || p.endsWith(`/${normFile}`));
      if (suffixMatches.length === 1) {
        matched = true;
      }
    }

    if (matched && normFile) {
      const canonical = `${normFile}${anchorPart}`;
      verifiedCitations.push({ ref: canonical, path: normFile, anchor: anchorPart });
      return `[Verified: ${canonical}]`;
    }

    unverifiedClaims.push({ ref: trimmed, path: normFile });
    return `[Unverified-Claim: ${trimmed}]`;
  });

  return {
    sanitizedText,
    verifiedCitations,
    unverifiedClaims,
    newlyVerifiedPaths: [...allowedPaths],
  };
}
