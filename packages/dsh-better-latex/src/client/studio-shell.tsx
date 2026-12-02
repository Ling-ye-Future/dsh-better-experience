import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  CloseIcon,
  EditorIcon,
  FolderOpenIcon,
  PopOutIcon,
  RefreshIcon,
  ResetLayoutIcon,
  SplitPdfIcon,
  WorkbenchIcon,
} from './icons.js';
import { LazyPdfViewerMount, LazyTexEditorMount } from './lazy-mounts.js';
import { getSessionLatexStore, sameLatexPath, toRelativePath } from './sync-bus.js';
import { LatexWorkbenchPanel } from './workbench-tab.js';

const LAYOUT_STORAGE_KEY = 'dsh-better-latex:studio-layout:v1';
const NARROW_BREAKPOINT_PX = 860;
const LEFT_MIN_PX = 240;
const LEFT_MAX_PX = 460;
const DEFAULT_LEFT_PX = 305;
const PDF_RATIO_MIN = 0.28;
const PDF_RATIO_MAX = 0.68;
const DEFAULT_PDF_RATIO = 0.48;

interface StudioLayoutPrefs {
  leftWidthPx: number;
  pdfRatio: number;
}

export interface StudioPluginToggles {
  autoBuildOnSave?: boolean;
  enableChktex?: boolean;
  showBadBoxes?: boolean;
  defaultDarkPaper?: boolean;
}

function loadLayoutPrefs(): StudioLayoutPrefs {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LAYOUT_STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      const leftWidthPx = Number(parsed?.leftWidthPx);
      const pdfRatio = Number(parsed?.pdfRatio);
      return {
        leftWidthPx: Number.isFinite(leftWidthPx)
          ? Math.min(LEFT_MAX_PX, Math.max(LEFT_MIN_PX, Math.round(leftWidthPx)))
          : DEFAULT_LEFT_PX,
        pdfRatio: Number.isFinite(pdfRatio)
          ? Math.min(PDF_RATIO_MAX, Math.max(PDF_RATIO_MIN, pdfRatio))
          : DEFAULT_PDF_RATIO,
      };
    }
  } catch { /* ignore storage errors */ }
  return { leftWidthPx: DEFAULT_LEFT_PX, pdfRatio: DEFAULT_PDF_RATIO };
}

function saveLayoutPrefs(prefs: StudioLayoutPrefs): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch { /* ignore storage errors */ }
}

interface StudioOpenFileTab {
  relPath: string;
  content: string;
  mtimeMs?: number;
  largeFile?: { size: number };
  loading: boolean;
  dirty: boolean;
  externalModified?: boolean;
  error?: string;
}

