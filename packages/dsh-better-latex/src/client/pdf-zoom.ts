export const MAX_CANVAS_PIXELS = 16_000_000;
export const EVICT_MARGIN_PAGES = 3;

export function isPdfZoomWheelEvent(event: Pick<WheelEvent, 'ctrlKey' | 'metaKey'>): boolean {
  return Boolean(event.ctrlKey || event.metaKey);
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
  if ((step < 0 && scale < 0.4) || (step > 0 && scale > 3.5)) return scale;
  return Math.min(3.5, Math.max(0.4, Number((scale + step * 0.15).toFixed(2))));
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
