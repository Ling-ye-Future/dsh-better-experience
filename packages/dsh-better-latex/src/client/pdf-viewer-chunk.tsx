import * as pdfjsLib from 'pdfjs-dist';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { SyncTexForwardBox, SyncTexInverseTarget } from '../shared/types.js';
import { deliverTextToComposer, resolveLatexHostUrl } from './composer-bridge.js';
import { DownloadIcon, FileIcon, MoonIcon, PopOutIcon, SparkleIcon } from './icons.js';
import { getSessionLatexStore, resolvePdfWorkerUrl, toRelativePath } from './sync-bus.js';

interface PageGeometry {
  pageNumber: number;
  widthPt: number;
  heightPt: number;
}

let workerInitPromise: Promise<void> | null = null;

function ensurePdfWorkerConfigured(betterSidebar: any): Promise<void> {
  if (!workerInitPromise) {
    workerInitPromise = resolvePdfWorkerUrl(betterSidebar).then((workerUrl) => {
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    }).catch((err) => {
      workerInitPromise = null;
      throw err;
    });
  }
  return workerInitPromise;
}

function PdfPageCanvas(props: {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  geom: PageGeometry;
  scale: number;
  visible: boolean;
  highlightBox: (SyncTexForwardBox & { key: number }) | null;
  enableInverseSync: boolean;
  onInverseSyncClick: (pageNumber: number, xPt: number, yPt: number) => void;
}) {
  const { pdfDoc, geom, scale, visible, highlightBox, enableInverseSync, onInverseSyncClick } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);

  const cssWidth = Math.round(geom.widthPt * scale);
  const cssHeight = Math.round(geom.heightPt * scale);

  useEffect(() => {
    if (!visible) return undefined;
    let cancelled = false;
    let renderTask: any = null;

    void (async () => {
      try {
        const page = await pdfDoc.getPage(geom.pageNumber);
        if (cancelled) return;

        const dpr = Math.min(2.5, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
        const viewport = page.getViewport({ scale });
        const hiViewport = page.getViewport({ scale: scale * dpr });

        // Double-buffer render offscreen first so hot-reloads NEVER flash blank white!
        const offscreen = document.createElement('canvas');
        offscreen.width = Math.floor(hiViewport.width);
        offscreen.height = Math.floor(hiViewport.height);
        const ctx2d = offscreen.getContext('2d', { alpha: false });
        if (!ctx2d) return;

        renderTask = page.render({ canvasContext: ctx2d, viewport: hiViewport });
        await renderTask.promise;
        if (cancelled) return;

        const targetCanvas = canvasRef.current;
        if (targetCanvas) {
          targetCanvas.width = offscreen.width;
          targetCanvas.height = offscreen.height;
          targetCanvas.style.width = `${cssWidth}px`;
          targetCanvas.style.height = `${cssHeight}px`;
          const targetCtx = targetCanvas.getContext('2d', { alpha: false });
          targetCtx?.drawImage(offscreen, 0, 0);
        }

        const textLayerEl = textLayerRef.current;
        if (textLayerEl) {
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const frag = document.createDocumentFragment();
          for (const item of textContent.items as any[]) {
            if (!item?.str) continue;
            const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
            const fontHeight = Math.hypot(tx[2], tx[3]);
            if (fontHeight < 2) continue;
            const span = document.createElement('span');
            span.textContent = item.str;
            span.style.left = `${tx[4]}px`;
            span.style.top = `${tx[5] - fontHeight * 0.85}px`;
            span.style.fontSize = `${fontHeight}px`;
            span.style.fontFamily = 'sans-serif';
            frag.appendChild(span);
          }
          textLayerEl.replaceChildren(frag);
        }
      } catch {
        // Aborted or superseded render
      }
    })();

    return () => {
      cancelled = true;
      try { renderTask?.cancel?.(); } catch { /* ignore */ }
    };
  }, [pdfDoc, geom.pageNumber, scale, visible, cssWidth, cssHeight]);

  const handleClick = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    if (!enableInverseSync || !(ev.ctrlKey || ev.metaKey)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const rect = ev.currentTarget.getBoundingClientRect();
    const xPt = (ev.clientX - rect.left) / scale;
    const yPt = (ev.clientY - rect.top) / scale;
    onInverseSyncClick(geom.pageNumber, xPt, yPt);
  }, [enableInverseSync, geom.pageNumber, scale, onInverseSyncClick]);

  const handleDoubleClick = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    if (!enableInverseSync || !ev.altKey) return;
    ev.preventDefault();
    const rect = ev.currentTarget.getBoundingClientRect();
    const xPt = (ev.clientX - rect.left) / scale;
    const yPt = (ev.clientY - rect.top) / scale;
    onInverseSyncClick(geom.pageNumber, xPt, yPt);
  }, [enableInverseSync, geom.pageNumber, scale, onInverseSyncClick]);

  return (
    <div
      className="dbl-pdf-page-slot"
      data-pdf-page={geom.pageNumber}
      style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
    >
      <canvas ref={canvasRef} style={{ display: 'block', width: `${cssWidth}px`, height: `${cssHeight}px` }} />
      <div ref={textLayerRef} className="dbl-pdf-text-layer" />
      {highlightBox && highlightBox.page === geom.pageNumber && (
        <div
          key={highlightBox.key}
          className="dbl-synctex-pulse"
          style={{
            left: `${Math.max(0, highlightBox.x * scale - 3)}px`,
            top: `${Math.max(0, highlightBox.y * scale - 2)}px`,
            width: `${Math.min(cssWidth, Math.max(36, highlightBox.width * scale + 6))}px`,
            height: `${Math.max(14, highlightBox.height * scale + 4)}px`,
          }}
        />
      )}
    </div>
  );
}

