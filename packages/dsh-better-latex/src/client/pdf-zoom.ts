export const MAX_CANVAS_PIXELS = 16_000_000;
export const EVICT_MARGIN_PAGES = 3;
export const MIN_PDF_SCALE = 0.4;
export const MAX_PDF_SCALE = 3.5;
export const SCALE_COMMIT_DEBOUNCE_MS = 200;

export function isPdfZoomWheelEvent(event: Pick<WheelEvent, 'ctrlKey' | 'metaKey'>): boolean {
  return Boolean(event.ctrlKey || event.metaKey);
}

/**
 * Detect continuous trackpad pinch-zoom wheel events (small pixel-mode deltaY)
 * versus discrete mouse wheel notches (larger deltaY or line/page deltaMode).
 */
export function isSmoothPinchWheelEvent(
  event: Pick<WheelEvent, 'ctrlKey' | 'metaKey' | 'deltaY' | 'deltaMode'>,
): boolean {
  if (!isPdfZoomWheelEvent(event)) return false;
  if (event.deltaMode !== 0) return false;
  return Number.isFinite(event.deltaY) && event.deltaY !== 0 && Math.abs(event.deltaY) < 50;
}

export function pdfWheelZoomStep(event: Pick<WheelEvent, 'ctrlKey' | 'metaKey' | 'deltaY' | 'deltaX'>): number {
  if (!isPdfZoomWheelEvent(event)) return 0;
  const primary = Number.isFinite(event.deltaY) && event.deltaY !== 0
    ? event.deltaY
    : (Number.isFinite(event.deltaX) && event.deltaX !== 0 ? event.deltaX : 0);
  if (primary === 0) return 0;
  return -Math.sign(primary);
}

export function pdfManualScale(scale: number, step: number): number {
  // Auto-fit can be outside the manual range. Never move in the opposite direction.
  if ((step < 0 && scale < MIN_PDF_SCALE) || (step > 0 && scale > MAX_PDF_SCALE)) return scale;
  return Math.min(MAX_PDF_SCALE, Math.max(MIN_PDF_SCALE, Number((scale + step * 0.15).toFixed(2))));
}

/**
 * Exponential smooth pinch zoom for continuous trackpad deltas.
 * Negative deltaY zooms in; positive deltaY zooms out.
 */
export function computePdfPinchScale(scale: number, deltaY: number): number {
  if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(deltaY) || deltaY === 0) {
    return scale;
  }
  if ((deltaY > 0 && scale < MIN_PDF_SCALE) || (deltaY < 0 && scale > MAX_PDF_SCALE)) {
    return scale;
  }
  const clampedDelta = Math.max(-240, Math.min(240, deltaY));
  const next = scale * Math.exp(-clampedDelta * 0.008);
  return Math.min(MAX_PDF_SCALE, Math.max(MIN_PDF_SCALE, Number(next.toFixed(3))));
}

/**
 * Clamp devicePixelRatio so a rendered PDF page canvas never exceeds `maxPixels`
 * (default 16M pixels ≈ 64 MB RGBA backing store).
 */
export function computeEffectivePdfDpr(
  widthPt: number,
  heightPt: number,
  scale: number,
  dpr: number,
  maxPixels = MAX_CANVAS_PIXELS,
): number {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(2.5, dpr) : 1;
  if (
    !Number.isFinite(widthPt) || !Number.isFinite(heightPt) || !Number.isFinite(scale)
    || widthPt <= 0 || heightPt <= 0 || scale <= 0
    || !Number.isFinite(maxPixels) || maxPixels <= 0
  ) {
    return safeDpr;
  }
  const basePixels = widthPt * scale * heightPt * scale;
  if (basePixels <= 0) return safeDpr;
  const maxDpr = Math.sqrt(maxPixels / basePixels);
  if (safeDpr <= maxDpr) return safeDpr;
  return Math.max(0.05, maxDpr);
}

export interface PdfPageLayout {
  pageNumber: number;
  top: number;
  bottom: number;
  height: number;
}

export interface PdfVisibleRange {
  currentPage: number;
  visiblePages: number[];
  firstVisible: number;
  lastVisible: number;
  keepMinPage: number;
  keepMaxPage: number;
}

