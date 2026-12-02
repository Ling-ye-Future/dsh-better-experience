import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
  SplitPdfIcon,
  StopIcon,
  SyncIcon,
  WordCountIcon,
} from './icons.js';
import { formatForwardSyncError, getSessionLatexStore } from './sync-bus.js';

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

export function LatexWorkbenchPanel(props: {
  betterSidebar: any;
  scope: { sessionId?: string; cwd?: string };
  contexts: any[];
  onOpenFileInStudio?: (fileRel: string, line?: number) => void;
  onOpenPdfInStudio?: (pdfRel?: string) => void;
  t: (key: string) => string;
}) {
  const { betterSidebar, scope, contexts, onOpenFileInStudio, onOpenPdfInStudio, t } = props;
  const store = useMemo(() => getSessionLatexStore(betterSidebar, scope), [betterSidebar, scope?.sessionId, scope?.cwd]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const drawerMem = getDrawerMemory(store.sessionKey);

  const [nav, setNav] = useState<TopNavKey>('build');
  const [texFilter, setTexFilter] = useState('');
  const [selectedTex, setSelectedTex] = useState('');
  const [selectedPdf, setSelectedPdf] = useState('');

  const [outlineOpen, setOutlineOpen] = useState(() => drawerMem.outline);
  const [logOpen, setLogOpen] = useState(() => drawerMem.log);
  const [symbolsOpen, setSymbolsOpen] = useState(() => drawerMem.symbols);

  const [outlineQuery, setOutlineQuery] = useState('');
  const [outlineKindFilter, setOutlineKindFilter] = useState<'all' | 'sections' | 'floats' | 'todos'>('all');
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

  useEffect(() => {
    if (selectedPdf && !state.index.pdfFiles.includes(selectedPdf)) {
      setSelectedPdf('');
    }
  }, [selectedPdf, state.index.pdfFiles]);

  const prevBuildStatusRef = useRef(state.build.status);
  useEffect(() => {
    const prev = prevBuildStatusRef.current;
    const cur = state.build.status;
    prevBuildStatusRef.current = cur;
    if (prev !== cur) {
      if (cur === 'running' || cur === 'error') {
        drawerMem.log = true;
        setLogOpen(true);
      }
    }
  }, [state.build.status, drawerMem]);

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
      if (outlineKindFilter === 'sections' && (node.kind === 'figure' || node.kind === 'table' || node.kind === 'todo')) {
        return false;
      }
      if (outlineKindFilter === 'floats' && node.kind !== 'figure' && node.kind !== 'table') {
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
      );
    });
  }, [state.index.outline, outlineQuery, outlineKindFilter]);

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

  const autoPdfTarget = state.index.expectedPdfFile || state.index.pdfFiles[0] || '';
  const effectivePdfToOpen = selectedPdf || autoPdfTarget;

  const handleOpenSplitPdf = useCallback(() => {
    if (!effectivePdfToOpen) return;
    if (onOpenPdfInStudio) onOpenPdfInStudio(effectivePdfToOpen);
    else store.openPdfToSide(effectivePdfToOpen);
  }, [onOpenPdfInStudio, store, effectivePdfToOpen]);

  const handleInsertOrCopy = useCallback((latexTemplate: string) => {
    const activeEd = store.getActiveEditor();
    if (activeEd && activeEd.insertTemplate(latexTemplate)) {
      setToast(t('insertedAtCursor'));
      return;
    }
    const clean = latexTemplate.replace(/\$1/g, '');
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(clean).catch(() => {});
    }
    setToast(t('copiedSymbol').replace('{code}', clean.split('\n')[0]));
  }, [store, t]);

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

  const isRunning = state.build.status === 'running';
  const statusDotTone = isRunning
    ? 'warn'
    : state.build.status === 'success'
      ? 'pass'
      : state.build.status === 'error'
        ? 'critical'
        : undefined;

  const statusText = isRunning
    ? `${t('statusRunning')} (${state.build.stepIndex}/${Math.max(1, state.build.stepTotal)} ${state.build.currentTool ?? ''})`
    : state.build.status === 'success'
      ? `${t('statusSuccess')}${state.build.durationMs ? ` · ${(state.build.durationMs / 1000).toFixed(1)}s` : ''}`
      : state.build.status === 'error'
        ? t('statusError')
        : state.build.status === 'cancelled'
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

      <div className="dbl-body">
        {toast && <div className="dbl-toast" role="status">{toast}</div>}

        {nav === 'build' && (
          <>
            <div className="dbl-card">
              <div className="dbl-row">
                <span className="dbl-label">{t('texExplorerLabel')}</span>
                <div className="dbl-inline-control">
                  <span className="dbl-badge" title={state.index.rootFile ?? ''}>
                    {isPinned ? t('rootPinned') : t('rootAuto')}
                    {state.index.rootFile ? ` · ${state.index.rootFile}` : ''}
                  </span>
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

              <div className="dbl-inline-control">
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
                <button
                  type="button"
                  className="dbl-btn"
                  style={{ flexShrink: 0 }}
                  disabled={!effectiveSelectedTex}
                  onClick={handleOpenSelectedTex}
                >
                  <FolderOpenIcon size={13} />
                  <span>{t('btnOpenTex')}</span>
                </button>
              </div>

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
                value={state.build.recipeId || state.config.defaultRecipe}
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
                    className="dbl-btn is-primary"
                    disabled={!state.index.rootFile}
                    onClick={() => void store.triggerBuild()}
                  >
                    <PlayIcon size={13} />
                    <span>{t('btnBuild')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="dbl-btn is-danger"
                    onClick={() => void store.cancelBuild()}
                  >
                    <StopIcon size={13} />
                    <span>{t('btnStop')}</span>
                  </button>
                )}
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

              <div className="dbl-row" style={{ marginTop: 2 }}>
                <span className="dbl-label">{t('pdfTargetLabel')}</span>
              </div>
              <div className="dbl-inline-control">
                <select
                  className="dbl-select"
                  value={selectedPdf}
                  onChange={e => setSelectedPdf(e.target.value)}
                >
                  <option value="">
                    {autoPdfTarget
                      ? t('pdfAutoFollow').replace('{pdf}', autoPdfTarget)
                      : t('pdfNoneAvailable')}
                  </option>
                  {state.index.pdfFiles.map(pdf => (
                    <option key={pdf} value={pdf}>{pdf}</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="dbl-btn"
                  style={{ flexShrink: 0 }}
                  disabled={!effectivePdfToOpen}
                  onClick={handleOpenSplitPdf}
                >
                  <SplitPdfIcon size={13} />
                  <span>{t('btnViewPdf')}</span>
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
                {(['all', 'sections', 'floats', 'todos'] as const).map(k => (
                  <button
                    key={k}
                    type="button"
                    className={`dbl-btn dbl-btn-sm ${outlineKindFilter === k ? 'is-primary' : ''}`}
                    onClick={() => setOutlineKindFilter(k)}
                  >
                    {t(k === 'all' ? 'filterAll' : k === 'sections' ? 'filterSections' : k === 'floats' ? 'filterFloats' : 'filterTodos')}
                  </button>
                ))}
              </div>
              {flattenedOutline.length === 0 ? (
                <div className="dbl-label">{t('outlineEmpty')}</div>
              ) : (
                <ul className="dbl-tree-list">
                  {flattenedOutline.map(({ node, level }) => (
                    <li key={node.id}>
                      <button
                        type="button"
                        className="dbl-tree-item"
                        style={{ paddingInlineStart: `${8 + level * 12}px` }}
                        onClick={() => jumpToSource(node.file, node.line)}
                        title={`${node.file}:${node.line}`}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <span className="dbl-badge" style={{ marginRight: 6 }}>{outlineKindBadge(node.kind)}</span>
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
              <pre className="dbl-log-box">
                {state.build.logTail || t('logEmpty')}
              </pre>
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
}
