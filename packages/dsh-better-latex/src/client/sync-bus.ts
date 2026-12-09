import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactJSXRuntime from 'react/jsx-runtime';
import type {
  BuildState,
  LatexDiagnostic,
  LatexRecipeSpec,
  LatexSessionSnapshot,
  LatexSseEvent,
  ProjectIndex,
  SyncTexForwardBox,
  WordCountResult,
  WorkspaceLatexConfig,
} from '../shared/types.js';
import { resolveLatexHostUrl } from './composer-bridge.js';

const CHUNK_EXTERNALS: Record<string, unknown> = {
  react: React,
  'react/jsx-runtime': ReactJSXRuntime,
  'react-dom': ReactDOM,
};

const inFlightChunks = new Map<string, Promise<any>>();
const resolvedChunks = new Map<string, any>();

function injectScriptTag(src: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => {
      script.remove();
      resolve();
    };
    script.onerror = () => {
      script.remove();
      reject(new Error(`Script load error for ${src}`));
    };
    document.head.appendChild(script);
  });
}

type LatexChunkName = 'editor' | 'pdf' | 'workbench';
type ChunkFactory = (require: (id: string) => unknown) => unknown;

type SharedLatexMath = {
  katex: { renderToString(latex: string, options?: unknown): string };
  mathCss: string;
};

export async function loadSharedLatexMath(): Promise<SharedLatexMath> {
  if (typeof __dshLoadChunk !== 'function') {
    throw new Error('DSH module loader unavailable for shared LaTeX KaTeX v1');
  }
  const suite = await __dshLoadChunk('@local/dsh-better-experience') as {
    loadSharedPreviewChunkV1?: (kind: 'math') => Promise<Partial<SharedLatexMath> | undefined>;
  } | undefined;
  if (typeof suite?.loadSharedPreviewChunkV1 !== 'function') {
    throw new Error('Missing suite preview v1 loader for the LaTeX editor');
  }
  const math = await suite.loadSharedPreviewChunkV1('math');
  if (typeof math?.katex?.renderToString !== 'function' || typeof math.mathCss !== 'string') {
    throw new Error('Invalid shared LaTeX KaTeX v1 chunk exports');
  }
  return { katex: math.katex, mathCss: math.mathCss };
}

/**
 * Load lightweight math renderer for outline formula hover without pulling in the full
 * CodeMirror 6 editor chunk when running inside the Better Experience suite.
 */
export async function loadOutlineLatexMath(
  betterSidebar: any,
): Promise<((latex: string, displayMode?: boolean) => string | null) | null> {
  try {
    const math = await loadSharedLatexMath();
    if (typeof document !== 'undefined' && document.head && math.mathCss) {
      const styleId = 'dsh-better-latex-katex';
      if (!document.head.querySelector(`style[data-plugin-css="${styleId}"]`)) {
        const el = document.createElement('style');
        el.setAttribute('data-plugin-css', styleId);
        el.textContent = math.mathCss;
        document.head.appendChild(el);
      }
    }
    return (latex: string, displayMode = true) => {
      try {
        return math.katex.renderToString(latex, { displayMode, throwOnError: false, strict: 'ignore' });
      } catch {
        return null;
      }
    };
  } catch {
    // Standalone fallback when suite shared math chunk is absent.
    const mod = await loadLatexChunk<{ renderLatexMathToHtml?: (latex: string, displayMode?: boolean) => string | null }>('editor', betterSidebar);
    return typeof mod?.renderLatexMathToHtml === 'function' ? mod.renderLatexMathToHtml : null;
  }
}

