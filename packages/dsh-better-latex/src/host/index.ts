import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import type {
  AutoBuildMode,
  LatexDiagnostic,
  LatexSessionSnapshot,
  LatexSseEvent,
  WorkspaceLatexConfig,
} from '../shared/types.js';
import { mountLatexAgentTools } from './agent-tools.js';
import { WorkspaceBuildRunner } from './build-runner.js';
import { runChktexOnFile } from './chktex.js';
import { WorkspaceProjectIndexer } from './project-indexer.js';
import {
  checkHostAdmission,
  readJsonBody,
  readService,
  readVolatile,
  resolveTrustedSessionCwd,
  resolveWorkspaceSafeOutDir,
  resolveWorkspaceSafePath,
  sendJson,
  toWorkspaceRelative,
} from './security.js';
import { loadEffectiveWorkspaceSettings } from './settings-loader.js';
import { forwardSyncTex, inverseSyncTex } from './synctex.js';
import { DebouncedLatexWatcher } from './watcher.js';

export const name = '@local/dsh-better-latex';

export { parseMagicComments } from '../shared/magic-comments.js';
export { parseBibtexLog, parseChktexOutput, parseLatexLog } from '../shared/log-parser.js';
export {
  buildOutlineTree,
  countTexWordsFallback,
  findLatexHoverTarget,
  findMathSpanAtOffset,
  findTexParagraphRange,
  scanTexDocument,
} from '../shared/tex-parser.js';
export { parseBibFile } from '../shared/bib-parser.js';
export {
  isStandardTexToolCommand,
  resolveWorkspaceSafeOutDir,
  sanitizeCompilerArgs,
  validateToolCommand,
} from './security.js';
export { BUILD_LOG_BATCH_MS, WorkspaceBuildRunner } from './build-runner.js';
export { expandToolArgs, parseJsoncObject } from './settings-loader.js';
export {
  clearSynctexCache,
  forwardSyncTex,
  getSynctexCacheStats,
  inverseSyncTex,
  mergeSyncTexRects,
  parseSynctexContent,
} from './synctex.js';

export const Config = z.object({
  defaultRecipe: z.string().default('latexmk-xelatex').volatile()
    .description('Default LaTeX compilation recipe id (e.g. latexmk-xelatex, latexmk-pdflatex, tectonic).'),
  autoBuildMode: z.union([z.const('onChange'), z.const('onSave'), z.const('never')]).default('onChange').volatile()
    .description('Automatic compilation trigger: onChange (editor save + Agent disk edits), onSave (sidebar editor save only), or never.'),
  autoBuildDelayMs: z.number().min(300).max(10_000).default(1200).volatile()
    .description('Debounce window (ms) before starting an automatic LaTeX rebuild.'),
  outDir: z.string().default('').volatile()
    .description('Optional workspace-relative output directory for compiled PDF and auxiliary files (empty = alongside root .tex).'),
  enableChktex: z.boolean().default(true).volatile()
    .description('Run ChkTeX static linter on .tex files when chktex is available on PATH.'),
  showBadBoxes: z.boolean().default(false).volatile()
    .description('Include Overfull/Underfull hbox/vbox notices from .log in diagnostics.'),
  allowShellEscape: z.boolean().default(false).volatile()
    .description('Allow -shell-escape / --enable-write18 compiler flags (only enable for trusted workspaces requiring minted/externalization).'),
  allowCustomTools: z.boolean().default(false).volatile()
    .description('Allow non-standard executables in workspace .vscode/settings.json latex-workshop.latex.tools (only enable for trusted workspaces).'),
  enableAgentTools: z.boolean().default(true).volatile()
    .description('Register latex_build and latex_diagnostics tools for DSH Agents.'),
});

const PKG_LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_FILE_ALIASES: Record<string, string> = {
  'client-editor.js': 'client-editor.js',
  'client-pdf.js': 'client-pdf.js',
  'client-workbench.js': 'client-workbench.js',
};

