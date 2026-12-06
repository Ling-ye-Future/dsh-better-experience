import { execFile } from 'node:child_process';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isSensitiveBasename, resolveRealWorkspacePath } from '@local/dsh-better-shared/host';

const execFileAsync = promisify(execFile);

function gitExecEnv() {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
}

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

/**
 * Strictly confine file access inside workspace `cwd`, blocking `..` traversal,
 * symlink escapes outside `cwd`, and sensitive credential files (checked both
 * before and after symlink resolution).
 */
export async function resolveSafeWorkspacePath(cwd, rawRelPath = '.') {
  return resolveRealWorkspacePath(cwd, rawRelPath, { rejectSensitive: true });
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

const TAIL_LOG_MAX_BYTES = 65_536;

export async function tailExperimentLog(cwd, { path: relPath, tailLines = 60 } = {}) {
  const resolved = await resolveSafeWorkspacePath(cwd, relPath);
  if (!resolved.ok) return { ok: false, kind: 'tail_log', error: resolved.error, path: toPosixRelPath(relPath) };

  let fh = null;
  try {
    fh = await open(resolved.absPath, 'r');
    const info = await fh.stat();
    if (!info.isFile()) return { ok: false, kind: 'tail_log', error: 'not-a-file', path: resolved.relPosix };
    const readLen = Math.min(info.size, TAIL_LOG_MAX_BYTES);
    const position = Math.max(0, info.size - TAIL_LOG_MAX_BYTES);
    let text = '';
    if (readLen > 0) {
      const buf = Buffer.allocUnsafe(readLen);
      let offset = 0;
      while (offset < readLen) {
        const { bytesRead } = await fh.read(buf, offset, readLen - offset, position + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      text = buf.subarray(0, offset).toString('utf8');
    }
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
    if (err && typeof err === 'object' && err.code === 'EISDIR') {
      return { ok: false, kind: 'tail_log', error: 'not-a-file', path: resolved.relPosix };
    }
    return {
      ok: false,
      kind: 'tail_log',
      path: resolved.relPosix,
      error: err instanceof Error ? err.message : 'tail-failed',
    };
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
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
  const env = gitExecEnv();
  try {
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd,
      env,
      windowsHide: true,
      timeout: 5000,
    });
    const changedPaths = statusOut
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => toPosixRelPath(line.slice(3).trim().replace(/^"(.*)"$/, '$1')))
      .filter(Boolean);

    let safeFilter = [];
    if (Array.isArray(targetPaths) && targetPaths.length > 0) {
      const rawPaths = targetPaths.filter(p => typeof p === 'string' && p.trim());
      if (rawPaths.length > 0) {
        const resolvedList = await Promise.all(rawPaths.map(p => resolveSafeWorkspacePath(cwd, p)));
        const validResolved = resolvedList.filter(r => r.ok);
        if (validResolved.length === 0) {
          const firstErr = resolvedList.find(r => !r.ok)?.error || 'invalid-target-paths';
          return { ok: false, kind: 'git_diff', changedPaths: [], error: firstErr };
        }
        safeFilter = [...new Set(validResolved.map(r => r.relPosix).filter(p => p && p !== '.'))];
      }
    }
    const diffArgs = ['diff', 'HEAD', '--', ...safeFilter];
    let patchOut = '';
    try {
      const res = await execFileAsync('git', diffArgs, {
        cwd,
        env,
        windowsHide: true,
        timeout: 6000,
        maxBuffer: 1024 * 1024,
      });
      patchOut = res.stdout;
    } catch {
      const fallback = await execFileAsync('git', ['diff', '--', ...safeFilter], {
        cwd,
        env,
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

export async function inspectFileStat(cwd, { path: relPath = '.' } = {}) {
  const resolved = await resolveSafeWorkspacePath(cwd, relPath);
  if (!resolved.ok) return { ok: false, kind: 'file_stat', error: resolved.error, path: toPosixRelPath(relPath) };

  try {
    const info = await stat(resolved.absPath);
    const ageSeconds = Math.max(0, Math.round((Date.now() - info.mtimeMs) / 1000));
    const kindLabel = info.isDirectory() ? 'directory' : 'file';
    return {
      ok: true,
      kind: 'file_stat',
      path: resolved.relPosix,
      exists: true,
      summary: `stat ${resolved.relPosix} (${kindLabel}, ${info.size}B, ${ageSeconds}s ago)`,
      content: [
        `exists: true`,
        `type: ${kindLabel}`,
        `sizeBytes: ${info.size}`,
        `mtimeIso: ${new Date(info.mtimeMs).toISOString()}`,
        `ageSeconds: ${ageSeconds}`,
      ].join('\n'),
    };
  } catch {
    return {
      ok: true,
      kind: 'file_stat',
      path: resolved.relPosix,
      exists: false,
      summary: `stat ${resolved.relPosix} (missing)`,
      content: `exists: false\npath: ${resolved.relPosix}`,
    };
  }
}

export async function inspectGitLog(cwd, { limit = 8 } = {}) {
  if (!cwd) return { ok: false, kind: 'git_log', error: 'missing-cwd' };
  const n = Math.max(1, Math.min(20, Number(limit) || 8));
  try {
    const { stdout } = await execFileAsync('git', ['log', '-n', String(n), '--oneline', '--decorate'], {
      cwd,
      env: gitExecEnv(),
      windowsHide: true,
      timeout: 5000,
    });
    return {
      ok: true,
      kind: 'git_log',
      summary: `git log (last ${n} commits)`,
      content: stdout.trim().slice(0, MAX_SNIPPET_CHARS) || '(no commits)',
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'git_log',
      error: err instanceof Error ? err.message : 'git-log-unavailable',
    };
  }
}

const DEFAULT_PROCESS_RE = /(?:python|node|java|cargo|go|rustc|pytest|torch|bash|pwsh|powershell|dotnet|gcc|clang|make|cmake)/i;

function parseCsvRow(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/**
 * Extract only safe process metadata (PID, executable name, status) so full
 * command-line arguments, tokens, or environment secrets are never exposed.
 */
export function parseSafeProcessRows(stdout = '', isWin = process.platform === 'win32') {
  const rows = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (isWin) {
      const cols = parseCsvRow(line);
      const rawName = cols[0] || '';
      const pid = (cols[1] || '').replace(/[^\d]/g, '');
      if (!rawName || !pid) continue;
      const safeName = path.win32.basename(rawName.split(/\s+/)[0]).slice(0, 80);
      rows.push({ pid, name: safeName, status: 'running' });
    } else {
      const match = /^(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const [, pid, statCode, _etime, rawComm] = match;
      const firstToken = rawComm.trim().split(/\s+/)[0] || '';
      const safeName = path.posix.basename(firstToken).slice(0, 80);
      if (!safeName) continue;
      rows.push({ pid, name: safeName, status: statCode.slice(0, 16) });
    }
  }
  return rows;
}

export async function inspectProcessList({ filter = '' } = {}) {
  const rawFilter = typeof filter === 'string' ? filter : String(filter ?? '');
  if (rawFilter.includes('\0') || /[\r\n]/.test(rawFilter)) {
    return { ok: false, kind: 'process_list', error: 'invalid-process-filter' };
  }
  const trimmedFilter = rawFilter.trim();
  const needle = trimmedFilter.replace(/[^a-zA-Z0-9._\- ]+/g, '').trim().toLowerCase().slice(0, 64);
  if (trimmedFilter && !needle) {
    return { ok: false, kind: 'process_list', error: 'invalid-process-filter' };
  }

  const isWin = process.platform === 'win32';
  try {
    const { stdout } = isWin
      ? await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 })
      : await execFileAsync('ps', ['-eo', 'pid=,stat=,etime=,comm='], { timeout: 5000, maxBuffer: 1024 * 1024 });

    const matched = parseSafeProcessRows(stdout, isWin)
      .filter(row => (needle ? row.name.toLowerCase().includes(needle) : DEFAULT_PROCESS_RE.test(row.name)))
      .slice(0, 35)
      .map(row => `pid=${row.pid} name=${row.name} status=${row.status}`);

    return {
      ok: true,
      kind: 'process_list',
      summary: `process_list (${matched.length} matching processes)`,
      content: matched.join('\n') || '(no matching active task processes)',
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'process_list',
      error: err instanceof Error ? err.message : 'process-list-unavailable',
    };
  }
}

export async function inspectGpuStatus() {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader'],
      { windowsHide: true, timeout: 5000 },
    );
    return {
      ok: true,
      kind: 'gpu_status',
      summary: 'gpu_status (nvidia-smi)',
      content: stdout.trim().slice(0, MAX_SNIPPET_CHARS) || '(no gpu rows)',
    };
  } catch {
    return {
      ok: true,
      kind: 'gpu_status',
      summary: 'gpu_status (unavailable)',
      content: '(nvidia-smi not available on this host)',
    };
  }
}

export function summarizeMainSessionEvents(events = []) {
  if (!Array.isArray(events) || events.length === 0) {
    return {
      isTurnActive: false,
      turnCount: 0,
      lastEndReason: 'idle',
      recentTools: [],
      summaryText: '',
      latestAssistantReply: '',
    };
  }
  let lastStartIdx = -1;
  let lastEndIdx = -1;
  let turnCount = 0;
  let lastEndReason = 'idle';
  const recentTools = [];
  let latestUserText = '';
  let latestAssistantFull = '';

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev.type !== 'string') continue;
    if (ev.type === 'turn/start') {
      lastStartIdx = i;
      turnCount += 1;
    } else if (ev.type === 'turn/end') {
      lastEndIdx = i;
      lastEndReason = ev.data?.reason?.kind || 'normal';
    } else if (ev.type === 'tool/call') {
      const name = ev.data?.name || ev.data?.toolName || 'tool';
      const target = ev.data?.args?.path || ev.data?.args?.file || ev.data?.args?.FilePath || '';
      recentTools.push(target ? `${name}(${toPosixRelPath(target)})` : String(name));
    } else if (ev.type === 'message/append' || ev.type === 'response/message') {
      const msg = ev.data?.message ?? ev.data;
      if (Array.isArray(msg?.content)) {
        const rawTxt = msg.content
          .map(c => (typeof c?.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
          .trim();
        if (!rawTxt) continue;
        if (msg.role === 'user') {
          latestUserText = rawTxt.replace(/\s+/g, ' ').slice(0, 400);
        } else if (msg.role === 'assistant') {
          latestAssistantFull = rawTxt;
        }
      }
    }
  }

  const clippedAssistant = latestAssistantFull.length > 2400
    ? `${latestAssistantFull.slice(0, 600)}\n...(中间内容已省略)...\n${latestAssistantFull.slice(-1800)}`
    : latestAssistantFull;

  const isTurnActive = lastStartIdx > lastEndIdx;
  const lines = [
    `主对话状态: ${isTurnActive ? '正在执行回合中' : `空闲（最近回合结束原因: ${lastEndReason}）`} · 累计 ${turnCount} 轮`,
  ];
  if (latestUserText) {
    lines.push(`主对话最近用户输入: ${latestUserText}`);
  }
  if (recentTools.length > 0) {
    lines.push(`主对话最近工具调用: ${recentTools.slice(-5).join(', ')}`);
  }
  if (clippedAssistant) {
    lines.push(`主对话最新回复内容（含末尾下一步建议/安排）:\n${clippedAssistant}`);
  }
  return {
    isTurnActive,
    turnCount,
    lastEndReason,
    recentTools: recentTools.slice(-5),
    latestAssistantReply: clippedAssistant,
    summaryText: lines.join('\n'),
  };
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
    case 'git_log':
    case 'log':
      return inspectGitLog(cwd, spec);
    case 'file_stat':
    case 'stat':
      return inspectFileStat(cwd, spec);
    case 'process_list':
    case 'ps':
      return inspectProcessList(spec);
    case 'gpu_status':
    case 'gpu':
      return inspectGpuStatus();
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

export async function buildWorkspaceBrief(cwd, sessionEvents = []) {
  const sessionSummary = summarizeMainSessionEvents(sessionEvents);
  if (!cwd) return sessionSummary.summaryText;
  const [listing, gitState] = await Promise.all([
    listWorkspaceFiles(cwd, { dir: '.', maxEntries: 45 }),
    inspectGitDiff(cwd),
  ]);
  const parts = [];
  if (sessionSummary.summaryText) {
    parts.push(sessionSummary.summaryText);
  }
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
export function verifyEvidenceCitations(rawText = '', executedTraces = [], knownVerifiedPaths = [], { workspaceLabel = '' } = {}) {
  const allowedPaths = collectVerifiedPathsFromTraces(executedTraces, knownVerifiedPaths);
  const verifiedCitations = [];
  const unverifiedClaims = [];
  const wsPrefixLower = workspaceLabel ? `${String(workspaceLabel).trim().toLowerCase()}:` : '';

  const citationRegex = /\[\s*Verified\s*:\s*([^\]]+?)\s*\]/gi;
  const sanitizedText = String(rawText ?? '').replace(citationRegex, (_fullMatch, inner) => {
    const trimmed = String(inner).trim();
    const hashIdx = trimmed.indexOf('#');
    let rawFilePart = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
    const anchorPart = hashIdx === -1 ? '' : trimmed.slice(hashIdx);
    if (wsPrefixLower && rawFilePart.toLowerCase().startsWith(wsPrefixLower)) {
      rawFilePart = rawFilePart.slice(wsPrefixLower.length);
    }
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
      const canonical = workspaceLabel
        ? `${workspaceLabel}:${normFile}${anchorPart}`
        : `${normFile}${anchorPart}`;
      verifiedCitations.push({ ref: canonical, path: normFile, anchor: anchorPart, ...(workspaceLabel ? { workspaceLabel } : {}) });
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
