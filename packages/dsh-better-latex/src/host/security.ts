import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  checkAdmission,
  readJsonBody,
  readService,
  readVolatile,
  resolveSessionCwd as resolveSharedSessionCwd,
  sendJson,
} from '@local/dsh-better-shared/host';

export {
  checkAdmission as checkHostAdmission,
  readJsonBody,
  readService,
  readVolatile,
  sendJson,
};

/**
 * Strictly resolve the workspace directory for a session via DSH host services.
 * Never accepts untrusted client-supplied `cwd` query/body parameters.
 */
export async function resolveTrustedSessionCwd(ctx: any, sessionId?: string): Promise<string | undefined> {
  return resolveSharedSessionCwd(ctx, sessionId, { real: true });
}

export function isSubPathOrEqual(rootReal: string, candidateReal: string): boolean {
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const normCand = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  if (normRoot === normCand) return true;
  const rel = path.relative(normRoot, normCand);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveDeepestExistingAncestor(targetPath: string): Promise<{ ancestorReal: string; trailing: string[] }> {
  let cur = targetPath;
  const trailing: string[] = [];
  for (;;) {
    try {
      const ancestorReal = await realpath(cur);
      return { ancestorReal, trailing };
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) throw err;
      trailing.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

export async function resolveWorkspaceSafePath(
  cwd: string,
  targetPath: string,
  opts: { allowMissing?: boolean } = {},
): Promise<{ rootReal: string; targetAbs: string; targetRel: string }> {
  const rootReal = await realpath(cwd);
  const rawCandidate = path.isAbsolute(targetPath)
    ? path.normalize(targetPath)
    : path.resolve(rootReal, targetPath);

  let checkedPath: string;
  try {
    checkedPath = await realpath(rawCandidate);
  } catch (err: any) {
    if (!opts.allowMissing || err?.code !== 'ENOENT') throw err;
    const { ancestorReal, trailing } = await resolveDeepestExistingAncestor(rawCandidate);
    if (!isSubPathOrEqual(rootReal, ancestorReal)) {
      throw new Error('Path escapes workspace root');
    }
    checkedPath = path.join(ancestorReal, ...trailing);
  }

  if (!isSubPathOrEqual(rootReal, checkedPath)) {
    throw new Error('Path escapes workspace root');
  }

  const rel = path.relative(rootReal, checkedPath).replaceAll('\\', '/');
  return { rootReal, targetAbs: checkedPath, targetRel: rel || '.' };
}

/**
 * Validate that an optional `outDir` stays strictly inside the workspace root.
 * Rejects absolute paths, `..` traversal, and symlink escapes.
 */
export async function resolveWorkspaceSafeOutDir(
  cwd: string,
  rootAbs: string,
  outDirConfig: string,
): Promise<{ outDirAbs: string; hasCustomOutDir: boolean }> {
  const trimmed = String(outDirConfig ?? '').trim();
  const hasCustomOutDir = Boolean(trimmed && trimmed !== '.' && trimmed !== './');
  if (!hasCustomOutDir) {
    return { outDirAbs: path.dirname(rootAbs), hasCustomOutDir: false };
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    throw new Error(`Invalid outDir "${trimmed}": absolute output directories are not allowed.`);
  }
  const { targetAbs } = await resolveWorkspaceSafePath(cwd, trimmed, { allowMissing: true });
  return { outDirAbs: targetAbs, hasCustomOutDir: true };
}

export function toWorkspaceRelative(rootReal: string, absOrRel: string): string {
  const full = path.isAbsolute(absOrRel) ? absOrRel : path.resolve(rootReal, absOrRel);
  const rel = path.relative(rootReal, full).replaceAll('\\', '/');
  return rel.startsWith('..') ? path.basename(full) : rel;
}

export const STANDARD_TEX_TOOL_COMMANDS = new Set([
  'latexmk',
  'xelatex',
  'pdflatex',
  'lualatex',
  'latex',
  'bibtex',
  'bibtex8',
  'biber',
  'tectonic',
  'makeindex',
  'xindy',
  'mendex',
  'upmendex',
  'dvipdfmx',
  'dvips',
  'ps2pdf',
  'texcount',
  'chktex',
  'synctex',
]);

export function isStandardTexToolCommand(command: string): boolean {
  const trimmed = String(command ?? '').trim();
  if (!trimmed || /[/\\]/.test(trimmed)) return false;
  const base = trimmed.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  return STANDARD_TEX_TOOL_COMMANDS.has(base);
}

export function validateToolCommand(command: string, allowCustomTools: boolean): string {
  const trimmed = String(command ?? '').trim();
  if (!trimmed) {
    throw new Error('Compiler tool command must not be empty.');
  }
  if (allowCustomTools || isStandardTexToolCommand(trimmed)) {
    return trimmed;
  }
  throw new Error(
    `Custom compiler command "${trimmed}" is blocked by security policy. Enable "allowCustomTools" in Better LaTeX settings if you trust this workspace's .vscode/settings.json.`,
  );
}

const SHELL_ESCAPE_FLAG_RE = /^(?:-|--)(?:no-)?(?:shell-escape|enable-write18|shell-restricted)(?:=.*)?$/i;
const ENABLE_SHELL_ESCAPE_RE = /^(?:-|--)(?:shell-escape|enable-write18)$/i;

export function hasShellEscapeArg(args: readonly string[]): boolean {
  return args.some(a => ENABLE_SHELL_ESCAPE_RE.test(a.trim()));
}

export function sanitizeCompilerArgs(args: readonly string[], allowShellEscape: boolean): string[] {
  if (allowShellEscape) return [...args];
  const filtered: string[] = [];
  for (const arg of args) {
    if (ENABLE_SHELL_ESCAPE_RE.test(arg.trim())) {
      throw new Error(
        `Shell-escape flag "${arg}" is blocked by security policy. Enable "allowShellEscape" in Better LaTeX settings if you trust this project (e.g. for minted).`,
      );
    }
    if (SHELL_ESCAPE_FLAG_RE.test(arg.trim()) && !/no-shell-escape/i.test(arg)) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}