async function getLatexChunkRegistration(chunkName: LatexChunkName, betterSidebar: any): Promise<unknown> {
  const readRegistration = () => {
    const entry: unknown = (globalThis as any).__dshBetterLatexChunks__?.[chunkName];
    if (entry == null) throw new Error('Chunk factory "' + chunkName + '" did not register.');
    return entry;
  };
  if ((globalThis as any).__dshBetterLatexChunks__?.[chunkName] != null) return readRegistration();

  if (typeof document === 'undefined' || !document.head) {
    throw new Error('DOM unavailable for chunk script loading');
  }

  const fileName = chunkName === 'editor'
    ? 'client-editor.js'
    : chunkName === 'workbench'
      ? 'client-workbench.js'
      : 'client-pdf.js';
  const routeRel = 'better-latex/bundle/' + fileName;
  const primaryUrl = resolveLatexHostUrl(betterSidebar, routeRel);
  try {
    await injectScriptTag(primaryUrl);
    return readRegistration();
  } catch {
    if (typeof window !== 'undefined' && window.location?.origin) {
      const rootUrl = window.location.origin + '/' + routeRel;
      if (rootUrl !== primaryUrl) {
        try {
          await injectScriptTag(rootUrl);
          return readRegistration();
        } catch { /* continue to blob fallback */ }
      }
    }

    const res = await fetch(primaryUrl, { credentials: 'same-origin' });
    if (!res.ok) {
      throw new Error('Failed to fetch chunk ' + fileName + ' (HTTP ' + res.status + ')');
    }
    const jsText = await res.text();
    const blobUrl = URL.createObjectURL(new Blob([jsText], { type: 'text/javascript' }));
    try {
      await injectScriptTag(blobUrl);
      return readRegistration();
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }
}

export function loadLatexChunk<T = any>(chunkName: LatexChunkName, betterSidebar: any): Promise<T> {
  if (resolvedChunks.has(chunkName)) return Promise.resolve(resolvedChunks.get(chunkName) as T);
  const existing = inFlightChunks.get(chunkName);
  if (existing) return existing as Promise<T>;

  const promise = (async (): Promise<T> => {
    const entry = await getLatexChunkRegistration(chunkName, betterSidebar);
    let factory: ChunkFactory;
    let math: SharedLatexMath | undefined;
    if (typeof entry === 'function') {
      factory = entry as ChunkFactory;
    } else {
      const descriptor = entry as { sharedMathVersion?: unknown; factory?: unknown };
      if (chunkName !== 'editor' || descriptor.sharedMathVersion !== 1 || typeof descriptor.factory !== 'function') {
        throw new Error('Unsupported LaTeX chunk registration for ' + chunkName);
      }
      factory = descriptor.factory as ChunkFactory;
      math = await loadSharedLatexMath();
    }

    const exportsObj = factory(spec => {
      if (Object.hasOwn(CHUNK_EXTERNALS, spec)) return CHUNK_EXTERNALS[spec];
      if (spec === './sync-bus.js') return SYNC_BUS_EXPORTS;
      if (math && spec === 'katex') return math.katex;
      if (math && spec === 'virtual:katex-css') return math.mathCss;
      throw new Error('Unsupported chunk external "' + spec + '"');
    });
    resolvedChunks.set(chunkName, exportsObj);
    return exportsObj as T;
  })().finally(() => {
    inFlightChunks.delete(chunkName);
  });

  inFlightChunks.set(chunkName, promise);
  return promise;
}

const PDF_WORKER_BLOB_URL_KEY = '__dshBetterLatexPdfWorkerBlobUrl__';
const PDF_WORKER_PROMISE_KEY = '__dshBetterLatexPdfWorkerPromise__';

/**
 * Resolve a Worker-safe URL for `pdf.worker.js`. Wrapping fetched bytes in a `blob:` URL
 * avoids Chromium `SecurityError` when DSH Desktop runs on custom `dsh-app://` protocol.
 * Stored on `globalThis` so `client.js` and lazy `client-pdf.js` share cleanup ownership.
 */
export function resolvePdfWorkerUrl(betterSidebar: any): Promise<string> {
  const g = globalThis as Record<string, any>;
  const custom = g.__dshLatexPdfWorkerSrc__;
  if (typeof custom === 'string' && custom) return Promise.resolve(custom);
  if (typeof g[PDF_WORKER_BLOB_URL_KEY] === 'string' && g[PDF_WORKER_BLOB_URL_KEY]) {
    return Promise.resolve(g[PDF_WORKER_BLOB_URL_KEY]);
  }
  if (g[PDF_WORKER_PROMISE_KEY]) return g[PDF_WORKER_PROMISE_KEY] as Promise<string>;

  const directUrl = resolveLatexHostUrl(betterSidebar, 'better-latex/bundle/pdf.worker.js');
  const pending = fetch(directUrl, { credentials: 'same-origin' })
    .then(async (res) => {
      if (!res.ok) {
        if (g[PDF_WORKER_PROMISE_KEY] === pending) delete g[PDF_WORKER_PROMISE_KEY];
        return directUrl;
      }
      let jsBlob: Blob;
      if (typeof res.blob === 'function') {
        const rawBlob = await res.blob();
        jsBlob = rawBlob.type && rawBlob.type.toLowerCase().includes('javascript')
          ? rawBlob
          : new Blob([rawBlob], { type: 'text/javascript' });
      } else {
        const code = await res.text();
        jsBlob = new Blob([code], { type: 'text/javascript' });
      }
      const blobUrl = URL.createObjectURL(jsBlob);
      g[PDF_WORKER_BLOB_URL_KEY] = blobUrl;
      return blobUrl;
    })
    .catch(() => {
      if (g[PDF_WORKER_PROMISE_KEY] === pending) delete g[PDF_WORKER_PROMISE_KEY];
      return directUrl;
    });

  g[PDF_WORKER_PROMISE_KEY] = pending;
  return pending;
}

export const WORKBENCH_TAB_ID = 'better-latex:workbench';

export interface ActiveEditorHandle {
  inStudio: boolean;
  filePath: string;
  relPath: string;
  getCursor: () => { line: number; column: number };
  insertTemplate: (template: string) => boolean;
  isVisible?: () => boolean;
  isConnected?: () => boolean;
}

const DEFAULT_CONFIG: WorkspaceLatexConfig = {
  defaultRecipe: 'latexmk-xelatex',
  autoBuildMode: 'onChange',
  autoBuildDelayMs: 1200,
  outDir: '',
  pinnedRootFile: '',
  enableChktex: true,
  showBadBoxes: false,
  allowShellEscape: false,
  allowCustomTools: false,
  enableAgentTools: true,
};

const DEFAULT_INDEX: ProjectIndex = {
  rootFile: null,
  activeFile: null,
  expectedPdfFile: null,
  rootReason: 'none',
  candidateRoots: [],
  texFiles: [],
  bibFiles: [],
  linkedBibFiles: [],
  pdfFiles: [],
  outline: [],
  labels: [],
  citations: [],
  macros: [],
  packages: [],
  updatedAt: 0,
};

const DEFAULT_BUILD: BuildState = {
  status: 'idle',
  recipeId: 'latexmk-xelatex',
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

type ForwardBox = SyncTexForwardBox & { nonce: number };

interface BottomTabTree {
  tabs?: { type: string }[];
  children?: BottomTabTree[];
}

function hasBottomWorkbench(node?: BottomTabTree): boolean {
  return Boolean(node?.tabs?.some(tab => tab.type === WORKBENCH_TAB_ID)
    || node?.children?.some(hasBottomWorkbench));
}

export function formatForwardSyncError(error: unknown, t: (key: string) => string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'workbench-unavailable') return t('syncWorkbenchUnavailable');
  if (message === 'no-root-file' || message === 'synctex-not-found') return t('syncDataUnavailable');
  return message;
}

export interface ClientSessionLatexState {
  connected: boolean;
  initialized: boolean;
  hasLatexProject: boolean;
  cwd: string;
  config: WorkspaceLatexConfig;
  recipes: LatexRecipeSpec[];
  build: BuildState;
  diagnostics: LatexDiagnostic[];
  index: ProjectIndex;
  pdfRevision: number;
  fileChangeRevision: number;
  lastChangedFiles: string[];
  lastForwardBox: ForwardBox | null;
  studioForwardBox: ForwardBox | null;
  activeEditorFile: string | null;
}

export function isAbsoluteFsPath(p: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(p);
}

export function toRelativePath(filePath: string, cwd?: string): string {
  const norm = String(filePath ?? '').replaceAll('\\', '/');
  if (!cwd) return norm.replace(/^\.\//, '');
  const normCwd = String(cwd).replaceAll('\\', '/').replace(/\/+$/, '');
  if (norm.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)) {
    return norm.slice(normCwd.length + 1);
  }
  return norm.replace(/^\.\//, '');
}

export function sameLatexPath(left: string, right: string, cwd?: string): boolean {
  const a = toRelativePath(left, cwd);
  const b = toRelativePath(right, cwd);
  const windowsPath = /^(?:[A-Za-z]:|\\)/;
  return [cwd, left, right].some(path => path && windowsPath.test(path))
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

export function resolveWorkspaceAbsPath(cwd: string | undefined, relOrAbs: string): string {
  const clean = String(relOrAbs ?? '').trim();
  if (!clean || !cwd || isAbsoluteFsPath(clean)) return clean;
  const isWinCwd = /^[A-Za-z]:\\/.test(cwd) || cwd.includes('\\');
  const sep = isWinCwd ? '\\' : '/';
  const trimmedCwd = cwd.replace(/[\\/]+$/, '');
  const normRel = clean.replace(/^\.[\\/]/, '').replace(/[\\/]+/g, sep);
  return `${trimmedCwd}${sep}${normRel}`;
}

export class SessionLatexStore {
  private state: ClientSessionLatexState = {
    connected: false,
    initialized: false,
    hasLatexProject: false,
    cwd: '',
    config: DEFAULT_CONFIG,
    recipes: [],
    build: DEFAULT_BUILD,
    diagnostics: [],
    index: DEFAULT_INDEX,
    pdfRevision: 0,
    fileChangeRevision: 0,
    lastChangedFiles: [],
    lastForwardBox: null,
    studioForwardBox: null,
    activeEditorFile: null,
  };
  private listeners = new Set<() => void>();
  private eagerListeners = new Set<() => void>();
  private eventSource: EventSource | null = null;
  private activeEditor: ActiveEditorHandle | null = null;
  private readonly sourceEditors = new Set<ActiveEditorHandle>();
  private readonly studioEditors = new Set<ActiveEditorHandle>();
  private forwardNonce = 0;
  private forwardRequest = 0;
  private lastSentActiveTex = '';

  constructor(
    readonly sessionKey: string,
    private betterSidebar: any,
    private scope: { sessionId?: string; cwd?: string },
  ) {}

  updateScope(betterSidebar: any, scope: { sessionId?: string; cwd?: string }): void {
    this.betterSidebar = betterSidebar;
    if (scope?.sessionId || scope?.cwd) {
      this.scope = {
        sessionId: scope.sessionId ?? this.scope.sessionId,
        cwd: scope.cwd ?? this.scope.cwd,
      };
    }
  }

  getEffectiveCwd(): string {
    return this.scope.cwd || this.state.cwd || '';
  }

  getEffectiveScope(): { sessionId?: string; cwd?: string } {
    const cwd = this.getEffectiveCwd();
    return {
      ...(this.scope.sessionId ? { sessionId: this.scope.sessionId } : {}),
      ...(cwd ? { cwd } : {}),
    };
  }

  getSnapshot = (): ClientSessionLatexState => this.state;

  /**
   * Standard subscription used by LaTeX Workbench / Studio / .tex Editor.
   * Connects SSE immediately and refreshes workspace state.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.eagerListeners.add(listener);
    if (this.eagerListeners.size === 1) {
      this.connectStream();
      void this.refreshState();
    }
    return () => {
      this.listeners.delete(listener);
      this.eagerListeners.delete(listener);
      if (this.listeners.size === 0) {
        this.disconnectStream();
      }
    };
  };

  /**
   * Lazy subscription for standalone PDF viewers: probes workspace state once
   * and ONLY opens an SSE stream if the workspace actually contains `.tex`/`.ltx` files.
   */
  subscribeLazy = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!this.state.initialized && this.eagerListeners.size === 0) {
      void this.refreshState().then(() => {
        if (this.listeners.size > 0 && this.state.hasLatexProject) {
          this.connectStream();
        }
      });
    } else if (this.state.hasLatexProject) {
      this.connectStream();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.disconnectStream();
      }
    };
  };

  private emit(): void {
    for (const l of this.listeners) l();
  }

  private patch(next: Partial<ClientSessionLatexState>): void {
    this.state = { ...this.state, ...next };
    this.emit();
  }

  private isHandleConnected(handle: ActiveEditorHandle | null | undefined): handle is ActiveEditorHandle {
    if (!handle) return false;
    try {
      return handle.isConnected ? handle.isConnected() : true;
    } catch {
      return false;
    }
  }

  private isHandleVisible(handle: ActiveEditorHandle | null | undefined): handle is ActiveEditorHandle {
    if (!this.isHandleConnected(handle)) return false;
    try {
      return handle.isVisible ? handle.isVisible() : true;
    } catch {
      return false;
    }
  }

  private findFallbackEditor(preferVisible: boolean): ActiveEditorHandle | null {
    const all = [...this.studioEditors, ...this.sourceEditors].filter(h => this.isHandleConnected(h));
    if (all.length === 0) return null;
    if (preferVisible) {
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (this.isHandleVisible(all[i])) return all[i];
      }
    }
    return all[all.length - 1] ?? null;
  }

  registerActiveEditor(handle: ActiveEditorHandle, opts?: { focus?: boolean }): () => void {
    const bucket = handle.inStudio ? this.studioEditors : this.sourceEditors;
    bucket.delete(handle);
    bucket.add(handle);
    const shouldPromote = opts?.focus !== false
      || !this.isHandleConnected(this.activeEditor)
      || (this.isHandleVisible(handle) && !this.isHandleVisible(this.activeEditor));
    if (shouldPromote) {
      this.activeEditor = handle;
      this.patch({ activeEditorFile: handle.relPath });
    }
    return () => {
      this.sourceEditors.delete(handle);
      this.studioEditors.delete(handle);
      if (this.activeEditor === handle) {
        const fallback = this.findFallbackEditor(true);
        this.activeEditor = fallback;
        this.patch({ activeEditorFile: fallback?.relPath ?? null });
      }
    };
  }

  focusEditor(handle: ActiveEditorHandle): void {
    const bucket = handle.inStudio ? this.studioEditors : this.sourceEditors;
    if (!bucket.has(handle)) return;
    bucket.delete(handle);
    bucket.add(handle);
    if (this.activeEditor !== handle || this.state.activeEditorFile !== handle.relPath) {
      this.activeEditor = handle;
      this.patch({ activeEditorFile: handle.relPath });
    }
  }

  setEditorVisibility(handle: ActiveEditorHandle, visible: boolean): void {
    const bucket = handle.inStudio ? this.studioEditors : this.sourceEditors;
    if (!bucket.has(handle)) return;
    if (visible) {
      bucket.delete(handle);
      bucket.add(handle);
      if (this.activeEditor !== handle || this.state.activeEditorFile !== handle.relPath) {
        this.activeEditor = handle;
        this.patch({ activeEditorFile: handle.relPath });
      }
      return;
    }
    if (this.activeEditor === handle) {
      const replacement = [...this.studioEditors, ...this.sourceEditors]
        .reverse()
        .find(ed => ed !== handle && this.isHandleVisible(ed));
      if (replacement) {
        this.activeEditor = replacement;
        this.patch({ activeEditorFile: replacement.relPath });
      }
    }
  }

  getActiveEditor(opts?: { preferStudio?: boolean; preferredRelPath?: string }): ActiveEditorHandle | null {
    const cwd = this.getEffectiveCwd();
    const connectedStudio = [...this.studioEditors].filter(ed => this.isHandleConnected(ed));
    const connectedSource = [...this.sourceEditors].filter(ed => this.isHandleConnected(ed));
    const visibleStudio = connectedStudio.filter(ed => this.isHandleVisible(ed));
    const visibleSource = connectedSource.filter(ed => this.isHandleVisible(ed));

    if (opts?.preferStudio && visibleStudio.length > 0) {
      if (opts.preferredRelPath) {
        const matched = [...visibleStudio].reverse().find(ed => sameLatexPath(ed.filePath, opts.preferredRelPath!, cwd));
        if (matched) return matched;
      }
      if (this.activeEditor && visibleStudio.includes(this.activeEditor)) return this.activeEditor;
      return visibleStudio[visibleStudio.length - 1] ?? null;
    }

    if (this.activeEditor && this.isHandleVisible(this.activeEditor)) {
      return this.activeEditor;
    }

    const allVisible = [...visibleStudio, ...visibleSource];
    if (allVisible.length > 0) {
      if (opts?.preferredRelPath) {
        const matched = [...allVisible].reverse().find(ed => sameLatexPath(ed.filePath, opts.preferredRelPath!, cwd));
        if (matched) return matched;
      }
      return allVisible[allVisible.length - 1] ?? null;
    }

    if (this.activeEditor && this.isHandleConnected(this.activeEditor)) {
      return this.activeEditor;
    }
    const allConnected = [...connectedStudio, ...connectedSource];
    if (allConnected.length === 0) return null;
    const preferredPath = opts?.preferredRelPath || this.state.index.activeFile || this.state.index.rootFile;
    if (preferredPath) {
      const matched = [...allConnected].reverse().find(ed => sameLatexPath(ed.filePath, preferredPath, cwd));
      if (matched) return matched;
    }
    return allConnected[allConnected.length - 1] ?? null;
  }

  consumeForwardBox(nonce: number, inStudio: boolean, pdfPath: string): boolean {
    const key = inStudio ? 'studioForwardBox' : 'lastForwardBox';
    const box = this.state[key];
    if (box?.nonce !== nonce || !sameLatexPath(box.pdfPath, pdfPath, this.getEffectiveCwd())) return false;
    this.patch({ [key]: null });
    return true;
  }

  applySnapshot(snap: LatexSessionSnapshot): void {
    if (snap.index?.activeFile) {
      this.lastSentActiveTex = snap.index.activeFile;
    }
    const hasLatexProject = typeof snap.hasLatexProject === 'boolean'
      ? snap.hasLatexProject
      : (snap.index?.texFiles?.length ?? 0) > 0;
    this.patch({
      connected: true,
      initialized: true,
      hasLatexProject,
      cwd: snap.cwd || this.state.cwd,
      config: snap.config,
      recipes: snap.recipes,
      build: snap.build,
      diagnostics: snap.diagnostics,
      index: snap.index,
    });
  }

  private connectStream(): void {
    if (this.eventSource || typeof EventSource === 'undefined') return;
    if ((globalThis as any).__dshLatexDisableSse__) return;
    if (!this.scope.sessionId) return;
    const params = new URLSearchParams();
    params.set('sessionId', this.scope.sessionId);
    const url = `${resolveLatexHostUrl(this.betterSidebar, 'better-latex/api/events')}?${params.toString()}`;
    try {
      const es = new EventSource(url);
      this.eventSource = es;
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as LatexSseEvent;
          this.handleSseEvent(msg);
        } catch { /* ignore malformed frame */ }
      };
      es.onerror = () => {
        this.patch({ connected: false });
      };
    } catch {
      this.eventSource = null;
    }
  }

  private disconnectStream(): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  handleSseEvent(msg: LatexSseEvent): void {
    switch (msg.type) {
      case 'snapshot':
        this.applySnapshot(msg.snapshot);
        break;
      case 'build-state':
        this.patch({ build: msg.build });
        break;
      case 'build-log': {
        const combined = (this.state.build.logTail + msg.chunk).slice(-128_000);
        this.patch({ build: { ...this.state.build, logTail: combined } });
        break;
      }
      case 'diagnostics':
        this.patch({ diagnostics: msg.diagnostics });
        break;
      case 'index':
        if (msg.index.activeFile) this.lastSentActiveTex = msg.index.activeFile;
        this.patch({
          index: msg.index,
          hasLatexProject: (msg.index.texFiles?.length ?? 0) > 0,
        });
        break;
      case 'files-changed':
        this.patch({
          fileChangeRevision: this.state.fileChangeRevision + 1,
          lastChangedFiles: Array.isArray(msg.files) ? msg.files : [],
        });
        break;
      case 'pdf-updated':
        this.patch({
          pdfRevision: this.state.pdfRevision + 1,
          build: { ...this.state.build, pdfPath: msg.pdfPath, pdfMtimeMs: msg.mtimeMs },
        });
        break;
      case 'synctex-forward':
        this.forwardNonce += 1;
        this.patch({ lastForwardBox: { ...msg.box, nonce: this.forwardNonce } });
        break;
    }
  }

  async rpc<T = any>(action: string, payload: Record<string, any> = {}): Promise<T> {
    const previewRpc = (globalThis as any).__dshLatexPreviewRpc__;
    if (typeof previewRpc === 'function') {
      return previewRpc(action, payload, this) as Promise<T>;
    }

    const url = resolveLatexHostUrl(this.betterSidebar, 'better-latex/api/rpc');
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action,
        sessionId: this.scope.sessionId,
        ...payload,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      const err: any = new Error(data?.error || `HTTP ${res.status}`);
      if (data?.code) err.code = data.code;
      throw err;
    }
    return data as T;
  }

  async refreshState(activeFile?: string): Promise<void> {
    try {
      const res = await this.rpc<{ snapshot: LatexSessionSnapshot }>('state', activeFile ? { activeFile } : {});
      if (res?.snapshot) this.applySnapshot(res.snapshot);
    } catch {
      this.patch({ initialized: true });
    }
  }

  async setActiveTexFile(filePath: string): Promise<void> {
    const rel = toRelativePath(filePath, this.getEffectiveCwd());
    if (!rel || !/\.(?:tex|ltx)$/i.test(rel)) return;
    if (rel === this.lastSentActiveTex && this.state.index.activeFile === rel) return;
    this.lastSentActiveTex = rel;
    try {
      const res = await this.rpc<{ snapshot: LatexSessionSnapshot }>('set-active-file', { activeFile: rel });
      if (res?.snapshot) this.applySnapshot(res.snapshot);
    } catch {
      // Ignore transient switch error.
    }
  }

  openFileInEditor(fileRelOrAbs: string, line?: number): void {
    if (!fileRelOrAbs || typeof this.betterSidebar?.openFile !== 'function') return;
    const effScope = this.getEffectiveScope();
    const targetPath = resolveWorkspaceAbsPath(effScope.cwd, fileRelOrAbs);
    const title = String(fileRelOrAbs).replaceAll('\\', '/').split('/').pop();
    this.betterSidebar.openFile(
      effScope,
      targetPath,
      title,
      typeof line === 'number' && line >= 1 ? { line } : undefined,
    );
    if (/\.(?:tex|ltx)$/i.test(fileRelOrAbs)) {
      void this.setActiveTexFile(fileRelOrAbs);
    }
  }

  async triggerBuild(opts: { rootFile?: string; recipeId?: string } = {}): Promise<void> {
    const rootFile = opts.rootFile || this.state.index.rootFile || undefined;
    await this.rpc('build', { ...(rootFile ? { rootFile } : {}), ...(opts.recipeId ? { recipeId: opts.recipeId } : {}) });
  }

  async cancelBuild(): Promise<void> {
    await this.rpc('cancel');
  }

  async cleanAux(): Promise<string[]> {
    const res = await this.rpc<{ removed: string[] }>('clean', {
      ...(this.state.index.rootFile ? { rootFile: this.state.index.rootFile } : {}),
    });
    return res.removed ?? [];
  }

  async fetchWordCount(): Promise<WordCountResult> {
    const res = await this.rpc<{ counts: WordCountResult }>('word-count', {
      ...(this.state.index.rootFile ? { rootFile: this.state.index.rootFile } : {}),
    });
    return res.counts;
  }

  async updateConfig(patch: Partial<WorkspaceLatexConfig>): Promise<void> {
    const res = await this.rpc<{ snapshot: LatexSessionSnapshot }>('set-config', patch);
    if (res?.snapshot) this.applySnapshot(res.snapshot);
  }

  async requestForwardSync(opts?: {
    file?: string;
    line?: number;
    column?: number;
    sourceHeader?: boolean;
    revealWorkbench?: boolean;
  }): Promise<void> {
    const request = ++this.forwardRequest;
    const scope = this.getEffectiveScope();
    const canOpenWorkbench = () => typeof this.betterSidebar?.openTab === 'function'
      && this.betterSidebar.isTabEnabled?.(WORKBENCH_TAB_ID) !== false;
    if (opts?.revealWorkbench && !canOpenWorkbench()) throw new Error('workbench-unavailable');

    const activeEd = this.getActiveEditor();
    const file = opts?.file || activeEd?.relPath || this.state.index.activeFile || this.state.index.rootFile;
    if (!file) throw new Error('no-root-file');
    const matchesFile = (ed: ActiveEditorHandle) => sameLatexPath(ed.filePath, file, scope.cwd);
    const ed = opts?.sourceHeader
      ? [...this.sourceEditors].reverse().find(matchesFile)
      : (activeEd && matchesFile(activeEd)
        ? activeEd
        : [...this.studioEditors, ...this.sourceEditors].reverse().find(matchesFile));
    const cursor = ed && matchesFile(ed) ? ed.getCursor() : { line: 1, column: 1 };
    const line = opts?.line ?? cursor.line;
    const column = opts?.column ?? cursor.column;

    let res;
    try {
      res = await this.rpc<{ box: SyncTexForwardBox }>('synctex-forward', {
        file: toRelativePath(file, scope.cwd), line, column, broadcast: false,
      });
    } catch (error) {
      if (request !== this.forwardRequest) return;
      throw error;
    }
    if (request !== this.forwardRequest) return;
    if (!res?.box) throw new Error('synctex-not-found');
    if (opts?.revealWorkbench) {
      if (!canOpenWorkbench()) throw new Error('workbench-unavailable');
      const snap = this.betterSidebar.getSnapshot?.();
      const reuseBottom = snap?.sessionId === scope.sessionId && hasBottomWorkbench(snap?.state?.bottomSplits);
      this.betterSidebar.openTab(
        { type: WORKBENCH_TAB_ID, ...(reuseBottom ? { target: 'bottom' } : {}) },
        scope.sessionId ? scope : undefined,
      );
    }
    this.patch({ studioForwardBox: { ...res.box, nonce: ++this.forwardNonce } });
  }

  resolveDefaultTargetPdf(): string | null {
    return (
      this.state.index.expectedPdfFile
      || this.state.index.pdfFiles[0]
      || this.state.build.pdfPath
      || (this.state.index.rootFile ? this.state.index.rootFile.replace(/\.(?:tex|ltx)$/i, '.pdf') : null)
    );
  }

  revealWorkbenchPdf(pdfPathOverride?: string): void {
    const scope = this.getEffectiveScope();
    if (typeof this.betterSidebar?.openTab !== 'function') return;
    if (this.betterSidebar.isTabEnabled?.(WORKBENCH_TAB_ID) === false) return;
    const snap = this.betterSidebar.getSnapshot?.();
    const reuseBottom = snap?.sessionId === scope.sessionId && hasBottomWorkbench(snap?.state?.bottomSplits);
    this.betterSidebar.openTab(
      { type: WORKBENCH_TAB_ID, ...(reuseBottom ? { target: 'bottom' } : {}) },
      scope.sessionId ? scope : undefined,
    );
    const pdfRelOrAbs = pdfPathOverride || this.resolveDefaultTargetPdf();
    if (pdfRelOrAbs) {
      const pdfRel = toRelativePath(pdfRelOrAbs, scope.cwd);
      this.patch({
        studioForwardBox: {
          pdfPath: pdfRel,
          page: 1,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          nonce: ++this.forwardNonce,
        },
      });
    }
  }

  openPdfToSide(pdfPathOverride?: string): void {
    const pdfRelOrAbs = pdfPathOverride || this.resolveDefaultTargetPdf();
    if (!pdfRelOrAbs || typeof this.betterSidebar?.openTab !== 'function') return;
    const effScope = this.getEffectiveScope();
    const absPdfPath = resolveWorkspaceAbsPath(effScope.cwd, pdfRelOrAbs);
    const title = String(pdfRelOrAbs).replaceAll('\\', '/').split('/').pop();
    this.betterSidebar.openTab(
      {
        type: 'editor',
        path: absPdfPath,
        title,
        target: 'side',
      },
      effScope.sessionId ? effScope : undefined,
    );
  }

  dispose(): void {
    this.forwardRequest += 1;
    this.sourceEditors.clear();
    this.studioEditors.clear();
    this.activeEditor = null;
    this.disconnectStream();
    this.listeners.clear();
    this.eagerListeners.clear();
  }
}

