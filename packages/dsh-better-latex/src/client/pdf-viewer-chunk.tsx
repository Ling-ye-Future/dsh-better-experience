import * as pdfjsLib from 'pdfjs-dist';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SyncTexForwardBox, SyncTexInverseTarget } from '../shared/types.js';
import { copyTextFallback, deliverTextToComposer, resolveLatexHostUrl } from './composer-bridge.js';
import { ChevronRightIcon, CloseIcon, DownloadIcon, FileIcon, MoonIcon, PinIcon, PopOutIcon, SparkleIcon, TocIcon } from './icons.js';
import {
  computeOutlineScrollTop,
  countPdfOutlineNodes,
  extractPdfOutline,
  findActiveOutlineId,
  flattenVisiblePdfOutline,
  type PdfOutlineNode,
} from './pdf-outline.js';
import {
  normalizePdfSelectedText,
  registerPdfTextLayerSelection,
  shouldActivatePdfDragShield,
} from './pdf-text-selection.js';
import {
  buildPdfPageLayouts,
  computeEffectivePdfDpr,
  computePdfPinchScale,
  computePdfVisibleRange,
  createPdfRenderScheduler,
  EVICT_MARGIN_PAGES,
  isPdfZoomWheelEvent,
  isSmoothPinchWheelEvent,
  MAX_CANVAS_PIXELS,
  pdfManualScale,
  pdfWheelZoomStep,
  SCALE_COMMIT_DEBOUNCE_MS,
  type PdfRenderScheduler,
  type PdfVisibleRange,
} from './pdf-zoom.js';
import {
  resolvePdfWorkerUrl,
  sameLatexPath,
  shallowEqual,
  toRelativePath,
  useLatexSelector,
  type SessionLatexStore,
} from './sync-bus.js';

interface PageGeometry {
  pageNumber: number;
  widthPt: number;
  heightPt: number;
}

const EMPTY_PAGES: PageGeometry[] = [];
const EMPTY_OUTLINE: PdfOutlineNode[] = [];

type ZoomAnchorPoint = {
  clientX: number;
  clientY: number;
  target: EventTarget | null;
};

type CapturedZoomAnchor = {
  slot: HTMLElement;
  x: number;
  y: number;
  clientX: number;
  clientY: number;
};

function scheduleIdleWork(fn: () => void, timeoutMs = 260): () => void {
  if (typeof window !== 'undefined' && typeof (window as any).requestIdleCallback === 'function') {
    const id = (window as any).requestIdleCallback(() => fn(), { timeout: timeoutMs });
    return () => {
      try { (window as any).cancelIdleCallback?.(id); } catch { /* ignore */ }
    };
  }
  const id = window.setTimeout(fn, 16);
  return () => window.clearTimeout(id);
}

function captureZoomAnchor(
  vp: HTMLDivElement | null,
  currentPage: number,
  point?: ZoomAnchorPoint | null,
): CapturedZoomAnchor | null {
  if (!vp) return null;
  let slot: HTMLElement | null = null;
  let clientX: number;
  let clientY: number;
  if (point) {
    slot = (point.target instanceof Element ? point.target.closest<HTMLElement>('[data-pdf-page]') : null)
      ?? vp.querySelector<HTMLElement>(`[data-pdf-page="${currentPage}"]`);
    clientX = point.clientX;
    clientY = point.clientY;
  } else {
    slot = vp.querySelector<HTMLElement>(`[data-pdf-page="${currentPage}"]`);
    const vpRect = vp.getBoundingClientRect();
    clientX = vpRect.left + vpRect.width / 2;
    clientY = vpRect.top + vpRect.height / 2;
  }
  const rect = slot?.getBoundingClientRect();
  if (!slot || !rect || rect.width <= 0 || rect.height <= 0) return null;
  const clampedX = Math.max(rect.left, Math.min(rect.right, clientX));
  const clampedY = Math.max(rect.top, Math.min(rect.bottom, clientY));
  return {
    slot,
    clientX: clampedX,
    clientY: clampedY,
    x: (clampedX - rect.left) / rect.width,
    y: (clampedY - rect.top) / rect.height,
  };
}

function pdfFitScale(vp: HTMLDivElement, page: PageGeometry, fitMode: 'width' | 'page'): number {
  const widthScale = Math.max(180, vp.clientWidth - 28) / page.widthPt;
  const heightScale = Math.max(200, vp.clientHeight - 32) / page.heightPt;
  return Number((fitMode === 'width' ? widthScale : Math.min(widthScale, heightScale)).toFixed(3));
}

function ensurePdfWorkerConfigured(betterSidebar: any): Promise<void> {
  return resolvePdfWorkerUrl(betterSidebar).then((workerUrl) => {
    if (pdfjsLib.GlobalWorkerOptions.workerSrc !== workerUrl) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    }
  });
}