interface BundleCacheEntry {
  bytes: Buffer;
  etag: string;
  mtimeMs: number;
}

const bundleCache = new Map<string, BundleCacheEntry>();

async function readBundleAsset(rawName: string): Promise<BundleCacheEntry | null> {
  const mappedName = Object.prototype.hasOwnProperty.call(BUNDLE_FILE_ALIASES, rawName)
    ? BUNDLE_FILE_ALIASES[rawName]
    : undefined;
  if (!mappedName) return null;
  const fullPath = path.join(PKG_LIB_DIR, mappedName);
  try {
    const st = await stat(fullPath);
    const cached = bundleCache.get(mappedName);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached;
    const bytes = await readFile(fullPath);
    const etag = `"${createHash('sha1').update(bytes).digest('hex')}"`;
    const entry: BundleCacheEntry = { bytes, etag, mtimeMs: st.mtimeMs };
    bundleCache.set(mappedName, entry);
    return entry;
  } catch {
    return null;
  }
}

class WorkspaceLatexController {
  readonly indexer: WorkspaceProjectIndexer;
  readonly runner: WorkspaceBuildRunner;
  readonly watcher: DebouncedLatexWatcher;
  private overrides: Partial<WorkspaceLatexConfig> = {};
  private activeFileRel: string | undefined;
  private chktexByFile = new Map<string, LatexDiagnostic[]>();
  private sseClients = new Set<ServerResponse>();
  private watcherActive = false;
  private probedExistingPdf = false;

  constructor(
    readonly cwd: string,
    private readonly getHostDefaults: () => WorkspaceLatexConfig,
  ) {
    this.indexer = new WorkspaceProjectIndexer(cwd);
    this.runner = new WorkspaceBuildRunner(cwd, getHostDefaults().defaultRecipe, {
      onStateChange: build => this.broadcast({ type: 'build-state', build }),
      onLogChunk: chunk => this.broadcast({ type: 'build-log', chunk }),
      onDiagnostics: () => this.broadcast({ type: 'diagnostics', diagnostics: this.getMergedDiagnostics() }),
      onPdfUpdated: async (pdfPath, mtimeMs) => {
        const loaded = await loadEffectiveWorkspaceSettings(this.cwd, this.getHostDefaults(), this.overrides);
        const index = await this.indexer.refresh({
          pinnedRootFile: loaded.config.pinnedRootFile,
          activeFileRel: this.activeFileRel,
          outDir: loaded.config.outDir,
        });
        this.pruneChktexForIndex(index.texFiles);
        this.broadcast({ type: 'index', index });
        this.broadcast({ type: 'pdf-updated', pdfPath, mtimeMs });
      },
    });
    this.watcher = new DebouncedLatexWatcher(
      cwd,
      () => this.readMergedConfigSyncFallback().autoBuildDelayMs,
      () => this.readMergedConfigSyncFallback().outDir,
      (changedFiles) => {
        void this.handleExternalOrWatchedChange(changedFiles);
      },
    );
  }

  isWatcherActive(): boolean {
    return this.watcherActive;
  }

  private readMergedConfigSyncFallback(): WorkspaceLatexConfig {
    return { ...this.getHostDefaults(), ...this.overrides };
  }

  private normalizeCandidateRel(rawPath?: string): string | undefined {
    if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
    const rel = toWorkspaceRelative(this.cwd, rawPath.trim());
    return rel && rel !== '.' ? rel : undefined;
  }

  private pruneChktexForIndex(texFiles: string[]): void {
    if (this.chktexByFile.size === 0) return;
    const existing = new Set(texFiles);
    for (const key of this.chktexByFile.keys()) {
      if (!existing.has(key)) this.chktexByFile.delete(key);
    }
  }

  private cachedSnapshot: LatexSessionSnapshot | null = null;