export function LatexPdfViewer(props: {
  betterSidebar: any;
  scope: { sessionId?: string; cwd?: string };
  contexts: any[];
  path: string;
  title?: string;
  defaultDarkPaper?: boolean;
  onInverseNavigate?: (fileRel: string, line: number) => void;
  onPopOut?: () => void;
  t: (k: string) => string;
}) {
  const {
    betterSidebar,
    scope,
    contexts,
    path: filePath,
    defaultDarkPaper = false,
    onInverseNavigate,
    onPopOut,
    t,
  } = props;

  useEffect(() => {
    void ensurePdfWorkerConfigured(betterSidebar).catch(() => {});
  }, [betterSidebar]);

  const store = useMemo(() => getSessionLatexStore(betterSidebar, scope), [betterSidebar, scope?.sessionId, scope?.cwd]);
  // Standalone PDF viewer uses lazy subscription so non-LaTeX workspaces avoid SSE/fs.watch overhead
  const subscribeStore = useMemo(
    () => (onInverseNavigate ? store.subscribe : store.subscribeLazy),
    [store, onInverseNavigate],
  );
  const latexState = useSyncExternalStore(subscribeStore, store.getSnapshot, store.getSnapshot);
  const effectiveCwd = scope?.cwd || latexState.cwd;
  const relPath = useMemo(() => toRelativePath(filePath, effectiveCwd), [filePath, effectiveCwd]);
  const hasLatexProject = Boolean(onInverseNavigate || latexState.hasLatexProject);

  const viewportRef = useRef<HTMLDivElement>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pages, setPages] = useState<PageGeometry[]>([]);
  const [scale, setScale] = useState<number>(1.15);
  const [fitMode, setFitMode] = useState<'width' | 'page' | 'manual'>('width');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [visibleSet, setVisibleSet] = useState<Set<number>>(() => new Set([1, 2]));
  const [darkPaper, setDarkPaper] = useState<boolean>(() => Boolean(defaultDarkPaper));
  const darkPaperTouchedRef = useRef(false);
  const [activeHighlight, setActiveHighlight] = useState<(SyncTexForwardBox & { key: number }) | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedPdfText, setSelectedPdfText] = useState<string>('');
  const [dragShield, setDragShield] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (!darkPaperTouchedRef.current) {
      setDarkPaper(Boolean(defaultDarkPaper));
    }
  }, [defaultDarkPaper]);

  // Ensure PDFDocumentProxy is destroyed cleanly when viewer unmounts
  useEffect(() => () => {
    const doc = pdfDocRef.current;
    pdfDocRef.current = null;
    if (doc) {
      void doc.destroy().catch(() => {});
    }
  }, []);

  const downloadHref = useMemo(() => {
    const params = new URLSearchParams();
    if (scope?.sessionId) params.set('sessionId', scope.sessionId);
    params.set('path', filePath);
    return `${resolveLatexHostUrl(betterSidebar, 'better-latex/api/pdf')}?${params.toString()}`;
  }, [betterSidebar, scope?.sessionId, filePath]);

  useEffect(() => {
    let cancelled = false;
    const vp = viewportRef.current;
    const savedScrollRatio = vp && vp.scrollHeight > 0 ? vp.scrollTop / vp.scrollHeight : 0;

    void (async () => {
      try {
        await ensurePdfWorkerConfigured(betterSidebar);
        let bytes: Uint8Array;
        const previewPdfProvider = (globalThis as any).__dshLatexPreviewPdfBytes__;
        if (typeof previewPdfProvider === 'function') {
          bytes = await previewPdfProvider(relPath);
        } else {
          const bustUrl = `${downloadHref}&rev=${latexState.pdfRevision}`;
          const res = await fetch(bustUrl, { credentials: 'same-origin', cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          bytes = new Uint8Array(await res.arrayBuffer());
        }
        if (cancelled) return;

        const loadingTask = pdfjsLib.getDocument({ data: bytes });
        const doc = await loadingTask.promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }

        const geoms: PageGeometry[] = [];
        for (let p = 1; p <= doc.numPages; p += 1) {
          const pg = await doc.getPage(p);
          const v1 = pg.getViewport({ scale: 1 });
          geoms.push({ pageNumber: p, widthPt: v1.width, heightPt: v1.height });
        }
        if (cancelled) {
          void doc.destroy();
          return;
        }

        const prevDoc = pdfDocRef.current;
        pdfDocRef.current = doc;
        setLoadError(null);
        setPages(geoms);
        setPdfDoc(doc);
        if (prevDoc && prevDoc !== doc) {
          window.setTimeout(() => void prevDoc.destroy().catch(() => {}), 400);
        }

        if (savedScrollRatio > 0) {
          requestAnimationFrame(() => {
            const el = viewportRef.current;
            if (el && el.scrollHeight > 0) {
              el.scrollTop = Math.round(savedScrollRatio * el.scrollHeight);
            }
          });
        }
      } catch (err: any) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [betterSidebar, downloadHref, latexState.pdfRevision, relPath]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || pages.length === 0 || fitMode === 'manual') return undefined;

    const recomputeFit = () => {
      const first = pages[0];
      if (!first) return;
      const availW = Math.max(180, vp.clientWidth - 28);
      const availH = Math.max(200, vp.clientHeight - 32);
      if (fitMode === 'width') {
        setScale(Number((availW / first.widthPt).toFixed(3)));
      } else if (fitMode === 'page') {
        setScale(Number(Math.min(availW / first.widthPt, availH / first.heightPt).toFixed(3)));
      }
    };

    recomputeFit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(recomputeFit);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [pages, fitMode]);

  const handleScroll = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const children = vp.querySelectorAll<HTMLElement>('[data-pdf-page]');
    if (children.length === 0) return;

    const top = vp.scrollTop;
    const bottom = top + vp.clientHeight;
    const nextVisible = new Set<number>();
    let bestPage = 1;
    let bestOverlap = -1;

    children.forEach((el) => {
      const p = Number(el.dataset.pdfPage);
      const elTop = el.offsetTop;
      const elBottom = elTop + el.offsetHeight;
      const overlap = Math.min(bottom, elBottom) - Math.max(top, elTop);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestPage = p;
      }
      if (elBottom >= top - 600 && elTop <= bottom + 600) {
        nextVisible.add(p);
      }
    });

    nextVisible.add(bestPage);
    if (bestPage > 1) nextVisible.add(bestPage - 1);
    if (bestPage < pages.length) nextVisible.add(bestPage + 1);

    setCurrentPage(bestPage);
    setVisibleSet((prev) => {
      if (prev.size === nextVisible.size && [...prev].every(x => nextVisible.has(x))) return prev;
      return nextVisible;
    });
  }, [pages.length]);

  useEffect(() => {
    handleScroll();
  }, [pages, scale, handleScroll]);

  useEffect(() => {
    const box = latexState.lastForwardBox;
    if (!box || pages.length === 0) return undefined;
    const boxBase = box.pdfPath.replaceAll('\\', '/').split('/').pop()?.toLowerCase();
    const curBase = relPath.split('/').pop()?.toLowerCase();
    if (boxBase !== curBase) return undefined;

    store.consumeForwardBox(box.nonce);
    setActiveHighlight({ ...box, key: Date.now() });

    requestAnimationFrame(() => {
      const vp = viewportRef.current;
      const slot = vp?.querySelector<HTMLElement>(`[data-pdf-page="${box.page}"]`);
      if (vp && slot) {
        const targetTop = slot.offsetTop + box.y * scale - vp.clientHeight * 0.32;
        vp.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
      }
    });

    const timer = window.setTimeout(() => setActiveHighlight(null), 2800);
    return () => window.clearTimeout(timer);
  }, [latexState.lastForwardBox, pages.length, relPath, scale, store]);

  useEffect(() => {
    const onDragStart = () => setDragShield(true);
    const onEnd = () => setDragShield(false);
    document.addEventListener('dragstart', onDragStart, true);
    document.addEventListener('dragend', onEnd, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('blur', onEnd);
    return () => {
      document.removeEventListener('dragstart', onDragStart, true);
      document.removeEventListener('dragend', onEnd, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('blur', onEnd);
    };
  }, []);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return undefined;
    const onMouseUp = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !vp.contains(sel.anchorNode)) {
        setSelectedPdfText('');
        return;
      }
      setSelectedPdfText(sel.toString().trim());
    };
    vp.addEventListener('mouseup', onMouseUp);
    return () => vp.removeEventListener('mouseup', onMouseUp);
  }, []);

  const handleInverseSyncClick = useCallback(async (pageNumber: number, xPt: number, yPt: number) => {
    if (!hasLatexProject) return;
    try {
      const res = await store.rpc<{ target: SyncTexInverseTarget }>('synctex-inverse', {
        pdfPath: relPath,
        page: pageNumber,
        x: xPt,
        y: yPt,
      });
      if (res?.target) {
        if (onInverseNavigate) onInverseNavigate(res.target.file, res.target.line);
        else store.openFileInEditor(res.target.file, res.target.line);
      }
    } catch (err: any) {
      setToast(err instanceof Error ? err.message : String(err));
      window.setTimeout(() => setToast(null), 2200);
    }
  }, [hasLatexProject, store, relPath, onInverseNavigate]);

  const jumpToPage = useCallback((p: number) => {
    const clamped = Math.max(1, Math.min(pages.length, p));
    const vp = viewportRef.current;
    const slot = vp?.querySelector<HTMLElement>(`[data-pdf-page="${clamped}"]`);
    if (vp && slot) {
      vp.scrollTo({ top: slot.offsetTop - 10, behavior: 'smooth' });
    }
  }, [pages.length]);

  return (
    <div className="dbl-root dbl-pdf-shell">
      <div className="dbl-pdf-toolbar">
        <div className="dbl-pdf-toolbar-group" style={{ flex: '1 1 110px' }}>
          <span className="dbl-toolbar-path" title={relPath}>
            <FileIcon size={12} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{relPath}</span>
          </span>
        </div>

        <div className="dbl-pdf-toolbar-group">
          <button
            type="button"
            className="dbl-btn dbl-btn-sm"
            disabled={currentPage <= 1}
            onClick={() => jumpToPage(currentPage - 1)}
          >
            ‹
          </button>
          <span>
            {t('pdfPage')} <strong>{currentPage}</strong> / {pages.length || '–'}
          </span>
          <button
            type="button"
            className="dbl-btn dbl-btn-sm"
            disabled={currentPage >= pages.length}
            onClick={() => jumpToPage(currentPage + 1)}
          >
            ›
          </button>
        </div>

        <div className="dbl-pdf-toolbar-group">
          <button
            type="button"
            className="dbl-btn dbl-btn-sm"
            onClick={() => {
              setFitMode('manual');
              setScale(s => Math.max(0.4, Number((s - 0.15).toFixed(2))));
            }}
          >
            −
          </button>
          <span style={{ minWidth: 40, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            className="dbl-btn dbl-btn-sm"
            onClick={() => {
              setFitMode('manual');
              setScale(s => Math.min(3.5, Number((s + 0.15).toFixed(2))));
            }}
          >
            +
          </button>
          <button
            type="button"
            className={`dbl-btn dbl-btn-sm ${fitMode === 'width' ? 'is-primary' : ''}`}
            onClick={() => setFitMode('width')}
          >
            {t('pdfFitWidth')}
          </button>
          <button
            type="button"
            className={`dbl-btn dbl-btn-sm dbl-icon-btn ${darkPaper ? 'is-primary' : ''}`}
            onClick={() => {
              darkPaperTouchedRef.current = true;
              setDarkPaper(v => !v);
            }}
            title={t('pdfDarkPaper')}
          >
            <MoonIcon size={12} />
          </button>
        </div>

        <div className="dbl-pdf-toolbar-group">
          {hasLatexProject && <span className="dbl-badge">{t('pdfSyncHint')}</span>}
          <a className="dbl-btn dbl-btn-sm" href={downloadHref} download style={{ textDecoration: 'none' }}>
            <DownloadIcon size={11} />
            <span>{t('pdfDownload')}</span>
          </a>
          {onPopOut && (
            <button
              type="button"
              className="dbl-btn dbl-btn-sm dbl-icon-btn"
              title={t('popOutTab')}
              onClick={onPopOut}
            >
              <PopOutIcon size={12} />
            </button>
          )}
        </div>
      </div>

      {toast && (
        <div className="dbl-toast" style={{ margin: '6px 10px 0' }}>
          {toast}
        </div>
      )}

      <div
        ref={viewportRef}
        className={`dbl-pdf-viewport ${darkPaper ? 'is-dark-paper' : ''}`}
        onScroll={handleScroll}
      >
        {loadError && (
          <div className="dbl-diag-card is-error" style={{ maxWidth: 420 }}>
            <div className="dbl-diag-msg">{loadError}</div>
          </div>
        )}
        {!pdfDoc && !loadError && (
          <div style={{ padding: 24, color: 'var(--dbl-muted)' }}>{t('pdfLoading')}</div>
        )}
        {pdfDoc && pages.map(geom => (
          <PdfPageCanvas
            key={geom.pageNumber}
            pdfDoc={pdfDoc}
            geom={geom}
            scale={scale}
            visible={visibleSet.has(geom.pageNumber)}
            highlightBox={activeHighlight}
            enableInverseSync={hasLatexProject}
            onInverseSyncClick={handleInverseSyncClick}
          />
        ))}
      </div>

      {selectedPdfText && (
        <div className="dbl-selection-bar">
          <button
            type="button"
            className="dbl-btn dbl-btn-sm is-primary"
            onClick={() => {
              const prompt = `From PDF \`${relPath}\` (Page ${currentPage}):\n> ${selectedPdfText.replace(/\n+/g, '\n> ')}`;
              const ch = deliverTextToComposer(contexts, scope?.sessionId, prompt);
              setToast(ch === 'composer' ? t('sentToChat') : t('copiedFallback'));
              setSelectedPdfText('');
              window.getSelection()?.removeAllRanges();
              window.setTimeout(() => setToast(null), 2000);
            }}
          >
            <SparkleIcon size={11} />
            <span>{t('quoteToChat')}</span>
          </button>
        </div>
      )}

      <div className={`dbl-drag-shield ${dragShield ? 'is-active' : ''}`} aria-hidden="true" />
    </div>
  );
}