const PdfPageCanvas = memo(function PdfPageCanvas(props: {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  geom: PageGeometry;
  scale: number;
  visible: boolean;
  keepAlive: boolean;
  renderScheduler: PdfRenderScheduler;
  highlightBox: (SyncTexForwardBox & { key: number }) | null;
  enableInverseSync: boolean;
  onInverseSyncClick: (pageNumber: number, xPt: number, yPt: number) => void;
}) {
  const {
    pdfDoc,
    geom,
    scale,
    visible,
    keepAlive,
    renderScheduler,
    highlightBox,
    enableInverseSync,
    onInverseSyncClick,
  } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const pageProxyRef = useRef<pdfjsLib.PDFPageProxy | null>(null);
  const pageProxyDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<any>(null);
  const textLayerTaskRef = useRef<pdfjsLib.TextLayer | null>(null);
  const textLayerDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const textLayerScaleRef = useRef<number>(0);
  const cancelIdleTextRef = useRef<(() => void) | null>(null);
  const selectionCleanupRef = useRef<(() => void) | null>(null);
  const renderedSigRef = useRef<{ doc: pdfjsLib.PDFDocumentProxy; scale: number } | null>(null);

  const cancelIdleText = useCallback(() => {
    cancelIdleTextRef.current?.();
    cancelIdleTextRef.current = null;
  }, []);

  const clearTextLayer = useCallback(() => {
    cancelIdleText();
    try { textLayerTaskRef.current?.cancel?.(); } catch { /* ignore */ }
    textLayerTaskRef.current = null;
    textLayerDocRef.current = null;
    textLayerScaleRef.current = 0;
    selectionCleanupRef.current?.();
    selectionCleanupRef.current = null;
    textLayerRef.current?.replaceChildren();
  }, [cancelIdleText]);

  // Release canvas & text layer memory whenever page scrolls outside keepAlive window (±EVICT_MARGIN_PAGES)
  useEffect(() => {
    if (keepAlive) return;
    try { renderTaskRef.current?.cancel?.(); } catch { /* ignore */ }
    renderTaskRef.current = null;
    renderedSigRef.current = null;
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    clearTextLayer();
    const pageProxy = pageProxyRef.current;
    pageProxyRef.current = null;
    pageProxyDocRef.current = null;
    try { pageProxy?.cleanup?.(); } catch { /* ignore */ }
  }, [keepAlive, clearTextLayer]);

  // Zero canvas backing store & cleanup PDFPageProxy on unmount
  useEffect(() => () => {
    try { renderTaskRef.current?.cancel?.(); } catch { /* ignore */ }
    renderTaskRef.current = null;
    renderedSigRef.current = null;
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    clearTextLayer();
    const pageProxy = pageProxyRef.current;
    pageProxyRef.current = null;
    pageProxyDocRef.current = null;
    try { pageProxy?.cleanup?.(); } catch { /* ignore */ }
    try { pdfjsLib.TextLayer?.cleanup?.(); } catch { /* ignore */ }
  }, [clearTextLayer]);

  useEffect(() => {
    if (!visible) return undefined;
    if (renderedSigRef.current?.doc === pdfDoc && renderedSigRef.current?.scale === scale) {
      return undefined;
    }
    let cancelled = false;
    let renderTask: any = null;
    let buildingTextLayer: pdfjsLib.TextLayer | null = null;

    const cancelScheduled = renderScheduler.enqueue({
      pageNumber: geom.pageNumber,
      run: async (signal) => {
        let offscreen: HTMLCanvasElement | null = null;
        const onAbort = () => {
          try { renderTask?.cancel?.(); } catch { /* ignore */ }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (cancelled || signal.aborted) return;
          let page = pageProxyDocRef.current === pdfDoc ? pageProxyRef.current : null;
          if (!page) {
            page = await pdfDoc.getPage(geom.pageNumber);
            if (cancelled || signal.aborted) return;
            pageProxyRef.current = page;
            pageProxyDocRef.current = pdfDoc;
          }

          const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
          const dpr = computeEffectivePdfDpr(geom.widthPt, geom.heightPt, scale, rawDpr, MAX_CANVAS_PIXELS);
          const viewport = page.getViewport({ scale });
          const hiViewport = page.getViewport({ scale: scale * dpr });

          // Double-buffer render offscreen first so hot-reloads & zoom commits NEVER flash blank white!
          offscreen = document.createElement('canvas');
          offscreen.width = Math.max(1, Math.floor(hiViewport.width));
          offscreen.height = Math.max(1, Math.floor(hiViewport.height));
          const ctx2d = offscreen.getContext('2d', { alpha: false });
          if (!ctx2d) return;

          renderTask = page.render({ canvasContext: ctx2d, viewport: hiViewport });
          renderTaskRef.current = renderTask;
          await renderTask.promise;
          if (renderTaskRef.current === renderTask) renderTaskRef.current = null;
          if (cancelled || signal.aborted) return;

          const targetCanvas = canvasRef.current;
          if (targetCanvas) {
            targetCanvas.width = offscreen.width;
            targetCanvas.height = offscreen.height;
            const targetCtx = targetCanvas.getContext('2d', { alpha: false });
            targetCtx?.drawImage(offscreen, 0, 0);
            renderedSigRef.current = { doc: pdfDoc, scale };
          }
          // Immediately release temporary offscreen backing store after blitting
          offscreen.width = 0;
          offscreen.height = 0;
          offscreen = null;

          // Defer TextLayer creation / kerning update off the critical paint path.
          // For same-document zooms, CSS --scale-factor already rescaled existing spans in <0.1ms!
          const activePage = page;
          cancelIdleText();
          cancelIdleTextRef.current = scheduleIdleWork(() => {
            cancelIdleTextRef.current = null;
            if (cancelled || signal.aborted) return;
            const textLayerEl = textLayerRef.current;
            if (!textLayerEl) return;

            if (textLayerDocRef.current === pdfDoc && textLayerTaskRef.current) {
              if (textLayerScaleRef.current !== scale) {
                try {
                  textLayerTaskRef.current.update({ viewport });
                  textLayerScaleRef.current = scale;
                } catch {
                  // Ignore update errors if layer is tearing down.
                }
              }
              return;
            }

            void (async () => {
              try {
                clearTextLayer();
                const textContentSource = typeof activePage.streamTextContent === 'function'
                  ? activePage.streamTextContent()
                  : await activePage.getTextContent();
                if (cancelled || signal.aborted) return;
                const layer = new pdfjsLib.TextLayer({
                  textContentSource,
                  container: textLayerEl,
                  viewport,
                });
                buildingTextLayer = layer;
                textLayerTaskRef.current = layer;
                await layer.render();
                if (cancelled || signal.aborted) {
                  if (textLayerTaskRef.current === layer) textLayerTaskRef.current = null;
                  return;
                }
                textLayerDocRef.current = pdfDoc;
                textLayerScaleRef.current = scale;
                const endOfContent = document.createElement('div');
                endOfContent.className = 'endOfContent';
                textLayerEl.append(endOfContent);
                selectionCleanupRef.current = registerPdfTextLayerSelection(textLayerEl, endOfContent);
              } catch {
                // Aborted or superseded text layer build
              }
            })();
          });
        } catch {
          // Aborted or superseded render
        } finally {
          signal.removeEventListener('abort', onAbort);
          if (offscreen) {
            offscreen.width = 0;
            offscreen.height = 0;
          }
          if (renderTaskRef.current === renderTask) {
            renderTaskRef.current = null;
          }
        }
      },
    });

    return () => {
      cancelled = true;
      cancelScheduled();
      cancelIdleText();
      try { renderTask?.cancel?.(); } catch { /* ignore */ }
      if (renderTaskRef.current === renderTask) renderTaskRef.current = null;
      if (buildingTextLayer && textLayerDocRef.current !== pdfDoc) {
        try { buildingTextLayer.cancel?.(); } catch { /* ignore */ }
        if (textLayerTaskRef.current === buildingTextLayer) textLayerTaskRef.current = null;
      }
    };
  }, [pdfDoc, geom.pageNumber, geom.widthPt, geom.heightPt, scale, visible, renderScheduler, clearTextLayer, cancelIdleText]);

  const handleClick = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    if (!enableInverseSync || !(ev.ctrlKey || ev.metaKey)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const rect = ev.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPt = ((ev.clientX - rect.left) / rect.width) * geom.widthPt;
    const yPt = ((ev.clientY - rect.top) / rect.height) * geom.heightPt;
    onInverseSyncClick(geom.pageNumber, xPt, yPt);
  }, [enableInverseSync, geom.pageNumber, geom.widthPt, geom.heightPt, onInverseSyncClick]);

  const handleDoubleClick = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    if (!enableInverseSync || !ev.altKey) return;
    ev.preventDefault();
    const rect = ev.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPt = ((ev.clientX - rect.left) / rect.width) * geom.widthPt;
    const yPt = ((ev.clientY - rect.top) / rect.height) * geom.heightPt;
    onInverseSyncClick(geom.pageNumber, xPt, yPt);
  }, [enableInverseSync, geom.pageNumber, geom.widthPt, geom.heightPt, onInverseSyncClick]);

  const slotStyle = useMemo(
    () => ({
      '--dbl-page-w': `${geom.widthPt}px`,
      '--dbl-page-h': `${geom.heightPt}px`,
    }) as React.CSSProperties,
    [geom.widthPt, geom.heightPt],
  );

  return (
    <div
      className="dbl-pdf-page-slot"
      data-pdf-page={geom.pageNumber}
      style={slotStyle}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
    >
      <canvas ref={canvasRef} />
      <div ref={textLayerRef} className="dbl-pdf-text-layer" />
      {highlightBox && (() => {
        const pageRects = (highlightBox.rects && highlightBox.rects.length > 0
          ? highlightBox.rects
          : [{
              page: highlightBox.page,
              x: highlightBox.x,
              y: highlightBox.y,
              width: highlightBox.width,
              height: highlightBox.height,
              primary: true,
            }]
        ).filter(r => r.page === geom.pageNumber);
        if (pageRects.length === 0) return null;
        const isMulti = (highlightBox.rects?.length ?? 0) > 1;
        return pageRects.map((rect, idx) => {
          const isPrimary = rect.primary !== false && (rect.primary === true || !isMulti);
          const leftPct = Math.max(0, (rect.x / geom.widthPt) * 100);
          const topPct = Math.max(0, (rect.y / geom.heightPt) * 100);
          const widthPct = Math.min(100, Math.max(0, (rect.width / geom.widthPt) * 100));
          const heightPct = Math.min(100, Math.max(0, (rect.height / geom.heightPt) * 100));
          return (
            <div
              key={`${highlightBox.key}-${idx}`}
              className={`dbl-synctex-pulse ${isPrimary ? 'is-primary' : 'is-paragraph'}`}
              style={{
                left: `calc(${leftPct}% - 3px)`,
                top: `calc(${topPct}% - 1.5px)`,
                width: `max(36px, calc(${widthPct}% + 6px))`,
                height: `max(13px, calc(${heightPct}% + 3px))`,
              }}
            />
          );
        });
      })()}
    </div>
  );
});