  async getSnapshotForSync(activeFileHint?: string): Promise<LatexSessionSnapshot> {
    if (this.cachedSnapshot?.index?.rootFile) {
      const normHint = this.normalizeCandidateRel(activeFileHint);
      if (normHint && /\.(?:tex|ltx)$/i.test(normHint)) {
        this.activeFileRel = normHint;
      }
      return this.cachedSnapshot;
    }
    return this.ensureInitialized(activeFileHint);
  }

  async ensureInitialized(activeFileHint?: string): Promise<LatexSessionSnapshot> {
    const normHint = this.normalizeCandidateRel(activeFileHint);
    if (normHint && /\.(?:tex|ltx)$/i.test(normHint)) {
      this.activeFileRel = normHint;
    }
    const loaded = await loadEffectiveWorkspaceSettings(this.cwd, this.getHostDefaults(), this.overrides);
    const index = await this.indexer.refresh({
      pinnedRootFile: loaded.config.pinnedRootFile,
      activeFileRel: this.activeFileRel,
      outDir: loaded.config.outDir,
    });
    this.pruneChktexForIndex(index.texFiles);
    const hasLatexProject = index.texFiles.length > 0;
    if (hasLatexProject) {
      if (!this.probedExistingPdf) {
        this.probedExistingPdf = true;
        await this.runner.probeExistingPdf(index.rootFile, loaded.config.outDir);
      }
      if (!this.watcherActive) {
        this.watcher.start();
        this.watcherActive = true;
      }
    }
    const snapshot: LatexSessionSnapshot = {
      cwd: this.cwd,
      hasLatexProject,
      config: loaded.config,
      recipes: loaded.recipes,
      build: this.runner.getState(),
      diagnostics: this.getMergedDiagnostics(),
      index,
    };
    this.cachedSnapshot = snapshot;
    return snapshot;
  }

  async setActiveFile(rawFilePath: string): Promise<LatexSessionSnapshot> {
    const norm = this.normalizeCandidateRel(rawFilePath);
    if (norm && /\.(?:tex|ltx)$/i.test(norm)) {
      this.activeFileRel = norm;
    }
    const snap = await this.ensureInitialized();
    this.broadcast({ type: 'index', index: snap.index });
    return snap;
  }

  getMergedDiagnostics(): LatexDiagnostic[] {
    const combined: LatexDiagnostic[] = [...this.runner.getLastLogDiagnostics()];
    for (const list of this.chktexByFile.values()) {
      combined.push(...list);
    }
    return combined;
  }

  async updateOverrides(patch: Partial<WorkspaceLatexConfig>): Promise<void> {
    if (typeof patch.outDir === 'string' && patch.outDir.trim()) {
      await resolveWorkspaceSafeOutDir(this.cwd, path.join(this.cwd, 'main.tex'), patch.outDir);
    }
    this.overrides = { ...this.overrides, ...patch };
    if (patch.pinnedRootFile && patch.pinnedRootFile.trim()) {
      this.activeFileRel = patch.pinnedRootFile.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    }
    if (patch.defaultRecipe) {
      this.runner.setRecipeId(patch.defaultRecipe);
    }
  }

  private async handleExternalOrWatchedChange(changedRelPaths: string[]): Promise<void> {
    const loaded = await loadEffectiveWorkspaceSettings(this.cwd, this.getHostDefaults(), this.overrides);
    const texHit = changedRelPaths.find(p => /\.(?:tex|ltx)$/i.test(p));
    if (texHit && !this.activeFileRel) {
      this.activeFileRel = texHit;
    }
    const index = await this.indexer.refresh({
      pinnedRootFile: loaded.config.pinnedRootFile,
      activeFileRel: this.activeFileRel,
      outDir: loaded.config.outDir,
    });
    this.pruneChktexForIndex(index.texFiles);
    this.broadcast({ type: 'index', index });
    this.broadcast({ type: 'files-changed', files: changedRelPaths });

    if (loaded.config.enableChktex) {
      const existingTex = new Set(index.texFiles);
      for (const rel of changedRelPaths) {
        if (/\.(?:tex|ltx)$/i.test(rel)) {
          if (!existingTex.has(rel)) {
            this.chktexByFile.delete(rel);
            continue;
          }
          const diags = await runChktexOnFile(this.cwd, path.resolve(this.cwd, rel), rel);
          this.chktexByFile.set(rel, diags);
        }
      }
      this.broadcast({ type: 'diagnostics', diagnostics: this.getMergedDiagnostics() });
    }

    if (loaded.config.autoBuildMode === 'onChange' && index.rootFile) {
      await this.triggerBuild({ rootFile: index.rootFile });
    }
  }