export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key)
      || !Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    ) {
      return false;
    }
  }
  return true;
}

export function useLatexSelector<T>(
  store: SessionLatexStore,
  selector: (state: ClientSessionLatexState) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
  opts?: { lazy?: boolean },
): T {
  const selectorRef = React.useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = React.useRef(isEqual);
  isEqualRef.current = isEqual;
  const cacheRef = React.useRef<{
    store?: SessionLatexStore;
    hasValue: boolean;
    state?: ClientSessionLatexState;
    value?: T;
  }>({ hasValue: false });

  const getSnapshot = React.useCallback((): T => {
    const nextState = store.getSnapshot();
    const cache = cacheRef.current;
    if (cache.store === store && cache.hasValue && cache.state === nextState) {
      return cache.value as T;
    }
    const nextValue = selectorRef.current(nextState);
    if (cache.store === store && cache.hasValue && isEqualRef.current(cache.value as T, nextValue)) {
      cache.state = nextState;
      return cache.value as T;
    }
    cache.store = store;
    cache.hasValue = true;
    cache.state = nextState;
    cache.value = nextValue;
    return nextValue;
  }, [store]);

  const subscribe = opts?.lazy ? store.subscribeLazy : store.subscribe;
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const sessionStores = new Map<string, SessionLatexStore>();

function normalizeStoreCwdKey(cwd?: string): string {
  const clean = String(cwd ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (!clean) return '';
  return /^[a-z]:/i.test(clean) ? clean.toLowerCase() : clean;
}

export function getSessionLatexStore(
  betterSidebar: any,
  scope?: { sessionId?: string; cwd?: string },
): SessionLatexStore {
  const sessionId = scope?.sessionId ? String(scope.sessionId).trim() : '';
  const normCwd = normalizeStoreCwdKey(scope?.cwd);
  if (!sessionId && normCwd) {
    for (const existing of sessionStores.values()) {
      const existingCwd = normalizeStoreCwdKey(existing.getEffectiveCwd());
      if (existingCwd && existingCwd === normCwd) {
        existing.updateScope(betterSidebar, scope ?? {});
        return existing;
      }
    }
  }
  const key = sessionId || normCwd || 'default';
  let store = sessionStores.get(key);
  if (!store) {
    store = new SessionLatexStore(key, betterSidebar, scope ?? {});
    sessionStores.set(key, store);
  } else {
    store.updateScope(betterSidebar, scope ?? {});
  }
  return store;
}

export function disposeAllSessionStores(): void {
  for (const s of sessionStores.values()) s.dispose();
  sessionStores.clear();
  const g = globalThis as Record<string, any>;
  const blobUrl = g[PDF_WORKER_BLOB_URL_KEY];
  if (typeof blobUrl === 'string' && blobUrl) {
    try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
  }
  delete g[PDF_WORKER_BLOB_URL_KEY];
  delete g[PDF_WORKER_PROMISE_KEY];
}

const SYNC_BUS_EXPORTS = {
  WORKBENCH_TAB_ID,
  SessionLatexStore,
  disposeAllSessionStores,
  formatForwardSyncError,
  getSessionLatexStore,
  isAbsoluteFsPath,
  loadLatexChunk,
  loadOutlineLatexMath,
  loadSharedLatexMath,
  resolvePdfWorkerUrl,
  resolveWorkspaceAbsPath,
  sameLatexPath,
  shallowEqual,
  toRelativePath,
  useLatexSelector,
};