export function LatexPdfViewer(props: {
  betterSidebar: any;
  store: SessionLatexStore;
  scope: { sessionId?: string; cwd?: string };
  contexts: any[];
  path: string;
  title?: string;
  defaultDarkPaper?: boolean;
  visible?: boolean;
  inStudio?: boolean;
  onInverseNavigate?: (fileRel: string, line: number, range?: { startLine?: number; endLine?: number }) => void;
  onPopOut?: () => void;
  t: (k: string) => string;
}) {
  const {
    betterSidebar,
    store,
    scope,
    contexts,
    path: filePath,
    defaultDarkPaper = false,
    visible = true,
    inStudio = false,
    onInverseNavigate,
    onPopOut,
    t,
  } = props;

  useEffect(() => {
    void ensurePdfWorkerConfigured(betterSidebar).catch(() => {});
  }, [betterSidebar]);

  // Standalone PDF viewer uses lazy subscription so non-LaTeX workspaces avoid SSE/fs.watch overhead.
  // Sliced selector ensures build-log SSE chunks never trigger PDF viewer re-renders.
  const latexSlice = useLatexSelector(
    store,
    s => ({
      cwd: s.cwd,
      hasLatexProject: s.hasLatexProject,
      pdfRevision: s.pdfRevision,
      forwardBox: inStudio ? s.studioForwardBox : s.lastForwardBox,
    }),
    shallowEqual,
    { lazy: !inStudio },
  );
  const effectiveCwd = scope?.cwd || latexSlice.cwd;
  const relPath = useMemo(() => toRelativePath(filePath, effectiveCwd), [filePath, effectiveCwd]);
  const hasLatexProject = Boolean(onInverseNavigate || latexSlice.hasLatexProject);

  const shellRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pagesContainerRef = useRef<HTMLDivElement>(null);
  const zoomPercentRef = useRef<HTMLSpanElement>(null);
  const renderScheduler = useMemo(() => createPdfRenderScheduler(), []);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<pdfjsLib.PDFDocumentLoadingTask | null>(null);
  const pendingDestroyDocsRef = useRef<Map<pdfjsLib.PDFDocumentProxy, number>>(new Map());
  const [loadedPdf, setLoadedPdf] = useState<{
    href: string; doc: pdfjsLib.PDFDocumentProxy; pages: PageGeometry[]; outline: PdfOutlineNode[];
  } | null>(null);
  const loadedHrefRef = useRef<string | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  const [tocPinned, setTocPinned] = useState(false);
  const [tocQuery, setTocQuery] = useState('');
  const [tocCollapsed, setTocCollapsed] = useState<Set<string>>(() => new Set());
  const tocBtnRef = useRef<HTMLButtonElement>(null);
  const tocPopoverRef = useRef<HTMLDivElement>(null);
  const forwardScrollRevision = useRef(0);
  const [scale, setScale] = useState<number>(1.15);
  const liveScaleRef = useRef<number>(1.15);
  const scaleCommitTimerRef = useRef<number | null>(null);
  const [fitMode, setFitMode] = useState<'width' | 'page' | 'manual'>('width');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const currentPageRef = useRef(1);
  const [visibleRange, setVisibleRange] = useState<PdfVisibleRange>(() => ({
    currentPage: 1,
    visiblePages: [1, 2],
    firstVisible: 1,
    lastVisible: 2,
    keepMinPage: 1,
    keepMaxPage: 1 + EVICT_MARGIN_PAGES + 1,
  }));
  const [darkPaper, setDarkPaper] = useState<boolean>(() => Boolean(defaultDarkPaper));
  const darkPaperTouchedRef = useRef(false);
  const [activeHighlight, setActiveHighlight] = useState<(SyncTexForwardBox & { key: number }) | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ href: string; message: string } | null>(null);
  const [selectedPdfText, setSelectedPdfText] = useState<string>('');
  const [dragShield, setDragShield] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!darkPaperTouchedRef.current) {
      setDarkPaper(Boolean(defaultDarkPaper));
    }
  }, [defaultDarkPaper]);

  const cancelPendingScaleCommit = useCallback(() => {
    if (scaleCommitTimerRef.current !== null) {
      window.clearTimeout(scaleCommitTimerRef.current);
      scaleCommitTimerRef.current = null;
    }
  }, []);

  const syncDomScale = useCallback((nextScale: number) => {
    if (pagesContainerRef.current) {
      pagesContainerRef.current.style.setProperty('--dbl-scale', String(nextScale));
    }
    if (zoomPercentRef.current) {
      zoomPercentRef.current.textContent = `${Math.round(nextScale * 100)}%`;
    }
  }, []);

  const applyLiveScale = useCallback((
    nextScale: number,
    opts?: { anchorPoint?: ZoomAnchorPoint | null; commitImmediate?: boolean },
  ) => {
    const clamped = Number(nextScale.toFixed(3));
    const commitImmediate = Boolean(opts?.commitImmediate);
    if (!commitImmediate && Math.abs(clamped - liveScaleRef.current) < 0.0005) {
      return;
    }

    const vp = viewportRef.current;
    const anchor = captureZoomAnchor(vp, currentPageRef.current, opts?.anchorPoint ?? null);
    liveScaleRef.current = clamped;
    syncDomScale(clamped);

    // Same-frame scroll compensation locks the exact cursor or viewport-center point with zero jump.
    if (vp && anchor) {
      const nextRect = anchor.slot.getBoundingClientRect();
      if (nextRect.width > 0 && nextRect.height > 0) {
        vp.scrollLeft += nextRect.left + anchor.x * nextRect.width - anchor.clientX;
        vp.scrollTop += nextRect.top + anchor.y * nextRect.height - anchor.clientY;
      }
    }

    if (commitImmediate) {
      cancelPendingScaleCommit();
      renderScheduler.resume();
      setScale(prev => (prev === clamped ? prev : clamped));
      return;
    }

    // Pause and abort any in-flight PDF.js page renders while the user is actively zooming.
    renderScheduler.pause();
    cancelPendingScaleCommit();
    scaleCommitTimerRef.current = window.setTimeout(() => {
      scaleCommitTimerRef.current = null;
      const settled = liveScaleRef.current;
      renderScheduler.resume();
      setScale(prev => (prev === settled ? prev : settled));
    }, SCALE_COMMIT_DEBOUNCE_MS);
  }, [cancelPendingScaleCommit, renderScheduler, syncDomScale]);

  const commitScaleNow = useCallback((nextScale: number) => {
    applyLiveScale(nextScale, { commitImmediate: true });
  }, [applyLiveScale]);

  const scheduleScaleCommit = useCallback((nextScale: number, anchorPoint?: ZoomAnchorPoint | null) => {
    applyLiveScale(nextScale, { anchorPoint, commitImmediate: false });
  }, [applyLiveScale]);

  // Ensure in-flight loadingTask, queued prevDoc timers, render scheduler, and active PDFDocumentProxy are destroyed cleanly on unmount
  useEffect(() => () => {
    renderScheduler.dispose();
    if (scaleCommitTimerRef.current !== null) {
      window.clearTimeout(scaleCommitTimerRef.current);
      scaleCommitTimerRef.current = null;
    }
    for (const [oldDoc, timer] of pendingDestroyDocsRef.current.entries()) {
      window.clearTimeout(timer);
      void oldDoc.destroy().catch(() => {});
    }
    pendingDestroyDocsRef.current.clear();
    const activeTask = loadingTaskRef.current;
    loadingTaskRef.current = null;
    if (activeTask) {
      void activeTask.destroy().catch(() => {});
    }
    const doc = pdfDocRef.current;
    pdfDocRef.current = null;
    if (doc) {
      void doc.destroy().catch(() => {});
    }
  }, [renderScheduler]);

  const downloadHref = useMemo(() => {
    const params = new URLSearchParams();
    if (scope?.sessionId) params.set('sessionId', scope.sessionId);
    params.set('path', filePath);
    return `${resolveLatexHostUrl(betterSidebar, 'better-latex/api/pdf')}?${params.toString()}`;
  }, [betterSidebar, scope?.sessionId, filePath]);
  const currentPdf = loadedPdf?.href === downloadHref ? loadedPdf : null;
  const pdfDoc = currentPdf?.doc ?? null;
  const pages = currentPdf?.pages ?? EMPTY_PAGES;
  const outline = currentPdf?.outline ?? EMPTY_OUTLINE;
  const outlineCount = useMemo(() => countPdfOutlineNodes(outline), [outline]);
  const loadError = loadFailure?.href === downloadHref ? loadFailure.message : null;
  const forwardBox = latexSlice.forwardBox;

  useEffect(() => {
    setTocQuery('');
    setTocCollapsed(new Set());
  }, [downloadHref]);

  useEffect(() => {
    let cancelled = false;
    let restoreFrame = 0;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let handedOff = false;
    const vp = viewportRef.current;
    const sameDocument = loadedHrefRef.current === downloadHref;
    const savedScrollRatio = sameDocument && vp && vp.scrollHeight > 0 ? vp.scrollTop / vp.scrollHeight : 0;
    const startedAtForwardRevision = forwardScrollRevision.current;

    void (async () => {
      try {
        await ensurePdfWorkerConfigured(betterSidebar);
        let bytes: Uint8Array | null = null;
        const previewPdfProvider = (globalThis as any).__dshLatexPreviewPdfBytes__;
        if (typeof previewPdfProvider === 'function') {
          bytes = await previewPdfProvider(relPath);
        } else {
          const bustUrl = `${downloadHref}&rev=${latexSlice.pdfRevision}`;
          const res = await fetch(bustUrl, { credentials: 'same-origin', cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          bytes = new Uint8Array(await res.arrayBuffer());
        }
        if (cancelled || !bytes) {
          bytes = null;
          return;
        }

        loadingTask = pdfjsLib.getDocument({ data: bytes });
        bytes = null;
        loadingTaskRef.current = loadingTask;
        const doc = await loadingTask.promise;
        if (cancelled) {
          void doc.destroy().catch(() => {});
          return;
        }

        const outlinePromise = extractPdfOutline(doc);
        const geoms: PageGeometry[] = [];
        for (let p = 1; p <= doc.numPages; p += 1) {
          const pg = await doc.getPage(p);
          const v1 = pg.getViewport({ scale: 1 });
          geoms.push({ pageNumber: p, widthPt: v1.width, heightPt: v1.height });
        }
        const extractedOutline = await outlinePromise;
        if (cancelled) {
          void doc.destroy().catch(() => {});
          return;
        }

        handedOff = true;
        if (loadingTaskRef.current === loadingTask) loadingTaskRef.current = null;
        const prevDoc = pdfDocRef.current;
        pdfDocRef.current = doc;
        loadedHrefRef.current = downloadHref;
        setLoadFailure(null);
        setLoadedPdf({ href: downloadHref, doc, pages: geoms, outline: extractedOutline });
        if (prevDoc && prevDoc !== doc) {
          const prevTimer = pendingDestroyDocsRef.current.get(prevDoc);
          if (prevTimer !== undefined) window.clearTimeout(prevTimer);
          const destroyTimer = window.setTimeout(() => {
            pendingDestroyDocsRef.current.delete(prevDoc);
            void prevDoc.destroy().catch(() => {});
          }, 400);
          pendingDestroyDocsRef.current.set(prevDoc, destroyTimer);
        }

        if (savedScrollRatio > 0) {
          restoreFrame = requestAnimationFrame(() => {
            const el = viewportRef.current;
            const snapshot = store.getSnapshot();
            const pendingBox = inStudio ? snapshot.studioForwardBox : snapshot.lastForwardBox;
            if (cancelled || startedAtForwardRevision !== forwardScrollRevision.current
              || (pendingBox && sameLatexPath(pendingBox.pdfPath, relPath, effectiveCwd))) return;
            if (el && el.scrollHeight > 0) {
              el.scrollTop = Math.round(savedScrollRatio * el.scrollHeight);
            }
          });
        }
      } catch (err: any) {
        if (!cancelled) {
          setLoadFailure({ href: downloadHref, message: err instanceof Error ? err.message : String(err) });
        }
      }
    })();

    return () => {
      cancelled = true;
      if (restoreFrame) cancelAnimationFrame(restoreFrame);
      if (loadingTask && !handedOff) {
        if (loadingTaskRef.current === loadingTask) loadingTaskRef.current = null;
        void loadingTask.destroy().catch(() => {});
      }
    };
  }, [betterSidebar, downloadHref, effectiveCwd, inStudio, latexSlice.pdfRevision, relPath, store]);

  useLayoutEffect(() => {
    if (pdfDoc) {
      syncDomScale(liveScaleRef.current);
    }
  }, [pdfDoc, syncDomScale]);

  useLayoutEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !visible || pages.length === 0 || fitMode === 'manual') return undefined;

    let initialized = false;
    const recomputeFit = () => {
      if (vp.clientWidth <= 0 || vp.clientHeight <= 0) return;
      const next = pdfFitScale(vp, pages[0], fitMode);
      if (!initialized) {
        initialized = true;
        commitScaleNow(next);
      } else if (Math.abs(next - liveScaleRef.current) >= 0.002) {
        scheduleScaleCommit(next);
      }
    };

    recomputeFit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(recomputeFit);
    ro.observe(vp);
    return () => {
      ro.disconnect();
    };
  }, [pages, fitMode, visible, commitScaleNow, scheduleScaleCommit]);

  const zoomBy = useCallback((step: number, opts?: { preview?: boolean; anchorPoint?: ZoomAnchorPoint | null }) => {
    const next = pdfManualScale(liveScaleRef.current, step);
    if (next === liveScaleRef.current) return;
    setFitMode('manual');
    if (opts?.preview !== false) {
      scheduleScaleCommit(next, opts?.anchorPoint);
    } else {
      commitScaleNow(next);
    }
  }, [commitScaleNow, scheduleScaleCommit]);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || typeof window === 'undefined') return undefined;
    let frame = 0;
    let discreteSteps = 0;
    let pinchDeltaY = 0;
    let latestPoint: ZoomAnchorPoint | null = null;

    const onWheel = (event: WheelEvent) => {
      if (!isPdfZoomWheelEvent(event)) return;
      const target = event.target;
      if (!(target instanceof Node) || !shell.contains(target)) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      if (pages.length === 0) return;

      if (isSmoothPinchWheelEvent(event)) {
        pinchDeltaY += event.deltaY;
      } else {
        const step = pdfWheelZoomStep(event);
        if (!step) return;
        discreteSteps += step;
      }
      latestPoint = { clientX: event.clientX, clientY: event.clientY, target: event.target };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const delta = pinchDeltaY;
        const steps = discreteSteps;
        const point = latestPoint;
        pinchDeltaY = 0;
        discreteSteps = 0;
        latestPoint = null;
        if (!point) return;

        let next = liveScaleRef.current;
        if (delta !== 0) {
          next = computePdfPinchScale(next, delta);
        }
        if (steps !== 0) {
          next = pdfManualScale(next, Math.sign(steps));
        }
        if (next === liveScaleRef.current) return;
        setFitMode('manual');
        scheduleScaleCommit(next, point);
      });
    };

    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => {
      window.removeEventListener('wheel', onWheel, true);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [pages.length, scheduleScaleCommit]);

  const pageLayouts = useMemo(() => buildPdfPageLayouts(pages, scale), [pages, scale]);

  const computeVisibleNow = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp || pageLayouts.length === 0) return;
    const range = computePdfVisibleRange(pageLayouts, vp.scrollTop, vp.clientHeight, {
      overscanPx: 600,
      evictMargin: EVICT_MARGIN_PAGES,
    });
    currentPageRef.current = range.currentPage;
    renderScheduler.setCurrentPage(range.currentPage);
    setCurrentPage(prev => (prev === range.currentPage ? prev : range.currentPage));
    setVisibleRange(prev => (
      prev.currentPage === range.currentPage
      && prev.firstVisible === range.firstVisible
      && prev.lastVisible === range.lastVisible
      && prev.keepMinPage === range.keepMinPage
      && prev.keepMaxPage === range.keepMaxPage
      && prev.visiblePages.length === range.visiblePages.length
      && prev.visiblePages.every((p, idx) => p === range.visiblePages[idx])
        ? prev
        : range
    ));
  }, [pageLayouts, renderScheduler]);

  const scrollRafRef = useRef(0);
  const handleScroll = useCallback(() => {
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      computeVisibleNow();
    });
  }, [computeVisibleNow]);

  useEffect(() => () => {
    if (scrollRafRef.current) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = 0;
    }
  }, []);

  useEffect(() => {
    computeVisibleNow();
  }, [computeVisibleNow]);

  const visibleSet = useMemo(() => new Set(visibleRange.visiblePages), [visibleRange.visiblePages]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !visible || !forwardBox || vp.clientWidth === 0 || vp.clientHeight === 0
      || !sameLatexPath(forwardBox.pdfPath, relPath, effectiveCwd)) return;
    if (loadError || (pages.length > 0 && !pages.some(page => page.pageNumber === forwardBox.page))) {
      if (store.consumeForwardBox(forwardBox.nonce, inStudio, relPath) && !loadError) {
        setToast(t('syncDataUnavailable'));
      }
      return;
    }
    if (pages.length === 0 || (fitMode !== 'manual' && scale !== pdfFitScale(vp, pages[0], fitMode))) return;
    const slot = vp.querySelector<HTMLElement>(`[data-pdf-page="${forwardBox.page}"]`);
    if (!slot || !store.consumeForwardBox(forwardBox.nonce, inStudio, relPath)) return;

    forwardScrollRevision.current += 1;
    if (forwardBox.width <= 0 && forwardBox.height <= 0) return;
    setActiveHighlight({ ...forwardBox, key: forwardBox.nonce });
    const targetTop = slot.offsetTop + forwardBox.y * scale - vp.clientHeight * 0.32;
    const targetX = slot.getBoundingClientRect().left + (forwardBox.x + forwardBox.width / 2) * scale;
    const vpRect = vp.getBoundingClientRect();
    const left = targetX < vpRect.left || targetX > vpRect.left + vp.clientWidth
      ? vp.scrollLeft + targetX - vpRect.left - vp.clientWidth / 2
      : vp.scrollLeft;
    vp.scrollTo({ top: Math.max(0, targetTop), left: Math.max(0, left), behavior: 'smooth' });
  }, [effectiveCwd, fitMode, forwardBox, inStudio, loadError, pages, relPath, scale, store, t, visible]);

  useEffect(() => {
    if (!activeHighlight) return undefined;
    const timer = window.setTimeout(() => setActiveHighlight(null), 2800);
    return () => window.clearTimeout(timer);
  }, [activeHighlight]);

  useEffect(() => {
    const onDragStart = (event: DragEvent) => {
      if (shouldActivatePdfDragShield(event, shellRef.current)) {
        setDragShield(true);
      }
    };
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
    let rafId = 0;
    const syncSelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.anchorNode || !vp.contains(sel.anchorNode)) {
        setSelectedPdfText('');
        return;
      }
      setSelectedPdfText(normalizePdfSelectedText(sel.toString()));
    };
    const onSelectionChange = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncSelection();
      });
    };
    window.addEventListener('mouseup', syncSelection);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      window.removeEventListener('mouseup', syncSelection);
      document.removeEventListener('selectionchange', onSelectionChange);
      if (rafId) cancelAnimationFrame(rafId);
    };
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
        if (onInverseNavigate) {
          onInverseNavigate(res.target.file, res.target.line, {
            startLine: res.target.startLine,
            endLine: res.target.endLine,
          });
        } else {
          store.openFileInEditor(res.target.file, res.target.line);
        }
      }
    } catch (err: any) {
      setToast(err instanceof Error ? err.message : String(err));
    }
  }, [hasLatexProject, store, relPath, onInverseNavigate]);

  const jumpToPage = useCallback((p: number) => {
    const clamped = Math.max(1, Math.min(pages.length, p));
    const vp = viewportRef.current;
    if (!vp) return;
    const layout = pageLayouts[clamped - 1];
    if (layout) {
      vp.scrollTo({ top: Math.max(0, layout.top - 10), behavior: 'smooth' });
      return;
    }
    const slot = vp.querySelector<HTMLElement>(`[data-pdf-page="${clamped}"]`);
    if (slot) {
      vp.scrollTo({ top: Math.max(0, slot.offsetTop - 10), behavior: 'smooth' });
    }
  }, [pages.length, pageLayouts]);

  const tocRows = useMemo(
    () => flattenVisiblePdfOutline(outline, tocCollapsed, tocQuery),
    [outline, tocCollapsed, tocQuery],
  );
  const activeOutlineId = useMemo(
    () => findActiveOutlineId(outline, currentPage),
    [outline, currentPage],
  );

  const toggleTocNode = useCallback((id: string) => {
    setTocCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const jumpToOutlineItem = useCallback((node: PdfOutlineNode) => {
    if (node.pageNumber === null || pages.length === 0) return;
    const clamped = Math.max(1, Math.min(pages.length, node.pageNumber));
    const vp = viewportRef.current;
    if (!vp) return;
    forwardScrollRevision.current += 1;
    const layout = pageLayouts[clamped - 1];
    const pageGeom = pages[clamped - 1];
    if (layout && pageGeom) {
      const targetTop = computeOutlineScrollTop(layout, pageGeom.heightPt, scale, node.destTopPt);
      vp.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      jumpToPage(clamped);
    }
    if (!tocPinned) {
      setTocOpen(false);
    }
  }, [pages, pageLayouts, scale, jumpToPage, tocPinned]);

  useEffect(() => {
    if (!tocOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setTocOpen(false);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (tocPinned) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (tocPopoverRef.current?.contains(target) || tocBtnRef.current?.contains(target)) return;
      setTocOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [tocOpen, tocPinned]);

  useEffect(() => {
    if (!tocOpen || !activeOutlineId) return;
    const activeEl = tocPopoverRef.current?.querySelector<HTMLElement>('[data-toc-active="true"]');
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [tocOpen, activeOutlineId]);

  const highlightMatchesPdf = Boolean(
    activeHighlight && sameLatexPath(activeHighlight.pdfPath, relPath, effectiveCwd),
  );

  return (
    <div ref={shellRef} className="dbl-root dbl-pdf-shell">
      <div className="dbl-pdf-toolbar">
        <div className="dbl-pdf-toolbar-group" style={{ flex: '1 1 130px' }}>
          <button
            ref={tocBtnRef}
            type="button"
            className={`dbl-btn dbl-btn-sm ${tocOpen ? 'is-primary' : ''}`}
            aria-expanded={tocOpen}
            aria-haspopup="true"
            title={t('pdfTocTitle')}
            onClick={() => setTocOpen(v => !v)}
          >
            <TocIcon size={12} />
            <span>{t('pdfToc')}</span>
            {outlineCount > 0 && <span className="dbl-pill-count">{outlineCount}</span>}
          </button>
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
            onClick={() => zoomBy(-1, { preview: true })}
          >
            −
          </button>
          <span
            ref={zoomPercentRef}
            style={{ minWidth: 40, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}
          >
            {Math.round(liveScaleRef.current * 100)}%
          </span>
          <button
            type="button"
            className="dbl-btn dbl-btn-sm"
            onClick={() => zoomBy(1, { preview: true })}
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

      <div className="dbl-pdf-stage">
        {tocOpen && (
          <aside
            ref={tocPopoverRef}
            className="dbl-pdf-toc-popover"
            role="dialog"
            aria-label={t('pdfTocTitle')}
          >
            <div className="dbl-pdf-toc-header">
              <input
                type="search"
                className="dbl-input"
                placeholder={t('pdfTocSearchPlaceholder')}
                value={tocQuery}
                onChange={e => setTocQuery(e.target.value)}
              />
              <button
                type="button"
                className={`dbl-btn dbl-btn-sm dbl-icon-btn ${tocPinned ? 'is-primary' : ''}`}
                title={tocPinned ? t('pdfTocUnpin') : t('pdfTocPin')}
                aria-pressed={tocPinned}
                onClick={() => setTocPinned(v => !v)}
              >
                <PinIcon size={11} />
              </button>
              <button
                type="button"
                className="dbl-btn dbl-btn-sm dbl-icon-btn"
                title={t('searchClose')}
                aria-label={t('searchClose')}
                onClick={() => setTocOpen(false)}
              >
                <CloseIcon size={11} />
              </button>
            </div>
            <div className="dbl-pdf-toc-body">
              {outline.length === 0 ? (
                <div className="dbl-pdf-toc-empty">
                  <div>{t('pdfTocEmpty')}</div>
                  {hasLatexProject && (
                    <div className="dbl-pdf-toc-empty-hint">{t('pdfTocEmptyHint')}</div>
                  )}
                </div>
              ) : tocRows.length === 0 ? (
                <div className="dbl-pdf-toc-empty">{t('pdfTocNoMatch')}</div>
              ) : (
                <ul className="dbl-pdf-toc-list">
                  {tocRows.map(({ node, hasChildren, isCollapsed }) => {
                    const isActive = node.id === activeOutlineId;
                    const disabled = node.pageNumber === null;
                    return (
                      <li key={node.id}>
                        <button
                          type="button"
                          className={`dbl-pdf-toc-item ${isActive ? 'is-active' : ''}`}
                          data-toc-active={isActive ? 'true' : undefined}
                          style={{ paddingInlineStart: `${7 + Math.min(node.level, 5) * 12}px` }}
                          disabled={disabled}
                          title={node.pageNumber !== null ? `${node.title} (P${node.pageNumber})` : node.title}
                          onClick={() => jumpToOutlineItem(node)}
                        >
                          <span className="dbl-pdf-toc-item-main">
                            {hasChildren ? (
                              <span
                                className={`dbl-pdf-toc-toggle ${isCollapsed ? '' : 'is-expanded'}`}
                                role="button"
                                tabIndex={-1}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleTocNode(node.id);
                                }}
                              >
                                <ChevronRightIcon size={10} />
                              </span>
                            ) : (
                              <span className="dbl-pdf-toc-spacer" aria-hidden="true" />
                            )}
                            <span
                              className="dbl-pdf-toc-title"
                              style={{
                                fontWeight: node.bold ? 600 : undefined,
                                fontStyle: node.italic ? 'italic' : undefined,
                              }}
                            >
                              {node.title}
                            </span>
                          </span>
                          {node.pageNumber !== null && (
                            <span className="dbl-pdf-toc-page">P{node.pageNumber}</span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>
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
          {pdfDoc && (
            <div ref={pagesContainerRef} className="dbl-pdf-pages">
              {pages.map(geom => (
                <PdfPageCanvas
                  key={geom.pageNumber}
                  pdfDoc={pdfDoc}
                  geom={geom}
                  scale={scale}
                  visible={visibleSet.has(geom.pageNumber)}
                  keepAlive={geom.pageNumber >= visibleRange.keepMinPage && geom.pageNumber <= visibleRange.keepMaxPage}
                  renderScheduler={renderScheduler}
                  highlightBox={highlightMatchesPdf && (
                    activeHighlight!.page === geom.pageNumber
                    || Boolean(activeHighlight!.rects?.some(r => r.page === geom.pageNumber))
                  ) ? activeHighlight : null}
                  enableInverseSync={hasLatexProject}
                  onInverseSyncClick={handleInverseSyncClick}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {selectedPdfText && (
        <div className="dbl-selection-bar">
          <button
            type="button"
            className="dbl-btn dbl-btn-sm"
            onClick={() => {
              void copyTextFallback(selectedPdfText);
              setToast(t('copiedFallback'));
              setSelectedPdfText('');
              window.getSelection()?.removeAllRanges();
            }}
          >
            <span>{t('copySelection')}</span>
          </button>
          <button
            type="button"
            className="dbl-btn dbl-btn-sm is-primary"
            onClick={() => {
              const prompt = `From PDF \`${relPath}\` (Page ${currentPage}):\n> ${selectedPdfText.replace(/\n+/g, '\n> ')}`;
              const ch = deliverTextToComposer(contexts, scope?.sessionId, prompt);
              setToast(ch === 'composer' ? t('sentToChat') : t('copiedFallback'));
              setSelectedPdfText('');
              window.getSelection()?.removeAllRanges();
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
