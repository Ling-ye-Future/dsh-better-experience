import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseBibtexLog, parseLatexLog } from '../shared/log-parser.js';
import { countTexWordsFallback } from '../shared/tex-parser.js';
import type {
  BuildState,
  LatexDiagnostic,
  LatexRecipeSpec,
  LatexToolSpec,
  WordCountResult,
  WorkspaceLatexConfig,
} from '../shared/types.js';
import {
  resolveWorkspaceSafeOutDir,
  sanitizeCompilerArgs,
  toWorkspaceRelative,
  validateToolCommand,
} from './security.js';
import { expandToolArgs } from './settings-loader.js';

const execFileAsync = promisify(execFile);
const LOG_RING_MAX_CHARS = 128_000;
export const BUILD_LOG_BATCH_MS = 80;

const SAFE_AUX_EXTENSIONS = new Set([
  '.aux', '.bbl', '.blg', '.fdb_latexmk', '.fls', '.log', '.out',
  '.toc', '.lof', '.lot', '.nav', '.snm', '.vrb', '.bcf', '.run.xml',
  '.xdv', '.synctex', '.synctex.gz', '.synctex(busy)', '.idx', '.ilg', '.ind',
  '.acn', '.acr', '.alg', '.glg', '.glo', '.gls',
]);

async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
}

export interface BuildCallbacks {
  onStateChange: (state: BuildState) => void;
  onLogChunk: (chunk: string) => void;
  onDiagnostics: (diagnostics: LatexDiagnostic[]) => void;
  onPdfUpdated: (pdfRel: string, mtimeMs: number) => void;
}

interface QueuedBuildEntry {
  rootRel: string;
  recipeId?: string;
  waiters: Array<{ resolve: (state: BuildState) => void; reject: (err: unknown) => void }>;
}

export class WorkspaceBuildRunner {
  private state: BuildState;
  private activeChild: ChildProcess | null = null;
  private cancelRequested = false;
  private pendingQueuedBuild: QueuedBuildEntry | null = null;
  private lastLogDiagnostics: LatexDiagnostic[] = [];

  constructor(
    private readonly cwd: string,
    defaultRecipeId: string,
    private readonly callbacks: BuildCallbacks,
  ) {
    this.state = {
      status: 'idle',
      recipeId: defaultRecipeId,
      rootFile: null,
      pdfPath: null,
      pdfMtimeMs: null,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      stepIndex: 0,
      stepTotal: 0,
      currentTool: null,
      logTail: '',
    };
  }

  getState(): BuildState {
    return { ...this.state };
  }

  getLastLogDiagnostics(): LatexDiagnostic[] {
    return [...this.lastLogDiagnostics];
  }

  setRecipeId(recipeId: string): void {
    this.state = { ...this.state, recipeId };
    this.callbacks.onStateChange(this.getState());
  }

  async resolveOutputPaths(rootRel: string, outDirConfig: string): Promise<{
    rootAbs: string;
    outDirAbs: string;
    hasCustomOutDir: boolean;
    pdfAbs: string;
    pdfRel: string;
    logAbs: string;
    blgAbs: string;
  }> {
    const rootAbs = path.resolve(this.cwd, rootRel);
    const jobName = path.basename(rootAbs, path.extname(rootAbs));
    const { outDirAbs, hasCustomOutDir } = await resolveWorkspaceSafeOutDir(this.cwd, rootAbs, outDirConfig);
    const pdfAbs = path.join(outDirAbs, `${jobName}.pdf`);
    const pdfRel = toWorkspaceRelative(this.cwd, pdfAbs);
    const logAbs = path.join(outDirAbs, `${jobName}.log`);
    const blgAbs = path.join(outDirAbs, `${jobName}.blg`);
    return { rootAbs, outDirAbs, hasCustomOutDir, pdfAbs, pdfRel, logAbs, blgAbs };
  }

  async probeExistingPdf(rootRel: string | null, outDirConfig: string): Promise<void> {
    if (!rootRel) return;
    try {
      const { pdfAbs, pdfRel } = await this.resolveOutputPaths(rootRel, outDirConfig);
      const st = await stat(pdfAbs);
      if (st.isFile()) {
        this.state = { ...this.state, rootFile: rootRel, pdfPath: pdfRel, pdfMtimeMs: st.mtimeMs };
      }
    } catch {
      // PDF not built yet or outDir invalid.
    }
  }

