import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SNIPPET_TEMPLATES, SYMBOL_GROUPS } from '../shared/symbols-catalog.js';
import type { LatexDiagnostic, OutlineNode, WordCountResult } from '../shared/types.js';
import { deliverTextToComposer, formatDiagnosticsFixPrompt } from './composer-bridge.js';
import {
  ChevronRightIcon,
  CleanIcon,
  CloseIcon,
  FileIcon,
  FolderOpenIcon,
  PinIcon,
  PlayIcon,
  SparkleIcon,
  StopIcon,
  SyncIcon,
  WordCountIcon,
} from './icons.js';
import {
  formatForwardSyncError,
  getSessionLatexStore,
  loadLatexChunk,
  useLatexSelector,
  type SessionLatexStore,
} from './sync-bus.js';

type TopNavKey = 'build' | 'problems' | 'citations';

interface DrawerMemory {
  outline: boolean;
  log: boolean;
  symbols: boolean;
  userTouchedLog: boolean;
}

const sessionDrawerMemory = new Map<string, DrawerMemory>();

function getDrawerMemory(sessionKey: string): DrawerMemory {
  let mem = sessionDrawerMemory.get(sessionKey);
  if (!mem) {
    mem = { outline: true, log: false, symbols: false, userTouchedLog: false };
    sessionDrawerMemory.set(sessionKey, mem);
  }
  return mem;
}

interface FlattenedOutlineRow {
  node: OutlineNode;
  level: number;
}

function flattenOutline(nodes: OutlineNode[], level = 0, out: FlattenedOutlineRow[] = []): FlattenedOutlineRow[] {
  for (const node of nodes) {
    out.push({ node, level });
    if (node.children.length > 0) {
      flattenOutline(node.children, level + 1, out);
    }
  }
  return out;
}

function outlineKindBadge(kind: OutlineNode['kind']): string {
  switch (kind) {
    case 'part': return 'PT';
    case 'chapter': return 'CH';
    case 'section': return '§';
    case 'subsection': return '§§';
    case 'subsubsection': return '§§§';
    case 'figure': return 'FIG';
    case 'table': return 'TAB';
    case 'equation': return 'EQ';
    case 'todo': return 'TODO';
    default: return '•';
  }
}

function CollapsibleDrawer(props: {
  open: boolean;
  onToggle: () => void;
  title: string;
  badge?: ReactNode;
  rightSlot?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`dbl-accordion${props.open ? ' is-open' : ''}${props.className ? ` ${props.className}` : ''}`}>
      <div
        className="dbl-accordion-header"
        role="button"
        tabIndex={0}
        aria-expanded={props.open}
        onClick={props.onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            props.onToggle();
          }
        }}
      >
        <div className="dbl-accordion-title">
          <span className="dbl-accordion-chevron">
            <ChevronRightIcon size={11} />
          </span>
          <span>{props.title}</span>
          {props.badge}
        </div>
        {props.rightSlot && (
          <div className="dbl-accordion-right" onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
            {props.rightSlot}
          </div>
        )}
      </div>
      {props.open && <div className="dbl-accordion-body">{props.children}</div>}
    </section>
  );
}

const BuildLogConsole = memo(function BuildLogConsole(props: {
  store: SessionLatexStore;
  emptyText: string;
}) {
  const logTail = useLatexSelector(props.store, s => s.build.logTail, Object.is);
  return (
    <pre className="dbl-log-box">
      {logTail || props.emptyText}
    </pre>
  );
});