/**
 * Precompute cumulative vertical page offsets matching `.dbl-pdf-viewport` layout.
 */
export function buildPdfPageLayouts(
  pages: ReadonlyArray<{ pageNumber: number; heightPt: number }>,
  scale: number,
  opts: { paddingTop?: number; gap?: number; borderPx?: number } = {},
): PdfPageLayout[] {
  const paddingTop = opts.paddingTop ?? 14;
  const gap = opts.gap ?? 14;
  const borderPx = opts.borderPx ?? 2;
  const layouts: PdfPageLayout[] = [];
  let cursor = paddingTop;
  for (let i = 0; i < pages.length; i += 1) {
    const height = Math.round(pages[i].heightPt * scale) + borderPx;
    const top = cursor;
    const bottom = top + height;
    layouts.push({ pageNumber: pages[i].pageNumber, top, bottom, height });
    cursor = bottom + gap;
  }
  return layouts;
}

/**
 * Binary search the first page index with `layout.bottom >= targetY`.
 * Returns `layouts.length` if all pages end above `targetY`.
 */
export function lowerBoundPdfPageByBottom(layouts: ReadonlyArray<PdfPageLayout>, targetY: number): number {
  let lo = 0;
  let hi = layouts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layouts[mid].bottom < targetY) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Compute current page, visible window (with overscan + immediate neighbors),
 * and canvas eviction bounds in O(log N) time using binary search over cumulative page layouts.
 */
export function computePdfVisibleRange(
  layouts: ReadonlyArray<PdfPageLayout>,
  scrollTop: number,
  viewportHeight: number,
  opts: { overscanPx?: number; evictMargin?: number } = {},
): PdfVisibleRange {
  const total = layouts.length;
  if (total === 0) {
    return {
      currentPage: 1,
      visiblePages: [],
      firstVisible: 1,
      lastVisible: 1,
      keepMinPage: 1,
      keepMaxPage: 1,
    };
  }

  const overscanPx = opts.overscanPx ?? 600;
  const evictMargin = opts.evictMargin ?? EVICT_MARGIN_PAGES;
  const vpTop = Math.max(0, scrollTop);
  const vpBottom = vpTop + Math.max(0, viewportHeight);

  // 1. Find currentPage (maximum overlap with [vpTop, vpBottom]) via binary search
  let bestIdx = lowerBoundPdfPageByBottom(layouts, vpTop);
  if (bestIdx >= total) {
    bestIdx = total - 1;
  } else {
    let bestOverlap = -Infinity;
    let candidateIdx = bestIdx;
    for (let i = bestIdx; i < total; i += 1) {
      const l = layouts[i];
      if (l.top > vpBottom && i > bestIdx) break;
      const overlap = Math.min(vpBottom, l.bottom) - Math.max(vpTop, l.top);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        candidateIdx = i;
      }
      if (l.bottom >= vpBottom) break;
    }
    bestIdx = candidateIdx;
  }

  const currentPage = layouts[bestIdx].pageNumber;

  // 2. Find pages intersecting [vpTop - overscanPx, vpBottom + overscanPx] via binary search
  const visSet = new Set<number>();
  const scanTop = Math.max(0, vpTop - overscanPx);
  const scanBottom = vpBottom + overscanPx;
  const startIdx = lowerBoundPdfPageByBottom(layouts, scanTop);
  for (let i = startIdx; i < total; i += 1) {
    const l = layouts[i];
    if (l.top > scanBottom) break;
    visSet.add(l.pageNumber);
  }

  visSet.add(currentPage);
  if (bestIdx > 0) visSet.add(layouts[bestIdx - 1].pageNumber);
  if (bestIdx + 1 < total) visSet.add(layouts[bestIdx + 1].pageNumber);

  const visiblePages = [...visSet].sort((a, b) => a - b);
  const firstVisible = visiblePages[0] ?? currentPage;
  const lastVisible = visiblePages[visiblePages.length - 1] ?? currentPage;

  const minPageNum = layouts[0].pageNumber;
  const maxPageNum = layouts[total - 1].pageNumber;
  const keepMinPage = Math.max(minPageNum, firstVisible - evictMargin);
  const keepMaxPage = Math.min(maxPageNum, lastVisible + evictMargin);

  return {
    currentPage,
    visiblePages,
    firstVisible,
    lastVisible,
    keepMinPage,
    keepMaxPage,
  };
}