  async triggerBuild(opts: { rootFile?: string; recipeId?: string } = {}): Promise<LatexSessionSnapshot['build']> {
    const loaded = await loadEffectiveWorkspaceSettings(this.cwd, this.getHostDefaults(), this.overrides);
    const explicitRoot = this.normalizeCandidateRel(opts.rootFile);
    if (explicitRoot) this.activeFileRel = explicitRoot;

    const index = await this.indexer.refresh({
      pinnedRootFile: explicitRoot || loaded.config.pinnedRootFile,
      activeFileRel: this.activeFileRel,
      outDir: loaded.config.outDir,
    });
    this.pruneChktexForIndex(index.texFiles);
    this.broadcast({ type: 'index', index });

    const rootRel = explicitRoot || index.rootFile;
    if (!rootRel) {
      throw new Error('No LaTeX root .tex document found in this workspace.');
    }

    return this.runner.runBuild({
      rootRel,
      recipeId: opts.recipeId,
      magicProgram: this.indexer.getMagicProgram(rootRel),
      config: loaded.config,
      tools: loaded.tools,
      recipes: loaded.recipes,
    });
  }

  async handleEditorSave(opts: {
    filePath: string;
    content: string;
    expectedMtimeMs?: number | null;
  }): Promise<{ mtimeMs: number; relPath: string }> {
    const { targetAbs, targetRel } = await resolveWorkspaceSafePath(this.cwd, opts.filePath, { allowMissing: true });
    if (typeof opts.expectedMtimeMs === 'number') {
      let currentMtime: number | null = null;
      try {
        currentMtime = (await stat(targetAbs)).mtimeMs;
      } catch (err: any) {
        if (err?.code === 'ENOENT') {
          const conflictErr: any = new Error('File was deleted on disk since it was opened.');
          conflictErr.code = 'fs-conflict';
          throw conflictErr;
        }
        throw err;
      }
      if (Math.abs(currentMtime - opts.expectedMtimeMs) > 2) {
        const conflictErr: any = new Error('File changed on disk since last read; reload before saving.');
        conflictErr.code = 'fs-conflict';
        throw conflictErr;
      }
    }

    await mkdir(path.dirname(targetAbs), { recursive: true });
    const tmpPath = `${targetAbs}.dsh-latex-tmp-${process.pid}-${randomUUID()}`;
    this.watcher.suppressNextWatchEvent(targetRel, 800);
    try {
      await writeFile(tmpPath, opts.content, 'utf8');
      await rename(tmpPath, targetAbs);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }

    const freshStat = await stat(targetAbs);
    if (/\.(?:tex|ltx)$/i.test(targetRel)) {
      this.activeFileRel = targetRel;
    }
    const loaded = await loadEffectiveWorkspaceSettings(this.cwd, this.getHostDefaults(), this.overrides);
    const index = await this.indexer.refresh({
      pinnedRootFile: loaded.config.pinnedRootFile,
      activeFileRel: this.activeFileRel,
      outDir: loaded.config.outDir,
    });
    this.pruneChktexForIndex(index.texFiles);
    if (index.texFiles.length > 0 && !this.watcherActive) {
      this.watcher.start();
      this.watcherActive = true;
    }
    this.broadcast({ type: 'index', index });

    if (loaded.config.enableChktex && /\.(?:tex|ltx)$/i.test(targetRel)) {
      void runChktexOnFile(this.cwd, targetAbs, targetRel).then((diags) => {
        this.chktexByFile.set(targetRel, diags);
        this.broadcast({ type: 'diagnostics', diagnostics: this.getMergedDiagnostics() });
      });
    }

    if ((loaded.config.autoBuildMode === 'onSave' || loaded.config.autoBuildMode === 'onChange') && index.rootFile) {
      void this.triggerBuild({ rootFile: index.rootFile }).catch(() => {});
    }

    return { mtimeMs: freshStat.mtimeMs, relPath: targetRel };
  }

