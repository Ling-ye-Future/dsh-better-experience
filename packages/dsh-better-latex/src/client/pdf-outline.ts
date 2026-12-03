import type { PdfPageLayout } from './pdf-zoom.js';

export interface PdfOutlineNode {
  id: string;
  title: string;
  level: number;
  pageNumber: number | null;
  destTopPt: number | null;
  bold?: boolean;
  italic?: boolean;
  children: PdfOutlineNode[];
}

export interface FlattenedPdfOutlineRow {
  node: PdfOutlineNode;
  hasChildren: boolean;
  isCollapsed: boolean;
}

export interface PdfOutlineDocumentLike {
  numPages?: number;
  getOutline: () => Promise<any[] | null>;
  getDestination?: (id: string) => Promise<any[] | null>;
  getPageIndex?: (ref: any) => Promise<number>;
}

function getDestFitName(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof (raw as { name?: unknown }).name === 'string') {
    return (raw as { name: string }).name;
  }
  return '';
}

function extractDestTopPt(destArray: readonly any[]): number | null {
  const fitName = getDestFitName(destArray[1]);
  let rawTop: unknown = null;
  if (fitName === 'XYZ') {
    rawTop = destArray[3];
  } else if (fitName === 'FitH' || fitName === 'FitBH') {
    rawTop = destArray[2];
  } else if (fitName === 'FitR') {
    rawTop = destArray[5];
  }
  return typeof rawTop === 'number' && Number.isFinite(rawTop) ? rawTop : null;
}

async function resolvePdfDestination(
  pdfDoc: PdfOutlineDocumentLike,
  dest: unknown,
  destCache: Map<string, any[] | null>,
  pageIndexCache: Map<string, number | null>,
): Promise<{ pageNumber: number | null; destTopPt: number | null }> {
  if (!dest) return { pageNumber: null, destTopPt: null };
  let resolved: any[] | null = null;
  try {
    if (typeof dest === 'string') {
      if (destCache.has(dest)) {
        resolved = destCache.get(dest) ?? null;
      } else {
        const fetched = typeof pdfDoc.getDestination === 'function'
          ? await pdfDoc.getDestination(dest)
          : null;
        resolved = Array.isArray(fetched) ? fetched : null;
        destCache.set(dest, resolved);
      }
    } else if (Array.isArray(dest)) {
      resolved = dest;
    }
  } catch {
    return { pageNumber: null, destTopPt: null };
  }

  if (!resolved || resolved.length === 0) {
    return { pageNumber: null, destTopPt: null };
  }

  const ref = resolved[0];
  let pageIndex: number | null = null;
  try {
    if (typeof ref === 'number' && Number.isInteger(ref) && ref >= 0) {
      pageIndex = ref;
    } else if (ref && typeof ref === 'object' && typeof pdfDoc.getPageIndex === 'function') {
      const cacheKey = typeof ref.num === 'number' ? `${ref.num}:${ref.gen ?? 0}` : null;
      if (cacheKey && pageIndexCache.has(cacheKey)) {
        pageIndex = pageIndexCache.get(cacheKey) ?? null;
      } else {
        const idx = await pdfDoc.getPageIndex(ref);
        pageIndex = typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 ? idx : null;
        if (cacheKey) pageIndexCache.set(cacheKey, pageIndex);
      }
    }
  } catch {
    pageIndex = null;
  }

  if (pageIndex === null) {
    return { pageNumber: null, destTopPt: null };
  }
  if (typeof pdfDoc.numPages === 'number' && pdfDoc.numPages > 0 && pageIndex >= pdfDoc.numPages) {
    return { pageNumber: null, destTopPt: null };
  }

  return {
    pageNumber: pageIndex + 1,
    destTopPt: extractDestTopPt(resolved),
  };
}

/**
 * Extract embedded PDF bookmarks (`pdfDoc.getOutline()`) into a normalized tree
 * with resolved 1-based page numbers and optional PDF vertical destination offsets.
 */