  async cancel(): Promise<void> {
    if (this.pendingQueuedBuild) {
      const cancelledState: BuildState = { ...this.state, status: 'cancelled' };
      for (const w of this.pendingQueuedBuild.waiters) {
        w.resolve(cancelledState);
      }
      this.pendingQueuedBuild = null;
    }
    if (!this.activeChild || this.state.status !== 'running') return;
    this.cancelRequested = true;
    await killProcessTree(this.activeChild);
  }

  async runBuild(opts: {
    rootRel: string;
    recipeId?: string;
    magicProgram?: string;
    config: WorkspaceLatexConfig;
    tools: Map<string, LatexToolSpec>;
    recipes: LatexRecipeSpec[];
  }): Promise<BuildState> {
    if (this.state.status === 'running') {
      return new Promise<BuildState>((resolve, reject) => {
        if (this.pendingQueuedBuild) {
          this.pendingQueuedBuild.rootRel = opts.rootRel;
          this.pendingQueuedBuild.recipeId = opts.recipeId;
          this.pendingQueuedBuild.waiters.push({ resolve, reject });
        } else {
          this.pendingQueuedBuild = {
            rootRel: opts.rootRel,
            recipeId: opts.recipeId,
            waiters: [{ resolve, reject }],
          };
        }
      });
    }

    // Honor `% !TEX program = xelatex|pdflatex|lualatex` when no explicit recipe override was requested
    let targetRecipeId = opts.recipeId || this.state.recipeId || opts.config.defaultRecipe;
    if (!opts.recipeId && opts.magicProgram) {
      const prog = opts.magicProgram.toLowerCase();
      if (prog === 'xelatex' && opts.recipes.some(r => r.id === 'latexmk-xelatex')) targetRecipeId = 'latexmk-xelatex';
      else if (prog === 'pdflatex' && opts.recipes.some(r => r.id === 'latexmk-pdflatex')) targetRecipeId = 'latexmk-pdflatex';
      else if (prog === 'lualatex' && opts.recipes.some(r => r.id === 'latexmk-lualatex')) targetRecipeId = 'latexmk-lualatex';
    }

    const recipe = opts.recipes.find(r => r.id === targetRecipeId) ?? opts.recipes[0];
    if (!recipe) {
      throw new Error(`No LaTeX recipe found for "${targetRecipeId}"`);
    }

    const { rootAbs, outDirAbs, hasCustomOutDir, pdfAbs, pdfRel, logAbs, blgAbs } =
      await this.resolveOutputPaths(opts.rootRel, opts.config.outDir);

    if (hasCustomOutDir) {
      await mkdir(outDirAbs, { recursive: true });
    }

    this.cancelRequested = false;
    const startedAt = Date.now();
    let logBuffer = '';
    let pendingLogChunk = '';
    let logFlushTimer: ReturnType<typeof setTimeout> | null = null;
    const flushPendingLogs = () => {
      if (logFlushTimer !== null) {
        clearTimeout(logFlushTimer);
        logFlushTimer = null;
      }
      if (pendingLogChunk.length > 0) {
        const batch = pendingLogChunk;
        pendingLogChunk = '';
        this.callbacks.onLogChunk(batch);
      }
    };
    const appendLog = (chunk: string) => {
      if (!chunk) return;
      logBuffer += chunk;
      if (logBuffer.length > LOG_RING_MAX_CHARS) {
        logBuffer = logBuffer.slice(logBuffer.length - LOG_RING_MAX_CHARS);
      }
      this.state.logTail = logBuffer;
      pendingLogChunk += chunk;
      if (logFlushTimer === null) {
        logFlushTimer = setTimeout(flushPendingLogs, BUILD_LOG_BATCH_MS);
      }
    };

    this.state = {
      ...this.state,
      status: 'running',
      recipeId: recipe.id,
      rootFile: opts.rootRel,
      startedAt,
      finishedAt: null,
      durationMs: null,
      stepIndex: 0,
      stepTotal: recipe.tools.length,
      currentTool: recipe.tools[0] ?? null,
      logTail: '',
      errorMessage: undefined,
    };
    this.callbacks.onStateChange(this.getState());

    let failedError: string | undefined;

    try {
      for (let i = 0; i < recipe.tools.length; i += 1) {
        if (this.cancelRequested) break;
        const toolName = recipe.tools[i];
        const toolSpec = opts.tools.get(toolName);
        if (!toolSpec) {
          throw new Error(`Tool "${toolName}" referenced by recipe "${recipe.label}" is not defined.`);
        }

        const safeCommand = validateToolCommand(toolSpec.command, opts.config.allowCustomTools);
        const expandedArgs = expandToolArgs(toolSpec.args, {
          cwd: this.cwd,
          rootAbs,
          outDirAbs,
          hasCustomOutDir,
        });
        const safeArgs = sanitizeCompilerArgs(expandedArgs, opts.config.allowShellEscape);

        this.state = {
          ...this.state,
          stepIndex: i + 1,
          currentTool: safeCommand,
        };
        this.callbacks.onStateChange(this.getState());
        const displayArgs = safeArgs.map(a => (a.startsWith(this.cwd) ? (toWorkspaceRelative(this.cwd, a) || '.') : a));
        appendLog(`\n$ ${safeCommand} ${displayArgs.join(' ')}\n`);

        const exitCode = await this.spawnToolStep(safeCommand, safeArgs, path.dirname(rootAbs), toolSpec.env, appendLog);
        if (this.cancelRequested) break;
        if (exitCode !== 0) {
          failedError = `${safeCommand} exited with code ${exitCode}`;
          break;
        }
      }
    } catch (err: any) {
      failedError = err instanceof Error ? err.message : String(err);
      appendLog(`\n[Better LaTeX Error] ${failedError}\n`);
    } finally {
      this.activeChild = null;
      flushPendingLogs();
    }

    // Parse .log and .blg diagnostics regardless of exit code (nonstopmode often produces PDF alongside errors)
    const logContent = await readFile(logAbs, 'utf8').catch(() => logBuffer);
    const blgContent = await readFile(blgAbs, 'utf8').catch(() => '');
    const texDiags = parseLatexLog(logContent, opts.rootRel, { showBadBoxes: opts.config.showBadBoxes });
    const bibDiags = parseBibtexLog(blgContent, opts.rootRel);
    this.lastLogDiagnostics = [...texDiags, ...bibDiags];
    this.callbacks.onDiagnostics(this.lastLogDiagnostics);

    let pdfMtimeMs = this.state.pdfMtimeMs;
    let pdfExists = false;
    try {
      const st = await stat(pdfAbs);
      if (st.isFile()) {
        pdfExists = true;
        pdfMtimeMs = st.mtimeMs;
      }
    } catch { /* no PDF */ }

    const finishedAt = Date.now();
    const hasFatalErrors = Boolean(failedError) || texDiags.some(d => d.severity === 'error');
    const finalStatus = this.cancelRequested
      ? 'cancelled'
      : hasFatalErrors
        ? 'error'
        : 'success';

    this.state = {
      ...this.state,
      status: finalStatus,
      pdfPath: pdfExists ? pdfRel : this.state.pdfPath,
      pdfMtimeMs,
      finishedAt,
      durationMs: finishedAt - startedAt,
      currentTool: null,
      errorMessage: failedError,
    };
    const finalSnapshot = this.getState();
    this.callbacks.onStateChange(finalSnapshot);

    if (pdfExists && typeof pdfMtimeMs === 'number' && !this.cancelRequested) {
      this.callbacks.onPdfUpdated(pdfRel, pdfMtimeMs);
    }

    if (this.pendingQueuedBuild && !this.cancelRequested) {
      const next = this.pendingQueuedBuild;
      this.pendingQueuedBuild = null;
      try {
        const queuedResult = await this.runBuild({
          ...opts,
          rootRel: next.rootRel,
          recipeId: next.recipeId,
        });
        for (const w of next.waiters) w.resolve(queuedResult);
        return queuedResult;
      } catch (err) {
        for (const w of next.waiters) w.reject(err);
        throw err;
      }
    }

    return finalSnapshot;
  }