  attachSse(res: ServerResponse, snapshot: LatexSessionSnapshot): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    this.sseClients.add(res);
    this.sendSseEvent(res, { type: 'snapshot', snapshot });

    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* closed */ }
    }, 20_000);
    heartbeat.unref?.();

    res.on('close', () => {
      clearInterval(heartbeat);
      this.sseClients.delete(res);
    });
  }

  broadcast(event: LatexSseEvent): void {
    for (const res of this.sseClients) {
      this.sendSseEvent(res, event);
    }
  }

  private sendSseEvent(res: ServerResponse, event: LatexSseEvent): void {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      this.sseClients.delete(res);
    }
  }

  dispose(): void {
    this.watcher.dispose();
    this.watcherActive = false;
    void this.runner.cancel();
    for (const res of this.sseClients) {
      try { res.end(); } catch { /* ignore */ }
    }
    this.sseClients.clear();
  }
}

export function apply(ctx: any, rawConfig: any = {}): void {
  const readHostDefaults = (): WorkspaceLatexConfig => {
    const rawAuto = readVolatile<string>(rawConfig?.autoBuildMode, 'onChange');
    const autoBuildMode: AutoBuildMode =
      rawAuto === 'onSave' || rawAuto === 'never' ? rawAuto : 'onChange';
    return {
      defaultRecipe: String(readVolatile(rawConfig?.defaultRecipe, 'latexmk-xelatex')),
      autoBuildMode,
      autoBuildDelayMs: Number(readVolatile(rawConfig?.autoBuildDelayMs, 1200)) || 1200,
      outDir: String(readVolatile(rawConfig?.outDir, '') ?? ''),
      pinnedRootFile: '',
      enableChktex: readVolatile<boolean>(rawConfig?.enableChktex, true) !== false,
      showBadBoxes: readVolatile<boolean>(rawConfig?.showBadBoxes, false) === true,
      allowShellEscape: readVolatile<boolean>(rawConfig?.allowShellEscape, false) === true,
      allowCustomTools: readVolatile<boolean>(rawConfig?.allowCustomTools, false) === true,
      enableAgentTools: readVolatile<boolean>(rawConfig?.enableAgentTools, true) !== false,
    };
  };

  const controllers = new Map<string, WorkspaceLatexController>();
  const getController = (cwd: string): WorkspaceLatexController => {
    let ctrl = controllers.get(cwd);
    if (!ctrl) {
      ctrl = new WorkspaceLatexController(cwd, readHostDefaults);
      controllers.set(cwd, ctrl);
    }
    return ctrl;
  };

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      for (const ctrl of controllers.values()) ctrl.dispose();
      controllers.clear();
    }, 'dsh-better-latex: workspace controllers cleanup');
  }

  mountLatexAgentTools(ctx, {
    isEnabled: () => readHostDefaults().enableAgentTools,
    resolveAgentCwd: async (exec) => {
      const sid = exec?.agent?.session?.id ?? exec?.session?.id;
      const fromSession = await resolveTrustedSessionCwd(ctx, sid);
      if (fromSession) return fromSession;
      const directCwd = exec?.cwd ?? exec?.agent?.session?.cwd;
      if (typeof directCwd === 'string' && directCwd.trim()) {
        return realpath(directCwd.trim()).catch(() => directCwd.trim());
      }
      return undefined;
    },
    triggerBuildForCwd: async (cwd, opts) => {
      const ctrl = getController(cwd);
      await ctrl.ensureInitialized();
      const build = await ctrl.triggerBuild(opts);
      return {
        status: build.status,
        rootFile: build.rootFile,
        pdfPath: build.pdfPath,
        durationMs: build.durationMs,
        diagnostics: ctrl.getMergedDiagnostics(),
      };
    },
    readDiagnosticsForCwd: async (cwd, severity) => {
      const ctrl = getController(cwd);
      const snap = await ctrl.ensureInitialized();
      const diagnostics = severity && severity !== 'all'
        ? snap.diagnostics.filter(d => d.severity === severity)
        : snap.diagnostics;
      return { rootFile: snap.index.rootFile, diagnostics };
    },
  });

  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['webServer', 'connection'], (webScope: any) => {
    const disposers: Array<() => void> = [];

    const serveBundleRequest = async (req: IncomingMessage, res: ServerResponse) => {
      const rejection = checkHostAdmission(readService(webScope, 'connection'), req);
      if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      }
      const parsedUrl = new URL(req.url ?? '/', 'http://dsh.internal');
      const fileName = parsedUrl.pathname.replace(/^\/better-latex\/bundle\/+/, '');
      const asset = await readBundleAsset(fileName);
      if (!asset) return sendJson(res, 404, { ok: false, error: 'bundle-not-found' });

      if (req.headers['if-none-match'] === asset.etag) {
        res.writeHead(304, { etag: asset.etag, 'cache-control': 'no-cache' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'content-length': asset.bytes.byteLength,
        'cache-control': 'no-cache',
        etag: asset.etag,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(asset.bytes);
    };

    // 1. Lazy Chunk & PDF.js Worker Routes
    for (const exactBundleName of Object.keys(BUNDLE_FILE_ALIASES)) {
      disposers.push(
        webScope.webServer.register({
          kind: 'exact',
          path: `/better-latex/bundle/${exactBundleName}`,
          handler: serveBundleRequest,
        }),
      );
    }
    disposers.push(
      webScope.webServer.register({
        kind: 'prefix',
        path: '/better-latex/bundle',
        handler: serveBundleRequest,
      }),
    );

    // 2. Binary PDF Stream Route (strictly session-bound cwd)
    disposers.push(
      webScope.webServer.register({
        kind: 'exact',
        path: '/better-latex/api/pdf',
        handler: async (req: IncomingMessage, res: ServerResponse) => {
          const rejection = checkHostAdmission(readService(webScope, 'connection'), req);
          if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

          try {
            const url = new URL(req.url ?? '/', 'http://dsh.internal');
            const sessionId = url.searchParams.get('sessionId') ?? undefined;
            const fileParam = url.searchParams.get('path') ?? '';
            const cwd = await resolveTrustedSessionCwd(webScope, sessionId);
            if (!cwd || !fileParam) return sendJson(res, 400, { ok: false, error: 'missing-session-or-path' });

            const { targetAbs } = await resolveWorkspaceSafePath(cwd, fileParam);
            const st = await stat(targetAbs);
            if (!st.isFile()) return sendJson(res, 404, { ok: false, error: 'not-found' });

            res.writeHead(200, {
              'content-type': 'application/pdf',
              'content-length': st.size,
              'cache-control': 'no-store',
              'x-pdf-mtime-ms': String(st.mtimeMs),
            });
            const stream = createReadStream(targetAbs);
            stream.on('error', (streamErr) => {
              if (!res.headersSent) {
                sendJson(res, 500, {
                  ok: false,
                  error: streamErr instanceof Error ? streamErr.message : String(streamErr),
                });
              } else if (!res.writableEnded) {
                res.destroy(streamErr);
              }
            });
            res.on('close', () => {
              if (!stream.destroyed) stream.destroy();
            });
            stream.pipe(res);
          } catch (err: any) {
            sendJson(res, err?.code === 'ENOENT' ? 404 : 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
      }),
    );

    // 3. SSE Live Event Stream Route (strictly session-bound cwd)
    disposers.push(
      webScope.webServer.register({
        kind: 'exact',
        path: '/better-latex/api/events',
        handler: async (req: IncomingMessage, res: ServerResponse) => {
          const rejection = checkHostAdmission(readService(webScope, 'connection'), req);
          if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

          try {
            const url = new URL(req.url ?? '/', 'http://dsh.internal');
            const sessionId = url.searchParams.get('sessionId') ?? undefined;
            const cwd = await resolveTrustedSessionCwd(webScope, sessionId);
            if (!cwd) return sendJson(res, 400, { ok: false, error: 'missing-session-cwd' });

            const ctrl = getController(cwd);
            const snapshot = await ctrl.ensureInitialized();
            ctrl.attachSse(res, snapshot);
          } catch (err: any) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        },
      }),
    );

    // 4. Unified JSON RPC Route (strictly session-bound cwd)
    disposers.push(
      webScope.webServer.register({
        kind: 'exact',
        path: '/better-latex/api/rpc',
        handler: async (req: IncomingMessage, res: ServerResponse) => {
          const rejection = checkHostAdmission(readService(webScope, 'connection'), req);
          if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

          try {
            const body = await readJsonBody<Record<string, any>>(req, 8 * 1024 * 1024);
            const cwd = await resolveTrustedSessionCwd(webScope, body.sessionId);
            if (!cwd) return sendJson(res, 400, { ok: false, error: 'missing-session-cwd' });

            const ctrl = getController(cwd);
            const action = String(body.action ?? '');

            switch (action) {
              case 'state': {
                const snapshot = await ctrl.ensureInitialized(body.activeFile);
                return sendJson(res, 200, {
                  ok: true,
                  snapshot,
                  watcherActive: ctrl.isWatcherActive(),
                });
              }
              case 'set-active-file': {
                const snapshot = await ctrl.setActiveFile(String(body.activeFile ?? ''));
                return sendJson(res, 200, { ok: true, snapshot });
              }
              case 'set-config': {
                const patch: Partial<WorkspaceLatexConfig> = {};
                if (typeof body.pinnedRootFile === 'string') patch.pinnedRootFile = body.pinnedRootFile;
                if (typeof body.defaultRecipe === 'string') patch.defaultRecipe = body.defaultRecipe;
                if (typeof body.outDir === 'string') patch.outDir = body.outDir;
                if (body.autoBuildMode === 'onChange' || body.autoBuildMode === 'onSave' || body.autoBuildMode === 'never') {
                  patch.autoBuildMode = body.autoBuildMode;
                }
                if (typeof body.showBadBoxes === 'boolean') patch.showBadBoxes = body.showBadBoxes;
                if (typeof body.enableChktex === 'boolean') patch.enableChktex = body.enableChktex;
                await ctrl.updateOverrides(patch);
                const snapshot = await ctrl.ensureInitialized(body.activeFile);
                ctrl.broadcast({ type: 'index', index: snapshot.index });
                return sendJson(res, 200, { ok: true, snapshot });
              }
              case 'build': {
                await ctrl.ensureInitialized(body.rootFile);
                if (body.wait === true) {
                  const build = await ctrl.triggerBuild({ rootFile: body.rootFile, recipeId: body.recipeId });
                  return sendJson(res, 200, { ok: true, build, diagnostics: ctrl.getMergedDiagnostics() });
                }
                void ctrl.triggerBuild({ rootFile: body.rootFile, recipeId: body.recipeId }).catch(() => {});
                return sendJson(res, 200, { ok: true, build: ctrl.runner.getState() });
              }
              case 'cancel': {
                await ctrl.runner.cancel();
                return sendJson(res, 200, { ok: true, build: ctrl.runner.getState() });
              }
              case 'clean': {
                const snap = await ctrl.ensureInitialized();
                const root = body.rootFile || snap.index.rootFile;
                if (!root) return sendJson(res, 400, { ok: false, error: 'no-root-file' });
                const result = await ctrl.runner.cleanAuxFiles(root, snap.config.outDir);
                return sendJson(res, 200, { ok: true, ...result });
              }
              case 'word-count': {
                const snap = await ctrl.ensureInitialized();
                const root = body.rootFile || snap.index.rootFile;
                if (!root) return sendJson(res, 400, { ok: false, error: 'no-root-file' });
                const counts = await ctrl.runner.countWords(root, snap.index.texFiles);
                return sendJson(res, 200, { ok: true, counts });
              }
              case 'fs-read': {
                if (typeof body.path !== 'string' || !body.path.trim()) {
                  return sendJson(res, 400, { ok: false, error: 'missing-path' });
                }
                const { targetAbs, targetRel } = await resolveWorkspaceSafePath(cwd, body.path);
                const st = await stat(targetAbs);
                if (!st.isFile()) return sendJson(res, 404, { ok: false, error: 'not-a-file' });
                const MAX_EDIT_BYTES = 5 * 1024 * 1024;
                if (st.size > MAX_EDIT_BYTES) {
                  return sendJson(res, 200, {
                    ok: true,
                    relPath: targetRel,
                    size: st.size,
                    mtimeMs: st.mtimeMs,
                    largeFile: { size: st.size },
                  });
                }
                const content = await readFile(targetAbs, 'utf8');
                return sendJson(res, 200, {
                  ok: true,
                  relPath: targetRel,
                  content,
                  size: st.size,
                  mtimeMs: st.mtimeMs,
                });
              }
              case 'fs-save': {
                if (typeof body.path !== 'string' || typeof body.content !== 'string') {
                  return sendJson(res, 400, { ok: false, error: 'invalid-save-payload' });
                }
                try {
                  const saved = await ctrl.handleEditorSave({
                    filePath: body.path,
                    content: body.content,
                    expectedMtimeMs: body.expectedMtimeMs,
                  });
                  return sendJson(res, 200, { ok: true, ...saved });
                } catch (err: any) {
                  if (err?.code === 'fs-conflict') {
                    return sendJson(res, 409, { ok: false, code: 'fs-conflict', error: err.message });
                  }
                  throw err;
                }
              }
              case 'synctex-forward': {
                const snap = await ctrl.getSnapshotForSync(body.file);
                const root = snap.index.rootFile;
                if (!root) return sendJson(res, 404, { ok: false, error: 'no-root-file' });
                const { pdfAbs, pdfRel } = await ctrl.runner.resolveOutputPaths(root, snap.config.outDir);
                const { targetAbs, targetRel } = await resolveWorkspaceSafePath(cwd, body.file || root);
                const box = await forwardSyncTex({
                  cwd,
                  pdfAbs,
                  pdfRel,
                  texAbs: targetAbs,
                  texRel: targetRel,
                  line: Math.max(1, Number(body.line) || 1),
                  column: Number(body.column) || 1,
                });
                if (!box) return sendJson(res, 404, { ok: false, error: 'synctex-not-found' });
                if (body.broadcast !== false) ctrl.broadcast({ type: 'synctex-forward', box });
                return sendJson(res, 200, { ok: true, box });
              }
              case 'synctex-inverse': {
                const { targetAbs } = await resolveWorkspaceSafePath(cwd, String(body.pdfPath ?? ''));
                const target = await inverseSyncTex({
                  cwd,
                  pdfAbs: targetAbs,
                  page: Math.max(1, Number(body.page) || 1),
                  x: Number(body.x) || 0,
                  y: Number(body.y) || 0,
                });
                if (!target) return sendJson(res, 404, { ok: false, error: 'synctex-inverse-not-found' });
                return sendJson(res, 200, { ok: true, target });
              }
              default:
                return sendJson(res, 400, { ok: false, error: `unknown-action:${action}` });
            }
          } catch (err: any) {
            return sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
      }),
    );

    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        for (const d of disposers) {
          try { d(); } catch { /* ignore */ }
        }
      }, 'dsh-better-latex: web routes');
    }
  });
}