export const LatexWorkbenchPanel = memo(function LatexWorkbenchPanel(props: {
  betterSidebar: any;
  scope: { sessionId?: string; cwd?: string };
  contexts: any[];
  onOpenFileInStudio?: (fileRel: string, line?: number) => void;
  onOpenPdfInStudio?: (pdfRel?: string) => void;
  onInsertTemplate?: (latexTemplate: string) => boolean;
  t: (key: string) => string;
}) {
  const { betterSidebar, scope, contexts, onOpenFileInStudio, onOpenPdfInStudio, onInsertTemplate, t } = props;
  const store = useMemo(() => getSessionLatexStore(betterSidebar, scope), [betterSidebar, scope?.sessionId, scope?.cwd]);
  // Select everything except build.logTail so streaming log chunks only re-render BuildLogConsole
  const state = useLatexSelector(store, s => ({
    config: s.config,
    recipes: s.recipes,
    diagnostics: s.diagnostics,
    index: s.index,
    buildStatus: s.build.status,
    buildRecipeId: s.build.recipeId,
    buildStepIndex: s.build.stepIndex,
    buildStepTotal: s.build.stepTotal,
    buildCurrentTool: s.build.currentTool,
    buildDurationMs: s.build.durationMs,
  }));
  const drawerMem = getDrawerMemory(store.sessionKey);

  const [nav, setNav] = useState<TopNavKey>('build');
  const [texFilter, setTexFilter] = useState('');
  const [selectedTex, setSelectedTex] = useState('');

  const [outlineOpen, setOutlineOpen] = useState(() => drawerMem.outline);
  const [logOpen, setLogOpen] = useState(() => drawerMem.log);
  const [symbolsOpen, setSymbolsOpen] = useState(() => drawerMem.symbols);

  const [outlineQuery, setOutlineQuery] = useState('');
  const [outlineKindFilter, setOutlineKindFilter] = useState<'all' | 'sections' | 'floats' | 'equations' | 'todos'>('all');
  const [hoveredEquation, setHoveredEquation] = useState<{
    id: string;
    latex: string;
    label?: string;
    html: string | null;
    top: number;
    left: number;
  } | null>(null);
  const mathRendererRef = useRef<((latex: string, displayMode?: boolean) => string | null) | null>(null);
  const [bibQuery, setBibQuery] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [wordCount, setWordCount] = useState<WordCountResult | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const currentProjectTex = state.index.activeFile || state.index.rootFile || state.index.texFiles[0] || '';
  useEffect(() => {
    if (currentProjectTex && (!selectedTex || !state.index.texFiles.includes(selectedTex))) {
      setSelectedTex(currentProjectTex);
    }
  }, [currentProjectTex, selectedTex, state.index.texFiles]);

  const prevActiveFileRef = useRef(state.index.activeFile);
  useEffect(() => {
    if (state.index.activeFile && state.index.activeFile !== prevActiveFileRef.current) {
      prevActiveFileRef.current = state.index.activeFile;
      setSelectedTex(state.index.activeFile);
    }
  }, [state.index.activeFile]);

  const prevBuildStatusRef = useRef(state.buildStatus);
  useEffect(() => {
    const prev = prevBuildStatusRef.current;
    const cur = state.buildStatus;
    prevBuildStatusRef.current = cur;
    if (prev !== cur) {
      if (cur === 'running' || cur === 'error') {
        drawerMem.log = true;
        setLogOpen(true);
      }
    }
  }, [state.buildStatus, drawerMem]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const errorDiagnostics = useMemo(
    () => state.diagnostics.filter(d => d.severity === 'error'),
    [state.diagnostics],
  );

  const filteredTexFiles = useMemo(() => {
    const q = texFilter.trim().toLowerCase();
    if (!q) return state.index.texFiles;
    return state.index.texFiles.filter(f => f.toLowerCase().includes(q));
  }, [state.index.texFiles, texFilter]);

  const effectiveSelectedTex = filteredTexFiles.includes(selectedTex)
    ? selectedTex
    : (filteredTexFiles[0] ?? '');

  const flattenedOutline = useMemo(() => {
    const all = flattenOutline(state.index.outline);
    const q = outlineQuery.trim().toLowerCase();
    return all.filter(({ node }) => {
      if (
        outlineKindFilter === 'sections'
        && (node.kind === 'figure' || node.kind === 'table' || node.kind === 'equation' || node.kind === 'todo')
      ) {
        return false;
      }
      if (outlineKindFilter === 'floats' && node.kind !== 'figure' && node.kind !== 'table') {
        return false;
      }
      if (outlineKindFilter === 'equations' && node.kind !== 'equation') {
        return false;
      }
      if (outlineKindFilter === 'todos' && node.kind !== 'todo') {
        return false;
      }
      if (!q) return true;
      return (
        node.title.toLowerCase().includes(q)
        || node.file.toLowerCase().includes(q)
        || (node.label?.toLowerCase().includes(q) ?? false)
        || (node.mathLatex?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [state.index.outline, outlineQuery, outlineKindFilter]);

  const handleEquationHover = useCallback((node: OutlineNode, targetEl: HTMLElement) => {
    if (node.kind !== 'equation' || !node.mathLatex) {
      setHoveredEquation(null);
      return;
    }
    const rect = targetEl.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const popWidth = 310;
    const left = Math.max(8, Math.min(vw - popWidth - 8, rect.left));
    const showAbove = rect.bottom + 110 > vh && rect.top > 120;
    const top = showAbove ? Math.max(8, rect.top - 96) : Math.min(vh - 90, rect.bottom + 6);

    const existingRenderer = mathRendererRef.current;
    const immediateHtml = existingRenderer ? existingRenderer(node.mathLatex, true) : null;
    setHoveredEquation({
      id: node.id,
      latex: node.mathLatex,
      label: node.label,
      html: immediateHtml,
      top,
      left,
    });

    if (!existingRenderer) {
      void loadLatexChunk<{ renderLatexMathToHtml?: (latex: string, displayMode?: boolean) => string | null }>('editor', betterSidebar)
        .then((mod) => {
          if (typeof mod?.renderLatexMathToHtml !== 'function') return;
          mathRendererRef.current = mod.renderLatexMathToHtml;
          const rendered = mod.renderLatexMathToHtml(node.mathLatex!, true);
          setHoveredEquation(cur => (cur && cur.id === node.id ? { ...cur, html: rendered } : cur));
        })
        .catch(() => {});
    }
  }, [betterSidebar]);

  const filteredCitations = useMemo(() => {
    const q = bibQuery.trim().toLowerCase();
    if (!q) return state.index.citations;
    return state.index.citations.filter(c =>
      c.key.toLowerCase().includes(q)
      || c.title.toLowerCase().includes(q)
      || c.author.toLowerCase().includes(q)
      || c.year.includes(q),
    );
  }, [state.index.citations, bibQuery]);

  const jumpToSource = useCallback((fileRel: string, line?: number) => {
    if (onOpenFileInStudio) onOpenFileInStudio(fileRel, line);
    else store.openFileInEditor(fileRel, line);
  }, [onOpenFileInStudio, store]);

  const handleSelectTexChange = useCallback((nextTex: string) => {
    setSelectedTex(nextTex);
    if (nextTex) {
      void store.setActiveTexFile(nextTex);
    }
  }, [store]);

  const handleOpenSelectedTex = useCallback(() => {
    if (!effectiveSelectedTex) return;
    if (onOpenFileInStudio) onOpenFileInStudio(effectiveSelectedTex);
    else store.openFileInEditor(effectiveSelectedTex);
  }, [onOpenFileInStudio, store, effectiveSelectedTex]);

  const isPinned = Boolean(state.config.pinnedRootFile);
  const handleTogglePinRoot = useCallback(() => {
    if (isPinned) {
      void store.updateConfig({ pinnedRootFile: '' });
    } else {
      const targetRoot = state.index.rootFile || effectiveSelectedTex;
      if (targetRoot) {
        void store.updateConfig({ pinnedRootFile: targetRoot });
      }
    }
  }, [isPinned, store, state.index.rootFile, effectiveSelectedTex]);

  const handleInsertOrCopy = useCallback((latexTemplate: string) => {
    if (onInsertTemplate && onInsertTemplate(latexTemplate)) {
      setToast(t('insertedAtCursor'));
      return;
    }
    const activeEd = store.getActiveEditor();
    if (activeEd && activeEd.insertTemplate(latexTemplate)) {
      setToast(t('insertedAtCursor'));
      return;
    }
    const clean = latexTemplate.replace(/\$SELECTION/g, '').replace(/\$1/g, '');
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(clean).catch(() => {});
    }
    setToast(t('copiedSymbol').replace('{code}', clean.split('\n')[0]));
  }, [onInsertTemplate, store, t]);

  const handleFixDiagnostics = useCallback((diags: LatexDiagnostic[]) => {
    if (diags.length === 0) return;
    const prompt = formatDiagnosticsFixPrompt(diags, state.index.rootFile);
    const channel = deliverTextToComposer(contexts, scope?.sessionId, prompt);
    setToast(channel === 'composer' ? t('sentToChat') : t('copiedFallback'));
  }, [contexts, scope?.sessionId, state.index.rootFile, t]);

  const handleCleanAux = useCallback(async () => {
    setBusyAction(true);
    try {
      const removed = await store.cleanAux();
      setToast(t('cleanDone').replace('{count}', String(removed.length)));
    } catch (err: any) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }, [store, t]);

  const handleWordCount = useCallback(async () => {
    setBusyAction(true);
    try {
      const wc = await store.fetchWordCount();
      setWordCount(wc);
    } catch (err: any) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }, [store]);

  const isRunning = state.buildStatus === 'running';
  const statusDotTone = isRunning
    ? 'warn'
    : state.buildStatus === 'success'
      ? 'pass'
      : state.buildStatus === 'error'
        ? 'critical'
        : undefined;

  const statusText = isRunning
    ? `${t('statusRunning')} (${state.buildStepIndex}/${Math.max(1, state.buildStepTotal)} ${state.buildCurrentTool ?? ''})`
    : state.buildStatus === 'success'
      ? `${t('statusSuccess')}${state.buildDurationMs ? ` · ${(state.buildDurationMs / 1000).toFixed(1)}s` : ''}`
      : state.buildStatus === 'error'
        ? t('statusError')
        : state.buildStatus === 'cancelled'
          ? t('statusCancelled')
          : t('statusIdle');

  return (
    <div className="dbl-root">
      <nav className="dbl-nav dsh-topbar" role="tablist">
        <div className="dsh-tabs">
          <button
            type="button"
            role="tab"
            aria-selected={nav === 'build'}
            className="dsh-tab"
            data-active={String(nav === 'build')}
            onClick={() => setNav('build')}
          >
            <span>{t('navBuild')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={nav === 'problems'}
            className="dsh-tab"
            data-active={String(nav === 'problems')}
            onClick={() => setNav('problems')}
          >
            <span>{t('navProblems')}</span>
            <span className={`dbl-pill-count ${errorDiagnostics.length > 0 ? 'is-err' : ''}`}>
              {state.diagnostics.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={nav === 'citations'}
            className="dsh-tab"
            data-active={String(nav === 'citations')}
            onClick={() => setNav('citations')}
          >
            <span>{t('navCitations')}</span>
            <span className="dbl-pill-count">{state.index.citations.length}</span>
          </button>
        </div>
      </nav>

      {toast && <div className="dbl-toast dbl-toast-pinned" role="status">{toast}</div>}

      <div className="dbl-body">

        {nav === 'build' && (
          <>
            <div className="dbl-card">
              <div className="dbl-root-header">
                <div className="dbl-row">
                  <span className="dbl-label">{t('texExplorerLabel')}</span>
                  <button
                    type="button"
                    className={`dbl-btn dbl-btn-sm dbl-icon-btn ${isPinned ? 'is-primary' : ''}`}
                    title={isPinned ? t('btnUnpinRoot') : t('btnPinRoot')}
                    disabled={!state.index.rootFile && !effectiveSelectedTex}
                    onClick={handleTogglePinRoot}
                  >
                    <PinIcon size={12} />
                  </button>
                </div>
                <div
                  className="dbl-root-pill"
                  title={state.index.rootFile ? `${isPinned ? t('rootPinned') : t('rootAuto')} · ${state.index.rootFile}` : t('rootNone')}
                >
                  <span className={`dbl-root-mode ${isPinned ? 'is-pinned' : ''}`}>
                    {isPinned ? t('rootPinned') : t('rootAuto')}
                  </span>
                  {state.index.rootFile && (
                    <>
                      <span className="dbl-root-sep" aria-hidden="true">·</span>
                      <span className="dbl-root-path">{state.index.rootFile}</span>
                    </>
                  )}
                </div>
              </div>

              {state.index.texFiles.length > 3 && (
                <input
                  type="search"
                  className="dbl-input"
                  placeholder={t('texFilterPlaceholder')}
                  value={texFilter}
                  onChange={e => setTexFilter(e.target.value)}
                />
              )}

              <select
                className="dbl-select"
                value={effectiveSelectedTex}
                onChange={e => handleSelectTexChange(e.target.value)}
              >
                {filteredTexFiles.length === 0 && (
                  <option value="">{t('rootNone')}</option>
                )}
                {filteredTexFiles.map(f => (
                  <option key={f} value={f}>{f}</option>
                ))}
              </select>

              <div className="dbl-row" style={{ marginTop: 2 }}>
                <span className="dbl-label">{t('recipeLabel')}</span>
                <span className="dbl-status-chip">
                  <span
                    className="dsh-sdot"
                    data-tone={statusDotTone}
                    data-pending={isRunning ? 'true' : undefined}
                    aria-hidden="true"
                  />
                  <span>{statusText}</span>
                </span>
              </div>
              <select
                className="dbl-select"
                value={state.buildRecipeId || state.config.defaultRecipe}
                onChange={e => void store.updateConfig({ defaultRecipe: e.target.value })}
              >
                {state.recipes.map((r) => {
                  const tags: string[] = [];
                  if (r.requiresShellEscape && !state.config.allowShellEscape) tags.push(t('shellEscapeTag'));
                  if (r.requiresCustomTools && !state.config.allowCustomTools) tags.push(t('customToolsTag'));
                  return (
                    <option key={r.id} value={r.id}>
                      {r.label}{tags.length > 0 ? ` (${tags.join(' · ')})` : ''}
                    </option>
                  );
                })}
              </select>

              <div className="dbl-actions-grid">
                {!isRunning ? (
                  <button
                    type="button"
                    className="dbl-btn is-primary is-span-full"
                    disabled={!state.index.rootFile}
                    onClick={() => void store.triggerBuild()}
                  >
                    <PlayIcon size={13} />
                    <span>{t('btnBuild')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="dbl-btn is-danger is-span-full"
                    onClick={() => void store.cancelBuild()}
                  >
                    <StopIcon size={13} />
                    <span>{t('btnStop')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="dbl-btn"
                  disabled={!effectiveSelectedTex}
                  onClick={handleOpenSelectedTex}
                >
                  <FolderOpenIcon size={13} />
                  <span>{t('btnOpenTex')}</span>
                </button>
                <button
                  type="button"
                  className="dbl-btn"
                  disabled={!state.index.rootFile}
                  onClick={() =>
                    void store
                      .requestForwardSync({ revealWorkbench: !onOpenPdfInStudio })
                      .catch(error => setToast(formatForwardSyncError(error, t)))
                  }
                >
                  <SyncIcon size={13} />
                  <span>{t('btnSyncForward')}</span>
                </button>
                <button
                  type="button"
                  className="dbl-btn"
                  disabled={busyAction || !state.index.rootFile}
                  onClick={() => void handleCleanAux()}
                >
                  <CleanIcon size={13} />
                  <span>{t('btnCleanAux')}</span>
                </button>
                <button
                  type="button"
                  className="dbl-btn"
                  disabled={busyAction || !state.index.rootFile}
                  onClick={() => void handleWordCount()}
                >
                  <WordCountIcon size={13} />
                  <span>{t('btnWordCount')}</span>
                </button>
              </div>
            </div>

            {wordCount && (
              <div className="dbl-card">
                <div className="dbl-row">
                  <span className="dbl-label">{t('wordCountTitle')} ({wordCount.source})</span>
                  <button type="button" className="dbl-btn dbl-btn-sm dbl-icon-btn" onClick={() => setWordCount(null)}>
                    <CloseIcon size={11} />
                  </button>
                </div>
                <div className="dbl-row"><span>{t('wcText')}</span><strong>{wordCount.wordsInText}</strong></div>
                <div className="dbl-row"><span>{t('wcHeaders')}</span><strong>{wordCount.wordsInHeaders}</strong></div>
                <div className="dbl-row"><span>{t('wcCaptions')}</span><strong>{wordCount.wordsInCaptions}</strong></div>
                <div className="dbl-row">
                  <span>{t('wcMath')}</span>
                  <strong>{wordCount.mathInline} / {wordCount.mathDisplay}</strong>
                </div>
                <div className="dbl-row" style={{ borderTop: '1px solid var(--dbl-border)', paddingTop: 6 }}>
                  <span>{t('wcTotal')}</span>
                  <strong>{wordCount.total}</strong>
                </div>
              </div>
            )}

            <CollapsibleDrawer
              open={outlineOpen}
              onToggle={() => {
                const next = !outlineOpen;
                drawerMem.outline = next;
                setOutlineOpen(next);
              }}
              title={t('navOutline')}
              className="dbl-outline-drawer"
              badge={<span className="dbl-pill-count">{flattenedOutline.length}</span>}
              rightSlot={
                state.index.rootFile ? (
                  <span className="dbl-tree-meta" title={state.index.rootFile}>{state.index.rootFile}</span>
                ) : undefined
              }
            >
              <input
                type="search"
                className="dbl-input"
                placeholder={t('outlineFilterPlaceholder')}
                value={outlineQuery}
                onChange={e => setOutlineQuery(e.target.value)}
              />
              <div className="dbl-row" style={{ justifyContent: 'flex-start', flexWrap: 'wrap' }}>
                {(['all', 'sections', 'floats', 'equations', 'todos'] as const).map(k => (
                  <button
                    key={k}
                    type="button"
                    className={`dbl-btn dbl-btn-sm ${outlineKindFilter === k ? 'is-primary' : ''}`}
                    onClick={() => setOutlineKindFilter(k)}
                  >
                    {t(
                      k === 'all'
                        ? 'filterAll'
                        : k === 'sections'
                          ? 'filterSections'
                          : k === 'floats'
                            ? 'filterFloats'
                            : k === 'equations'
                              ? 'filterEquations'
                              : 'filterTodos',
                    )}
                  </button>
                ))}
              </div>
              {flattenedOutline.length === 0 ? (
                <div className="dbl-label">{t('outlineEmpty')}</div>
              ) : (
                <ul className="dbl-tree-list" onMouseLeave={() => setHoveredEquation(null)}>
                  {flattenedOutline.map(({ node, level }) => (
                    <li key={node.id}>
                      <button
                        type="button"
                        className="dbl-tree-item"
                        style={{ paddingInlineStart: `${8 + level * 12}px` }}
                        onClick={() => {
                          setHoveredEquation(null);
                          jumpToSource(node.file, node.line);
                        }}
                        onMouseEnter={e => handleEquationHover(node, e.currentTarget)}
                        onMouseLeave={() => setHoveredEquation(cur => (cur?.id === node.id ? null : cur))}
                        onFocus={e => handleEquationHover(node, e.currentTarget)}
                        onBlur={() => setHoveredEquation(cur => (cur?.id === node.id ? null : cur))}
                        title={node.kind === 'equation' && node.mathLatex ? `${node.file}:${node.line}\n${node.mathLatex}` : `${node.file}:${node.line}`}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <span className={`dbl-badge${node.kind === 'equation' ? ' dbl-badge-eq' : ''}`} style={{ marginRight: 6 }}>
                            {outlineKindBadge(node.kind)}
                          </span>
                          {node.title}
                        </span>
                        <span className="dbl-tree-meta">
                          {node.file.split('/').pop()}:{node.line}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {hoveredEquation && (
                <div
                  className="dbl-outline-math-popover dbl-hover-math"
                  style={{ top: `${hoveredEquation.top}px`, left: `${hoveredEquation.left}px` }}
                  role="tooltip"
                >
                  {hoveredEquation.label && (
                    <div className="dbl-outline-math-label">{hoveredEquation.label}</div>
                  )}
                  {hoveredEquation.html ? (
                    <div
                      className="dbl-outline-math-rendered"
                      // Safe: generated locally via KaTeX with `trust: false`
                      dangerouslySetInnerHTML={{ __html: hoveredEquation.html }}
                    />
                  ) : (
                    <code className="dbl-outline-math-raw">{hoveredEquation.latex}</code>
                  )}
                </div>
              )}
            </CollapsibleDrawer>

            <CollapsibleDrawer
              open={logOpen}
              onToggle={() => {
                const next = !logOpen;
                drawerMem.log = next;
                drawerMem.userTouchedLog = true;
                setLogOpen(next);
              }}
              title={t('logConsoleTitle')}
              badge={
                <span className="dbl-status-chip">
                  <span
                    className="dsh-sdot"
                    data-tone={statusDotTone}
                    data-pending={isRunning ? 'true' : undefined}
                    aria-hidden="true"
                  />
                  <span>{statusText}</span>
                </span>
              }
              rightSlot={
                errorDiagnostics.length > 0 ? (
                  <button
                    type="button"
                    className="dbl-btn dbl-btn-sm is-danger"
                    onClick={() => handleFixDiagnostics(errorDiagnostics)}
                  >
                    <SparkleIcon size={11} />
                    <span>{t('fixInChat')} ({errorDiagnostics.length})</span>
                  </button>
                ) : undefined
              }
            >
              <BuildLogConsole store={store} emptyText={t('logEmpty')} />
            </CollapsibleDrawer>

            <CollapsibleDrawer
              open={symbolsOpen}
              onToggle={() => {
                const next = !symbolsOpen;
                drawerMem.symbols = next;
                setSymbolsOpen(next);
              }}
              title={t('navSymbols')}
            >
              {SYMBOL_GROUPS.map(group => (
                <div key={group.id} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span className="dbl-label">{t(group.titleKey)}</span>
                  <div className="dbl-sym-grid">
                    {group.items.map(item => (
                      <button
                        key={item.latex}
                        type="button"
                        className="dbl-sym-cell"
                        title={item.latex}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => handleInsertOrCopy(item.latex)}
                      >
                        {item.glyph}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 4 }}>
                <span className="dbl-label">{t('snippetsTitle')}</span>
                <div className="dbl-actions-grid">
                  {SNIPPET_TEMPLATES.map(snip => (
                    <button
                      key={snip.id}
                      type="button"
                      className="dbl-btn dbl-btn-sm"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => handleInsertOrCopy(snip.template)}
                    >
                      + {snip.label}
                    </button>
                  ))}
                </div>
              </div>
            </CollapsibleDrawer>
          </>
        )}

        {nav === 'problems' && (
          <>
            {errorDiagnostics.length > 0 && (
              <button
                type="button"
                className="dbl-btn is-primary"
                onClick={() => handleFixDiagnostics(errorDiagnostics)}
              >
                <SparkleIcon size={12} />
                <span>{t('fixAllInChat')} ({errorDiagnostics.length})</span>
              </button>
            )}
            {state.diagnostics.length === 0 ? (
              <div className="dbl-card">
                <span className="dbl-label">{t('problemsEmpty')}</span>
              </div>
            ) : (
              state.diagnostics.map(d => (
                <div key={d.id} className={`dbl-diag-card is-${d.severity}`}>
                  <div className="dbl-row">
                    <button
                      type="button"
                      className="dbl-btn dbl-btn-sm"
                      onClick={() => jumpToSource(d.file, d.line)}
                    >
                      {d.file}:{d.line}
                    </button>
                    <button
                      type="button"
                      className="dbl-btn dbl-btn-sm"
                      onClick={() => handleFixDiagnostics([d])}
                    >
                      <SparkleIcon size={11} />
                      <span>{t('fixInChat')}</span>
                    </button>
                  </div>
                  <div className="dbl-diag-msg">{d.message}</div>
                </div>
              ))
            )}
          </>
        )}

        {nav === 'citations' && (
          <>
            <div className="dbl-card">
              <div className="dbl-row">
                <span className="dbl-label">{t('bibScopedSource')}</span>
                {state.index.rootFile && (
                  <span className="dbl-tree-meta">{state.index.rootFile}</span>
                )}
              </div>
              {state.index.linkedBibFiles.length === 0 ? (
                <span className="dbl-label" style={{ fontWeight: 400 }}>{t('bibNoLinked')}</span>
              ) : (
                <div className="dbl-chip-list">
                  {state.index.linkedBibFiles.map(bibRel => (
                    <button
                      key={bibRel}
                      type="button"
                      className="dbl-btn dbl-btn-sm"
                      onClick={() => jumpToSource(bibRel, 1)}
                    >
                      <FileIcon size={11} />
                      <span>{bibRel}</span>
                    </button>
                  ))}
                </div>
              )}
              <input
                type="search"
                className="dbl-input"
                placeholder={t('citationsSearchPlaceholder')}
                value={bibQuery}
                onChange={e => setBibQuery(e.target.value)}
              />
            </div>

            {filteredCitations.length === 0 ? (
              <div className="dbl-card">
                <span className="dbl-label">{t('citationsEmpty')}</span>
              </div>
            ) : (
              filteredCitations.map(entry => (
                <div key={`${entry.file}:${entry.key}`} className="dbl-bib-item">
                  <div className="dbl-row">
                    <span className="dbl-bib-key">@{entry.entryType}&#123;{entry.key}&#125;</span>
                    <span className="dbl-tree-meta">{entry.year}</span>
                  </div>
                  <div style={{ fontWeight: 500 }}>{entry.title}</div>
                  {entry.author && (
                    <div className="dbl-label" style={{ fontWeight: 400 }}>{entry.author}</div>
                  )}
                  <div className="dbl-row" style={{ justifyContent: 'flex-end', marginTop: 2 }}>
                    <button
                      type="button"
                      className="dbl-btn dbl-btn-sm"
                      onClick={() => jumpToSource(entry.file, entry.line)}
                    >
                      {t('openBibSource')}
                    </button>
                    <button
                      type="button"
                      className="dbl-btn dbl-btn-sm is-primary"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => handleInsertOrCopy(`\\cite{${entry.key}}`)}
                    >
                      + {t('insertCite')}
                    </button>
                  </div>
                </div>
              ))
            )}
          </>
        )}
      </div>
    </div>
  );
});