  private spawnToolStep(
    command: string,
    args: string[],
    stepCwd: string,
    extraEnv: Record<string, string> | undefined,
    onChunk: (text: string) => void,
  ): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const runSpawn = (cmd: string) => {
        const child = spawn(cmd, args, {
          cwd: stepCwd,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          env: { ...process.env, ...(extraEnv ?? {}) },
        });
        this.activeChild = child;

        child.stdout?.on('data', (buf: Buffer) => onChunk(buf.toString('utf8')));
        child.stderr?.on('data', (buf: Buffer) => onChunk(buf.toString('utf8')));

        child.once('error', (err: any) => {
          if (process.platform === 'win32' && err?.code === 'ENOENT' && !/\.(?:exe|cmd|bat)$/i.test(cmd)) {
            runSpawn(`${cmd}.exe`);
            return;
          }
          if (err?.code === 'ENOENT') {
            reject(new Error(`Compiler executable "${command}" was not found on PATH. Ensure TeX Live, MiKTeX, or Tectonic is installed.`));
            return;
          }
          reject(err);
        });

        child.once('close', (code) => {
          resolve(code ?? 1);
        });
      };

      runSpawn(command);
    });
  }

  async cleanAuxFiles(rootRel: string, outDirConfig: string): Promise<{ removed: string[] }> {
    const { rootAbs, outDirAbs } = await this.resolveOutputPaths(rootRel, outDirConfig);
    const dirsToScan = new Set<string>([path.dirname(rootAbs), outDirAbs]);
    const removed: string[] = [];

    for (const dir of dirsToScan) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        const matchedAux = [...SAFE_AUX_EXTENSIONS].some(ext => lower.endsWith(ext));
        if (!matchedAux) continue;
        const full = path.join(dir, entry.name);
        try {
          await rm(full, { force: true });
          removed.push(toWorkspaceRelative(this.cwd, full));
        } catch {
          // Skip locked file silently.
        }
      }
    }
    return { removed };
  }

  async countWords(rootRel: string, texFilesRel: string[]): Promise<WordCountResult> {
    const rootAbs = path.resolve(this.cwd, rootRel);
    try {
      const { stdout } = await execFileAsync(
        'texcount',
        ['-inc', '-total', '-utf8', rootAbs],
        { cwd: path.dirname(rootAbs), timeout: 8000, maxBuffer: 1024 * 1024 },
      );
      const textM = /Words in text:\s*(\d+)/i.exec(stdout);
      const headM = /Words in headers:\s*(\d+)/i.exec(stdout);
      const capM = /Words outside text \(captions, etc\.\):\s*(\d+)/i.exec(stdout);
      const inlM = /Number of math inlines:\s*(\d+)/i.exec(stdout);
      const dispM = /Number of math displayed:\s*(\d+)/i.exec(stdout);
      if (textM) {
        const wordsInText = Number.parseInt(textM[1], 10) || 0;
        const wordsInHeaders = Number.parseInt(headM?.[1] ?? '0', 10) || 0;
        const wordsInCaptions = Number.parseInt(capM?.[1] ?? '0', 10) || 0;
        return {
          source: 'texcount',
          wordsInText,
          wordsInHeaders,
          wordsInCaptions,
          cjkChars: 0,
          mathInline: Number.parseInt(inlM?.[1] ?? '0', 10) || 0,
          mathDisplay: Number.parseInt(dispM?.[1] ?? '0', 10) || 0,
          total: wordsInText + wordsInHeaders + wordsInCaptions,
          rawSummary: stdout.trim(),
        };
      }
    } catch {
      // Fall back to pure TS counter when texcount Perl script is absent
    }

    const targets = texFilesRel.length > 0 ? texFilesRel : [rootRel];
    const loaded: Array<{ file: string; content: string }> = [];
    for (const rel of targets) {
      try {
        const content = await readFile(path.resolve(this.cwd, rel), 'utf8');
        loaded.push({ file: rel, content });
      } catch { /* ignore */ }
    }
    return countTexWordsFallback(loaded);
  }
}