export function LatexStudioWorkbench(props: {
  betterSidebar: any;
  scope: { sessionId?: string; cwd?: string };
  contexts: any[];
  visible?: boolean;
  pluginToggles?: StudioPluginToggles;
  t: (key: string) => string;
}) {
  const { betterSidebar, scope, contexts, visible = true, pluginToggles, t } = props;
  const store = useMemo(() => getSessionLatexStore(betterSidebar, scope), [betterSidebar, scope?.sessionId, scope?.cwd]);
  const latexState = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const rootRef = useRef<HTMLDivElement>(null);
  const workAreaRef = useRef<HTMLDivElement>(null);

  const [containerWidth, setContainerWidth] = useState(0);
  const hasMeasuredLayout = containerWidth > 0;
  const isNarrow = hasMeasuredLayout && containerWidth < NARROW_BREAKPOINT_PX;

  const [layout, setLayout] = useState<StudioLayoutPrefs>(loadLayoutPrefs);
  const [draggingDivider, setDraggingDivider] = useState<'left' | 'pdf' | null>(null);

  const [paneVis, setPaneVis] = useState<{ workbench: boolean; editor: boolean; pdf: boolean }>({
    workbench: true,
    editor: true,
    pdf: true,
  });
  const manualOverrideRef = useRef(false);
  const editorWasShownRef = useRef(false);
  useEffect(() => {
    if (paneVis.editor) editorWasShownRef.current = true;
  }, [paneVis.editor]);

  const [openTabs, setOpenTabs] = useState<StudioOpenFileTab[]>([]);
  const openTabsRef = useRef<StudioOpenFileTab[]>(openTabs);
  openTabsRef.current = openTabs;
  const [activeTabPath, setActiveTabPath] = useState<string>('');
  const [pendingJump, setPendingJump] = useState<{ relPath: string; line: number; nonce: number } | null>(null);

  const [manualPdfPath, setManualPdfPath] = useState<string>('');
  const forwardPdfPathRef = useRef('');
  const revealedForwardNonce = useRef(0);
  const autoOpenedInitialRef = useRef(false);
  const jumpNonceRef = useRef(0);
  const lastSyncedTogglesRef = useRef<string>('');

  // Sync Better Sidebar pluginToggles down to host workspace overrides
  useEffect(() => {
    if (!pluginToggles || !latexState.initialized) return;
    const patch: Record<string, any> = {};
    if (typeof pluginToggles.autoBuildOnSave === 'boolean') {
      const desiredAuto = pluginToggles.autoBuildOnSave ? 'onChange' : 'never';
      if ((latexState.config.autoBuildMode === 'never') !== !pluginToggles.autoBuildOnSave) {
        patch.autoBuildMode = desiredAuto;
      }
    }
    if (typeof pluginToggles.enableChktex === 'boolean' && pluginToggles.enableChktex !== latexState.config.enableChktex) {
      patch.enableChktex = pluginToggles.enableChktex;
    }
    if (typeof pluginToggles.showBadBoxes === 'boolean' && pluginToggles.showBadBoxes !== latexState.config.showBadBoxes) {
      patch.showBadBoxes = pluginToggles.showBadBoxes;
    }
    const sig = JSON.stringify(patch);
    if (Object.keys(patch).length > 0 && sig !== lastSyncedTogglesRef.current) {
      lastSyncedTogglesRef.current = sig;
      void store.updateConfig(patch).catch(() => {});
    }
  }, [
    pluginToggles?.autoBuildOnSave,
    pluginToggles?.enableChktex,
    pluginToggles?.showBadBoxes,
    latexState.initialized,
    latexState.config.autoBuildMode,
    latexState.config.enableChktex,
    latexState.config.showBadBoxes,
    store,
  ]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    const updateWidth = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setContainerWidth(w);
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (manualOverrideRef.current || !hasMeasuredLayout) return;
    if (isNarrow) {
      setPaneVis((prev) => {
        const activeCount = Number(prev.workbench) + Number(prev.editor) + Number(prev.pdf);
        if (activeCount <= 1) return prev;
        return { workbench: true, editor: false, pdf: false };
      });
    } else {
      setPaneVis({ workbench: true, editor: true, pdf: true });
    }
  }, [hasMeasuredLayout, isNarrow]);

  const fetchTabFile = useCallback(async (rawRelOrAbs: string, opts: { silent?: boolean } = {}) => {
    const relPath = toRelativePath(rawRelOrAbs, store.getEffectiveCwd());
    if (!relPath) return;

    if (!opts.silent) {
      setOpenTabs((prev) => {
        const exists = prev.find(tItem => tItem.relPath === relPath);
        if (exists) {
          return prev.map(tItem => (tItem.relPath === relPath ? { ...tItem, loading: true, error: undefined } : tItem));
        }
        return [...prev, { relPath, content: '', loading: true, dirty: false }];
      });
    }

    try {
      const res = await store.rpc<{
        relPath: string;
        content?: string;
        mtimeMs?: number;
        largeFile?: { size: number };
      }>('fs-read', { path: relPath });

      setOpenTabs(prev =>
        prev.map(tItem =>
          tItem.relPath === relPath
            ? {
                ...tItem,
                relPath: res.relPath || relPath,
                content: res.content ?? '',
                mtimeMs: res.mtimeMs,
                largeFile: res.largeFile,
                loading: false,
                dirty: false,
                externalModified: false,
                error: undefined,
              }
            : tItem,
        ),
      );
    } catch (err: any) {
      setOpenTabs(prev =>
        prev.map(tItem =>
          tItem.relPath === relPath
            ? { ...tItem, loading: false, error: err instanceof Error ? err.message : String(err) }
            : tItem,
        ),
      );
    }
  }, [store]);

  // Auto-reload clean open tabs when Agent or external editor modifies files on disk!
  const lastHandledFileRevRef = useRef(0);
  useEffect(() => {
    if (latexState.fileChangeRevision === lastHandledFileRevRef.current) return;
    lastHandledFileRevRef.current = latexState.fileChangeRevision;
    if (latexState.lastChangedFiles.length === 0) return;

    const changedNormSet = new Set(
      latexState.lastChangedFiles.map(f => f.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()),
    );
    const tabs = openTabsRef.current;
    const dirtyHits = new Set<string>();
    for (const tab of tabs) {
      const normTab = tab.relPath.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
      if (!changedNormSet.has(normTab)) continue;
      if (tab.dirty) {
        dirtyHits.add(tab.relPath);
      } else {
        void fetchTabFile(tab.relPath, { silent: true });
      }
    }
    if (dirtyHits.size > 0) {
      setOpenTabs(prev =>
        prev.map(tItem => (dirtyHits.has(tItem.relPath) ? { ...tItem, externalModified: true } : tItem)),
      );
    }
  }, [latexState.fileChangeRevision, latexState.lastChangedFiles, fetchTabFile]);

  const openInStudioEditor = useCallback((rawFilePath: string, line?: number) => {
    const relPath = toRelativePath(rawFilePath, store.getEffectiveCwd());
    if (!relPath) return;
    if (/\.pdf$/i.test(relPath)) {
      forwardPdfPathRef.current = '';
      setManualPdfPath(relPath);
      setPaneVis(prev => (isNarrow && !manualOverrideRef.current
        ? { workbench: false, editor: false, pdf: true }
        : { ...prev, pdf: true }));
      return;
    }

    setActiveTabPath(relPath);
    if (typeof line === 'number' && line >= 1) {
      jumpNonceRef.current += 1;
      setPendingJump({ relPath, line, nonce: jumpNonceRef.current });
    }
    if (/\.(?:tex|ltx)$/i.test(relPath)) {
      void store.setActiveTexFile(relPath);
    }

    setPaneVis(prev => (isNarrow && !manualOverrideRef.current
      ? { workbench: false, editor: true, pdf: false }
      : { ...prev, editor: true }));

    setOpenTabs((prev) => {
      const existing = prev.find(tItem => tItem.relPath === relPath);
      if (existing && !existing.error) return prev;
      void fetchTabFile(relPath);
      return existing ? prev : [...prev, { relPath, content: '', loading: true, dirty: false }];
    });
  }, [store, isNarrow, fetchTabFile]);

  const openInStudioPdf = useCallback((pdfRel?: string, fromSync = false) => {
    if (pdfRel) {
      const cwd = store.getEffectiveCwd();
      const rel = toRelativePath(pdfRel, cwd);
      forwardPdfPathRef.current = fromSync ? rel : '';
      setManualPdfPath(!fromSync && latexState.index.expectedPdfFile
        && sameLatexPath(rel, latexState.index.expectedPdfFile, cwd) ? '' : rel);
    }
    setPaneVis(prev => (isNarrow && !manualOverrideRef.current
      ? { workbench: false, editor: false, pdf: true }
      : prev.pdf ? prev : { ...prev, pdf: true }));
  }, [store, latexState.index.expectedPdfFile, isNarrow]);

  const studioForwardBox = latexState.studioForwardBox;
  useEffect(() => {
    if (!visible || !hasMeasuredLayout || !studioForwardBox
      || (revealedForwardNonce.current === studioForwardBox.nonce && paneVis.pdf)) return;
    revealedForwardNonce.current = studioForwardBox.nonce;
    openInStudioPdf(studioForwardBox.pdfPath, true);
  }, [visible, hasMeasuredLayout, studioForwardBox, openInStudioPdf, paneVis.pdf]);

  useEffect(() => {
    if (autoOpenedInitialRef.current) return;
    const initialTex = latexState.index.activeFile || latexState.index.rootFile || latexState.index.texFiles[0];
    if (!initialTex) return;
    autoOpenedInitialRef.current = true;
    setActiveTabPath(initialTex);
    void fetchTabFile(initialTex);
  }, [latexState.index.activeFile, latexState.index.rootFile, latexState.index.texFiles, fetchTabFile]);

  useEffect(() => {
    if (!manualPdfPath) return;
    if (manualPdfPath === forwardPdfPathRef.current) {
      const expected = latexState.index.expectedPdfFile;
      if (!studioForwardBox && expected && sameLatexPath(manualPdfPath, expected, store.getEffectiveCwd())) {
        forwardPdfPathRef.current = '';
        setManualPdfPath('');
      }
    } else if (latexState.index.pdfFiles.length > 0 && !latexState.index.pdfFiles.includes(manualPdfPath)) {
      setManualPdfPath('');
    }
  }, [manualPdfPath, studioForwardBox, latexState.index.expectedPdfFile, latexState.index.pdfFiles, store]);

  const activeStudioPdf = manualPdfPath || store.resolveDefaultTargetPdf() || '';
  const activeTab = openTabs.find(tItem => tItem.relPath === activeTabPath) ?? null;

  const handleCloseTab = useCallback((targetRel: string) => {
    const tab = openTabs.find(tItem => tItem.relPath === targetRel);
    if (!tab) return;
    if (tab.dirty && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      const msg = t('unsavedCloseConfirm').replace('{file}', targetRel.split('/').pop() ?? targetRel);
      if (!window.confirm(msg)) return;
    }
    setOpenTabs((prev) => {
      const next = prev.filter(tItem => tItem.relPath !== targetRel);
      if (activeTabPath === targetRel) {
        setActiveTabPath(next[next.length - 1]?.relPath ?? '');
      }
      return next;
    });
  }, [openTabs, activeTabPath, t]);

  const togglePane = useCallback((pane: 'workbench' | 'editor' | 'pdf') => {
    if (isNarrow && !manualOverrideRef.current) {
      setPaneVis({
        workbench: pane === 'workbench',
        editor: pane === 'editor',
        pdf: pane === 'pdf',
      });
      return;
    }
    manualOverrideRef.current = true;
    setPaneVis((prev) => {
      const next = { ...prev, [pane]: !prev[pane] };
      if (!next.workbench && !next.editor && !next.pdf) return prev;
      return next;
    });
  }, [isNarrow]);

  const handleTogglePillClick = useCallback((pane: 'workbench' | 'editor' | 'pdf', shiftKey: boolean) => {
    if (shiftKey) {
      manualOverrideRef.current = true;
      setPaneVis((prev) => {
        const next = { ...prev, [pane]: !prev[pane] };
        if (!next.workbench && !next.editor && !next.pdf) return prev;
        return next;
      });
      return;
    }
    togglePane(pane);
  }, [togglePane]);

  const startDragLeftDivider = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = layout.leftWidthPx;
    setDraggingDivider('left');

    const onMove = (moveEv: PointerEvent) => {
      const nextW = Math.min(LEFT_MAX_PX, Math.max(LEFT_MIN_PX, Math.round(startW + (moveEv.clientX - startX))));
      setLayout(prev => ({ ...prev, leftWidthPx: nextW }));
    };
    const onUp = () => {
      setDraggingDivider(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setLayout((latest) => {
        saveLayoutPrefs(latest);
        return latest;
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [layout.leftWidthPx]);

  const startDragPdfDivider = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const workEl = workAreaRef.current;
    if (!workEl) return;
    const rect = workEl.getBoundingClientRect();
    const totalW = Math.max(200, rect.width);
    setDraggingDivider('pdf');

    const onMove = (moveEv: PointerEvent) => {
      const pdfWidthPx = rect.right - moveEv.clientX;
      const ratio = Math.min(PDF_RATIO_MAX, Math.max(PDF_RATIO_MIN, Number((pdfWidthPx / totalW).toFixed(3))));
      setLayout(prev => ({ ...prev, pdfRatio: ratio }));
    };
    const onUp = () => {
      setDraggingDivider(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setLayout((latest) => {
        saveLayoutPrefs(latest);
        return latest;
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, []);

  const showWorkArea = paneVis.editor || paneVis.pdf;
  const effectiveScope = store.getEffectiveScope();

  return (
    <div className="dbl-studio dbl-root" ref={rootRef}>
      <div className="dbl-studio-topbar">
        <div className="dbl-studio-toggles" role="group" aria-label="Studio Panes">
          <button
            type="button"
            className={`dbl-pane-toggle ${paneVis.workbench ? 'is-on' : ''}`}
            aria-pressed={paneVis.workbench}
            onClick={e => handleTogglePillClick('workbench', e.shiftKey)}
          >
            <WorkbenchIcon size={13} />
            <span>{t('paneWorkbench')}</span>
          </button>
          <button
            type="button"
            className={`dbl-pane-toggle ${paneVis.editor ? 'is-on' : ''}`}
            aria-pressed={paneVis.editor}
            onClick={e => handleTogglePillClick('editor', e.shiftKey)}
          >
            <EditorIcon size={13} />
            <span>{t('paneEditor')}</span>
            {openTabs.some(tItem => tItem.dirty) && <span className="dsh-sdot" data-tone="warn" aria-hidden="true" />}
          </button>
          <button
            type="button"
            className={`dbl-pane-toggle ${paneVis.pdf ? 'is-on' : ''}`}
            aria-pressed={paneVis.pdf}
            onClick={e => handleTogglePillClick('pdf', e.shiftKey)}
          >
            <SplitPdfIcon size={13} />
            <span>{t('panePdf')}</span>
          </button>
        </div>

        <div className="dbl-inline-control">
          {latexState.index.rootFile && (
            <span className="dbl-tree-meta" title={latexState.index.rootFile}>
              {latexState.index.rootFile}
            </span>
          )}
          <button
            type="button"
            className="dbl-btn dbl-btn-sm dbl-icon-btn"
            title={t('studioResetLayout')}
            onClick={() => {
              const reset = { leftWidthPx: DEFAULT_LEFT_PX, pdfRatio: DEFAULT_PDF_RATIO };
              setLayout(reset);
              saveLayoutPrefs(reset);
              manualOverrideRef.current = false;
              setPaneVis(isNarrow
                ? { workbench: true, editor: false, pdf: false }
                : { workbench: true, editor: true, pdf: true });
            }}
          >
            <ResetLayoutIcon size={13} />
          </button>
        </div>
      </div>

      <div className="dbl-studio-columns">
        {paneVis.workbench && (
          <div
            className="dbl-studio-col-left"
            style={{
              width: showWorkArea ? `${layout.leftWidthPx}px` : '100%',
              flex: showWorkArea ? '0 0 auto' : '1 1 auto',
            }}
          >
            <LatexWorkbenchPanel
              betterSidebar={betterSidebar}
              scope={scope}
              contexts={contexts}
              onOpenFileInStudio={openInStudioEditor}
              onOpenPdfInStudio={openInStudioPdf}
              t={t}
            />
          </div>
        )}

        {paneVis.workbench && showWorkArea && (
          <div
            className={`dbl-studio-divider ${draggingDivider === 'left' ? 'is-dragging' : ''}`}
            onPointerDown={startDragLeftDivider}
            role="separator"
            aria-orientation="vertical"
          />
        )}

        {showWorkArea && (
          <div className="dbl-studio-col-work" ref={workAreaRef}>
            {(paneVis.editor || editorWasShownRef.current) && (
              <div
                className="dbl-studio-col-center"
                style={{
                  display: paneVis.editor ? undefined : 'none',
                  flex: paneVis.pdf ? `1 1 ${Math.round((1 - layout.pdfRatio) * 100)}%` : '1 1 100%',
                }}
              >
                <div className="dbl-studio-tabbar">
                  <div className="dbl-studio-tabs-scroll">
                    {openTabs.map((tab) => {
                      const active = tab.relPath === activeTabPath;
                      const shortName = tab.relPath.split('/').pop() ?? tab.relPath;
                      return (
                        <div
                          key={tab.relPath}
                          className={`dbl-studio-tab ${active ? 'is-active' : ''}`}
                          title={tab.relPath}
                          onClick={() => {
                            setActiveTabPath(tab.relPath);
                            if (/\.(?:tex|ltx)$/i.test(tab.relPath)) {
                              void store.setActiveTexFile(tab.relPath);
                            }
                          }}
                          onMouseDown={(e) => {
                            if (e.button === 1) {
                              e.preventDefault();
                              handleCloseTab(tab.relPath);
                            }
                          }}
                        >
                          {tab.dirty && <span className="dsh-sdot" data-tone="warn" aria-hidden="true" />}
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {shortName}
                          </span>
                          <button
                            type="button"
                            className="dbl-studio-tab-close"
                            aria-label={`Close ${shortName}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCloseTab(tab.relPath);
                            }}
                          >
                            <CloseIcon size={11} />
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  {activeTab && (
                    <div className="dbl-inline-control" style={{ flexShrink: 0 }}>
                      <button
                        type="button"
                        className="dbl-btn dbl-btn-sm dbl-icon-btn"
                        title={t('studioReload')}
                        onClick={() => void fetchTabFile(activeTab.relPath)}
                      >
                        <RefreshIcon size={12} />
                      </button>
                      <button
                        type="button"
                        className="dbl-btn dbl-btn-sm dbl-icon-btn"
                        title={t('popOutTab')}
                        onClick={() => store.openFileInEditor(activeTab.relPath)}
                      >
                        <PopOutIcon size={12} />
                      </button>
                    </div>
                  )}
                </div>

                {!activeTab ? (
                  <div className="dbl-studio-empty">
                    <span>{t('studioEmptyEditor')}</span>
                    {latexState.index.rootFile && (
                      <button
                        type="button"
                        className="dbl-btn is-primary"
                        onClick={() => openInStudioEditor(latexState.index.rootFile!)}
                      >
                        <FolderOpenIcon size={13} />
                        <span>{latexState.index.rootFile}</span>
                      </button>
                    )}
                  </div>
                ) : activeTab.loading ? (
                  <div className="dbl-studio-empty">{t('editorLoading')}</div>
                ) : activeTab.error ? (
                  <div className="dbl-studio-empty" style={{ color: 'var(--dbl-err)' }}>
                    <span>{activeTab.error}</span>
                    <button
                      type="button"
                      className="dbl-btn dbl-btn-sm"
                      onClick={() => void fetchTabFile(activeTab.relPath)}
                    >
                      {t('studioReload')}
                    </button>
                  </div>
                ) : (
                  <div style={{ flex: 1, minHeight: 0 }}>
                    <LazyTexEditorMount
                      betterSidebar={betterSidebar}
                      scope={effectiveScope}
                      contexts={contexts}
                      path={activeTab.relPath}
                      title={activeTab.relPath}
                      content={activeTab.content}
                      mtimeMs={activeTab.mtimeMs}
                      largeFile={activeTab.largeFile}
                      externalModified={activeTab.externalModified}
                      line={pendingJump?.relPath === activeTab.relPath ? pendingJump.line : undefined}
                      visible={visible && paneVis.editor}
                      toolbar="self"
                      onLineConsumed={() => setPendingJump(null)}
                      onReload={() => void fetchTabFile(activeTab.relPath)}
                      onNavigateFile={(targetFile: string, targetLine?: number) => openInStudioEditor(targetFile, targetLine)}
                      onOpenPdf={(pdfRel?: string) => openInStudioPdf(pdfRel)}
                      onDirtyChange={(isDirty: boolean) => {
                        setOpenTabs(prev =>
                          prev.map(tItem => (tItem.relPath === activeTab.relPath ? { ...tItem, dirty: isDirty } : tItem)),
                        );
                      }}
                      onContentSaved={(savedContent: string, savedMtime: number) => {
                        setOpenTabs(prev =>
                          prev.map(tItem =>
                            tItem.relPath === activeTab.relPath
                              ? { ...tItem, content: savedContent, mtimeMs: savedMtime, dirty: false, externalModified: false }
                              : tItem,
                          ),
                        );
                      }}
                      t={t}
                    />
                  </div>
                )}
              </div>
            )}

            {paneVis.editor && paneVis.pdf && (
              <div
                className={`dbl-studio-divider ${draggingDivider === 'pdf' ? 'is-dragging' : ''}`}
                onPointerDown={startDragPdfDivider}
                role="separator"
                aria-orientation="vertical"
              />
            )}

            {paneVis.pdf && (
              <div
                className="dbl-studio-col-right"
                style={{
                  flex: paneVis.editor ? `0 0 ${Math.round(layout.pdfRatio * 100)}%` : '1 1 100%',
                }}
              >
                {!activeStudioPdf ? (
                  <div className="dbl-studio-empty">
                    <span>{t('studioEmptyPdf')}</span>
                  </div>
                ) : (
                  <div style={{ flex: 1, minHeight: 0 }}>
                    <LazyPdfViewerMount
                      betterSidebar={betterSidebar}
                      scope={effectiveScope}
                      contexts={contexts}
                      path={activeStudioPdf}
                      title={activeStudioPdf}
                      defaultDarkPaper={pluginToggles?.defaultDarkPaper}
                      visible={visible && hasMeasuredLayout}
                      inStudio
                      onInverseNavigate={(fileRel: string, line: number) => openInStudioEditor(fileRel, line)}
                      onPopOut={() => store.openPdfToSide(activeStudioPdf)}
                      t={t}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {draggingDivider && <div className="dbl-studio-drag-overlay" />}
    </div>
  );
}