export interface PdfRenderTask {
  pageNumber: number;
  run: (signal: AbortSignal) => Promise<void>;
}

export interface PdfRenderScheduler {
  enqueue(task: PdfRenderTask): () => void;
  setCurrentPage(pageNumber: number): void;
  pause(): void;
  resume(): void;
  cancelAll(): void;
  dispose(): void;
  pendingCount(): number;
}

function defaultYieldFrame(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Single-channel priority render scheduler for PDF pages.
 * Always renders the page closest to `currentPage` first, yields a frame between
 * pages so scroll/zoom input is never starved, and aborts in-flight work immediately
 * when a new zoom gesture begins.
 */
export function createPdfRenderScheduler(
  opts: { yieldFrame?: () => Promise<void> } = {},
): PdfRenderScheduler {
  const yieldFrame = opts.yieldFrame ?? defaultYieldFrame;

  interface QueueEntry {
    pageNumber: number;
    run: (signal: AbortSignal) => Promise<void>;
    token: number;
  }

  const pending = new Map<number, QueueEntry>();
  let active: (QueueEntry & { controller: AbortController }) | null = null;
  let currentPage = 1;
  let paused = false;
  let disposed = false;
  let pumping = false;
  let seq = 0;

  function pickNext(): QueueEntry | null {
    let best: QueueEntry | null = null;
    let bestDist = Infinity;
    for (const entry of pending.values()) {
      const dist = Math.abs(entry.pageNumber - currentPage);
      if (
        dist < bestDist
        || (
          dist === bestDist
          && best !== null
          && (
            (entry.pageNumber >= currentPage && best.pageNumber < currentPage)
            || (
              (entry.pageNumber >= currentPage) === (best.pageNumber >= currentPage)
              && entry.pageNumber < best.pageNumber
            )
          )
        )
      ) {
        best = entry;
        bestDist = dist;
      }
    }
    return best;
  }

  function startPump(): void {
    if (pumping || paused || disposed || pending.size === 0) return;
    pumping = true;
    void (async () => {
      try {
        while (!paused && !disposed && pending.size > 0) {
          const next = pickNext();
          if (!next) break;
          pending.delete(next.pageNumber);
          const controller = new AbortController();
          const current = { ...next, controller };
          active = current;
          try {
            await next.run(controller.signal);
          } catch {
            // Canceled or superseded render tasks are expected.
          } finally {
            if (active === current) {
              active = null;
            }
          }
          if (!paused && !disposed && pending.size > 0) {
            await yieldFrame();
          }
        }
      } finally {
        pumping = false;
        if (!paused && !disposed && pending.size > 0) {
          startPump();
        }
      }
    })();
  }

  return {
    enqueue(task: PdfRenderTask): () => void {
      if (disposed) return () => {};
      const token = ++seq;
      const entry: QueueEntry = { pageNumber: task.pageNumber, run: task.run, token };
      if (active && active.pageNumber === task.pageNumber) {
        active.controller.abort();
      }
      pending.set(task.pageNumber, entry);
      startPump();

      return () => {
        const queued = pending.get(task.pageNumber);
        if (queued && queued.token === token) {
          pending.delete(task.pageNumber);
        }
        if (active && active.token === token) {
          active.controller.abort();
        }
      };
    },
    setCurrentPage(pageNumber: number): void {
      if (Number.isFinite(pageNumber) && pageNumber >= 1) {
        currentPage = pageNumber;
      }
    },
    pause(): void {
      paused = true;
      if (active) {
        const interrupted = active;
        if (!pending.has(interrupted.pageNumber)) {
          pending.set(interrupted.pageNumber, {
            pageNumber: interrupted.pageNumber,
            run: interrupted.run,
            token: interrupted.token,
          });
        }
        interrupted.controller.abort();
      }
    },
    resume(): void {
      if (disposed) return;
      paused = false;
      startPump();
    },
    cancelAll(): void {
      pending.clear();
      if (active) {
        active.controller.abort();
      }
    },
    dispose(): void {
      disposed = true;
      paused = true;
      pending.clear();
      if (active) {
        active.controller.abort();
      }
    },
    pendingCount(): number {
      return pending.size;
    },
  };
}