export async function extractPdfOutline(pdfDoc: PdfOutlineDocumentLike | null | undefined): Promise<PdfOutlineNode[]> {
  if (!pdfDoc || typeof pdfDoc.getOutline !== 'function') return [];
  let rawOutline: any[] | null = null;
  try {
    rawOutline = await pdfDoc.getOutline();
  } catch {
    return [];
  }
  if (!Array.isArray(rawOutline) || rawOutline.length === 0) return [];

  const destCache = new Map<string, any[] | null>();
  const pageIndexCache = new Map<string, number | null>();

  const walk = async (items: readonly any[], level: number, prefix: string): Promise<PdfOutlineNode[]> => {
    const out: PdfOutlineNode[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || typeof item !== 'object') continue;
      const id = `${prefix}-${i}`;
      const title = String(item.title ?? '').replace(/\s+/g, ' ').trim();
      const children = Array.isArray(item.items) && item.items.length > 0
        ? await walk(item.items, level + 1, id)
        : [];
      if (!title && children.length === 0) continue;
      const { pageNumber, destTopPt } = await resolvePdfDestination(pdfDoc, item.dest, destCache, pageIndexCache);
      out.push({
        id,
        title: title || '(Untitled)',
        level,
        pageNumber,
        destTopPt,
        bold: Boolean(item.bold),
        italic: Boolean(item.italic),
        children,
      });
    }
    return out;
  };

  return walk(rawOutline, 0, 'o');
}

export function countPdfOutlineNodes(nodes: readonly PdfOutlineNode[]): number {
  let count = 0;
  for (const node of nodes) {
    count += 1 + countPdfOutlineNodes(node.children);
  }
  return count;
}

export function filterPdfOutline(nodes: readonly PdfOutlineNode[], query: string): PdfOutlineNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...nodes];
  const filtered: PdfOutlineNode[] = [];
  for (const node of nodes) {
    const matchedChildren = filterPdfOutline(node.children, q);
    if (node.title.toLowerCase().includes(q) || matchedChildren.length > 0) {
      filtered.push({ ...node, children: matchedChildren });
    }
  }
  return filtered;
}

export function flattenVisiblePdfOutline(
  nodes: readonly PdfOutlineNode[],
  collapsedIds: ReadonlySet<string>,
  query = '',
): FlattenedPdfOutlineRow[] {
  const searching = query.trim().length > 0;
  const source = searching ? filterPdfOutline(nodes, query) : nodes;
  const rows: FlattenedPdfOutlineRow[] = [];

  const visit = (list: readonly PdfOutlineNode[]) => {
    for (const node of list) {
      const hasChildren = node.children.length > 0;
      const isCollapsed = !searching && hasChildren && collapsedIds.has(node.id);
      rows.push({ node, hasChildren, isCollapsed });
      if (hasChildren && !isCollapsed) {
        visit(node.children);
      }
    }
  };
  visit(source);
  return rows;
}

export function findActiveOutlineId(nodes: readonly PdfOutlineNode[], currentPage: number): string | null {
  if (!Number.isFinite(currentPage) || currentPage < 1) return null;
  let activeId: string | null = null;
  let bestPage = -1;
  const visit = (list: readonly PdfOutlineNode[]) => {
    for (const node of list) {
      if (node.pageNumber !== null && node.pageNumber <= currentPage && node.pageNumber >= bestPage) {
        bestPage = node.pageNumber;
        activeId = node.id;
      }
      if (node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return activeId;
}

export function computeOutlineScrollTop(
  layout: PdfPageLayout | undefined,
  pageHeightPt: number,
  scale: number,
  destTopPt?: number | null,
): number {
  if (!layout) return 0;
  if (
    typeof destTopPt === 'number'
    && Number.isFinite(destTopPt)
    && Number.isFinite(pageHeightPt)
    && pageHeightPt > 0
    && Number.isFinite(scale)
    && scale > 0
  ) {
    const offsetPt = Math.max(0, Math.min(pageHeightPt, pageHeightPt - destTopPt));
    return Math.max(0, Math.round(layout.top + offsetPt * scale - 14));
  }
  return Math.max(0, Math.round(layout.top - 10));
}
