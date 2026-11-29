import { ANNOTATABLE_KINDS, HOVERABLE_KINDS, NON_SELECTABLE_KINDS } from './markdown.js';

export const BLOCK_MARKER = '[data-dbp-plan-lines]';
export const TARGET_SELECTOR = '[data-dbp-annotation-kind]';
export const EXCLUDED_SELECTION_SELECTOR = 'iframe,svg,.katex,.katex-display,.katex-error,.math-inline,.math-display,.language-math,.dbp-code-header,.dbp-callout-label,.dbp-visually-hidden,.dbp-file-error:not(:empty),.dbv-carousel-nav,.dbf-toolbar,.dbf-view-tabs,.dbf-node-file';

const elementOf = node => (node?.nodeType === 1 ? node : node?.parentElement);
const validLines = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start;
const validOffsets = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
const isOverLimit = (text, max) => text.length > max && (text.length > max * 2 || [...text].length > max);

export function readAnnotationLines(block) {
  const [lineStart, lineEnd] = String(block?.dataset?.dbpPlanLines ?? '').split(':').map(Number);
  return validLines(lineStart, lineEnd) ? { lineStart, lineEnd } : undefined;
}

function readCellCoordinates(block) {
  const row = block.closest('tr');
  const table = row?.closest('table');
  if (!table) return null;
  const rowIndex = Array.from(table.querySelectorAll('tr')).indexOf(row) + 1;
  const colIndex = Array.from(row.querySelectorAll('th,td')).indexOf(block) + 1;
  return rowIndex && colIndex ? { row: rowIndex, column: colIndex } : null;
}

export function readAnnotationTarget(block, scope) {
  const kind = block?.dataset?.dbpAnnotationKind;
  const [startOffset, endOffset] = String(block?.dataset?.dbpAnnotationOffsets ?? '').split(':').map(Number);
  if (!ANNOTATABLE_KINDS.has(kind) || !validOffsets(startOffset, endOffset)) return undefined;
  const target = { kind, scope, source: { startOffset, endOffset } };
  if (kind === 'cell') {
    const coords = readCellCoordinates(block);
    if (!coords) return undefined;
    target.row = coords.row;
    target.column = coords.column;
  }
  return target;
}

export function wholeBlockAnchor(block, markdown, maxQuote = 400) {
  const lines = readAnnotationLines(block);
  const target = readAnnotationTarget(block, 'whole');
  if (!lines || !target || target.source.endOffset > markdown.length) return undefined;
  const excerpt = markdown.slice(target.source.startOffset, target.source.endOffset).trim();
  const chars = [...excerpt.slice(0, maxQuote * 2 + 2)];
  const quote = chars.length > maxQuote
    ? chars.slice(0, maxQuote - 1).join('') + '…'
    : excerpt;
  return { ...lines, quote, target };
}

function isLegacyParagraphOrListBlock(block) {
  const kind = block.dataset?.dbpAnnotationKind;
  return !kind || kind === 'paragraph' || kind === 'list-item';
}

export function findLocatedAnnotationBlock(article, { lineStart, lineEnd, target } = {}) {
  if (!article || !validLines(lineStart, lineEnd)) return undefined;
  if (target) {
    const { kind, source } = target;
    if (!ANNOTATABLE_KINDS.has(kind) || !validOffsets(source?.startOffset, source?.endOffset)) return undefined;
    return article.querySelector(`[data-dbp-annotation-kind="${kind}"][data-dbp-annotation-offsets="${source.startOffset}:${source.endOffset}"]`) ?? undefined;
  }
  const matches = article.querySelectorAll(`[data-dbp-plan-lines="${lineStart}:${lineEnd}"]`);
  return Array.from(matches).reverse().find(isLegacyParagraphOrListBlock);
}

export function resolveHoverAnnotationBlock(target, article) {
  if (!target || typeof target.closest !== 'function' || !article) return null;
  const flowDiagram = target.closest('[data-dbp-annotation-kind="flow-diagram"]');
  if (flowDiagram && article.contains(flowDiagram)) return flowDiagram;
  const carousel = target.closest('[data-dbp-annotation-kind="carousel"]');
  if (carousel && article.contains(carousel)) return carousel;
  const table = target.closest('[data-dbp-annotation-kind="table"]');
  if (table && article.contains(table)) return table;
  const block = target.closest(TARGET_SELECTOR);
  if (!block || !HOVERABLE_KINDS.has(block.dataset?.dbpAnnotationKind) || !article.contains(block)) {
    return null;
  }
  return block;
}

export function computeWholeBlockHoverPosition(block, article, preview, panel, view) {
  if (!block || !article || !preview || !panel) return null;
  const rect = block.getBoundingClientRect();
  const pane = preview.getBoundingClientRect();
  const header = panel.getBoundingClientRect();
  const paneRight = Math.min(pane.left + (preview.clientWidth || pane.width), view?.innerWidth || pane.right);
  const paneBottom = Math.min(pane.top + (preview.clientHeight || pane.height), view?.innerHeight || pane.bottom);
  const top = Math.max(rect.top, pane.top, header.bottom, 0);
  const right = Math.min(paneRight, article.getBoundingClientRect().right);
  const left = right - 32;
  if (top >= rect.bottom || top + 26 > paneBottom || left < pane.left || left < rect.right) {
    return null;
  }
  const tone = block.closest?.('blockquote[data-tone]')?.dataset?.tone;
  return {
    block,
    tone,
    x: left - header.left - (panel.clientLeft || 0),
    y: top - header.top - (panel.clientTop || 0),
  };
}

function isSelectionFullyInView(selection, view) {
  return Boolean(
    selection.width && selection.height
    && selection.left >= view.left && selection.right <= view.right
    && selection.top >= view.top && selection.bottom <= view.bottom,
  );
}

export function annotationButtonPosition(selection, view, button) {
  const gap = 6;
  const { left, right, top, bottom } = view;
  if (!isSelectionFullyInView(selection, view) || button.width + 2 * gap > right - left) return undefined;
  const below = selection.bottom + gap;
  const above = selection.top - button.height - gap;
  const y = below + button.height <= bottom ? below : above >= top ? above : undefined;
  if (y === undefined) return undefined;
  return { left: Math.max(left + gap, Math.min(selection.right - button.width, right - button.width - gap)), top: y };
}

function clipRect(rect, view) {
  if (!rect) return undefined;
  const rLeft = rect.left;
  const rRight = rect.right ?? (rect.left + rect.width);
  const rTop = rect.top;
  const rBottom = rect.bottom ?? (rect.top + rect.height);
  if (!(rRight > rLeft && rBottom > rTop)) return undefined;
  const left = Math.max(view.left, rLeft);
  const right = Math.min(view.right, rRight);
  const top = Math.max(view.top, rTop);
  const bottom = Math.min(view.bottom, rBottom);
  const width = right - left;
  const height = bottom - top;
  return width > 0 && height > 0 ? { left, right, top, bottom, width, height } : undefined;
}

function canPopupFitInView(view, button, gap) {
  return Boolean(
    button?.width && button?.height
    && button.width + 2 * gap <= view.right - view.left + 1
    && button.height + 2 * gap <= view.bottom - view.top + 1,
  );
}

function unionRectBounds(visible) {
  const first = visible[visible.length - 1];
  let top = first.top;
  let bottom = first.bottom;
  for (const rect of visible) {
    top = Math.min(top, rect.top);
    bottom = Math.max(bottom, rect.bottom);
  }
  return { lastRight: first.right, top, bottom };
}

export function selectionPopupPosition(rects, view, button) {
  const gap = 6;
  if (!canPopupFitInView(view, button, gap)) return undefined;
  const visible = (rects ?? []).map(rect => clipRect(rect, view)).filter(Boolean);
  if (visible.length === 0) return undefined;
  const bounds = unionRectBounds(visible);
  const { left, right, top, bottom } = view;
  const below = bounds.bottom + gap;
  const above = bounds.top - button.height - gap;
  const rawTop = below + button.height <= bottom ? below : above >= top ? above : below;
  return {
    left: Math.max(left + gap, Math.min(bounds.lastRight - button.width, right - button.width - gap)),
    top: Math.max(top + gap, Math.min(rawTop, bottom - button.height - gap)),
  };
}

const isTextNode = node => node?.nodeType === 3 || node?.nodeType === 4;
const nodeLength = node => (isTextNode(node) ? (node.length ?? node.nodeValue?.length ?? 0) : (node?.childNodes?.length ?? 0));
const leafEndOffset = node => (isTextNode(node) ? nodeLength(node) : 1);
const isBlankInterBlockLeaf = node => !elementOf(node)?.closest(`${EXCLUDED_SELECTION_SELECTOR},pre`)
  && (node?.nodeType === 8 || (isTextNode(node) && /^\s*$/.test(node.nodeValue ?? '')));

function deepestLeaf(node, forward) {
  let current = node;
  while (forward ? current?.firstChild : current?.lastChild) {
    current = forward ? current.firstChild : current.lastChild;
  }
  return current;
}

function adjacentLeaf(root, node, forward) {
  let current = node;
  while (current && current !== root) {
    const sibling = forward ? current.nextSibling : current.previousSibling;
    if (sibling) return deepestLeaf(sibling, forward);
    current = current.parentNode;
  }
  return null;
}

function isOrderPreserved(start, end) {
  if (!start || !end) return false;
  if (start === end) return true;
  if (typeof start.contains === 'function' && start.contains(end)) return true;
  if (typeof end.contains === 'function' && end.contains(start)) return false;
  if (typeof start.compareDocumentPosition === 'function') {
    return Boolean(start.compareDocumentPosition(end) & 4);
  }
  return false;
}

function canNormalizeRange(article, range, start) {
  return Boolean(
    article && range
    && typeof range.startOffset === 'number'
    && typeof range.endOffset === 'number'
    && typeof start?.compareDocumentPosition === 'function',
  );
}

function descendStartEndpoint(article, start, startOffset, end) {
  if (start.nodeType !== 1) return { node: start, offset: startOffset };
  const children = start.childNodes;
  if (children?.[startOffset]) {
    return { node: deepestLeaf(children[startOffset], true), offset: 0 };
  }
  if (startOffset >= (children?.length ?? 0)) {
    const next = adjacentLeaf(article, start, true);
    if (next && article.contains(next) && isOrderPreserved(next, end)) {
      return { node: next, offset: 0 };
    }
  }
  return { node: start, offset: startOffset };
}

function descendEndEndpoint(end, endOffset) {
  if (end.nodeType === 1 && endOffset > 0 && end.childNodes?.[endOffset - 1]) {
    const leaf = deepestLeaf(end.childNodes[endOffset - 1], false);
    return { node: leaf, offset: leafEndOffset(leaf) };
  }
  return { node: end, offset: endOffset };
}

function retreatZeroWidthEnd(article, sNode, endPoint) {
  let { node: eNode, offset: eOff } = endPoint;
  while (eNode && eOff === 0) {
    const prev = adjacentLeaf(article, eNode, false);
    if (!prev || !article.contains(prev) || !isOrderPreserved(sNode, prev)) break;
    eNode = prev;
    eOff = leafEndOffset(prev);
    const blank = isBlankInterBlockLeaf(prev);
    if (!blank && (!isTextNode(prev) || eOff > 0)) break;
    if (eNode === sNode) break;
    if (eOff > 0 && blank) eOff = 0;
  }
  return { node: eNode, offset: eOff };
}

function isExhaustedStartLeaf(node, offset) {
  return (isTextNode(node) && offset >= nodeLength(node)) || isBlankInterBlockLeaf(node);
}

function advanceExhaustedStart(article, startPoint, endPoint) {
  let { node: sNode, offset: sOff } = startPoint;
  const { node: eNode, offset: eOff } = endPoint;
  while (sNode && sNode !== eNode && isExhaustedStartLeaf(sNode, sOff)) {
    const next = adjacentLeaf(article, sNode, true);
    if (!next || !article.contains(next) || !isOrderPreserved(next, eNode)) break;
    if (next === eNode && eOff === 0) break;
    sNode = next;
    sOff = 0;
  }
  return { node: sNode, offset: sOff };
}

function applyRangeStart(candidate, node, offset) {
  if (isTextNode(node)) candidate.setStart(node, Math.min(offset, nodeLength(node)));
  else candidate.setStartBefore(node);
}

function applyRangeEnd(candidate, node, offset) {
  if (isTextNode(node)) candidate.setEnd(node, Math.min(offset, nodeLength(node)));
  else candidate.setEndAfter(node);
}

function cloneNormalizedRange(range, start, end, startPoint, endPoint) {
  if (typeof range.cloneRange !== 'function' || (startPoint.node === start && endPoint.node === end)) {
    return { range, start: range.startContainer, end: range.endContainer };
  }
  try {
    const candidate = range.cloneRange();
    applyRangeStart(candidate, startPoint.node, startPoint.offset);
    applyRangeEnd(candidate, endPoint.node, endPoint.offset);
    if (!candidate.collapsed) {
      return { range: candidate, start: candidate.startContainer, end: candidate.endContainer };
    }
  } catch { /* Fall back to original range. */ }
  return { range, start, end };
}

export function normalizeSelectionRange(article, range) {
  const start = range?.startContainer;
  const end = range?.endContainer;
  if (!canNormalizeRange(article, range, start)) return { range, start, end };
  const descendedStart = descendStartEndpoint(article, start, range.startOffset, end);
  const descendedEnd = descendEndEndpoint(end, range.endOffset);
  const retreatedEnd = retreatZeroWidthEnd(article, descendedStart.node, descendedEnd);
  const finalStart = advanceExhaustedStart(article, descendedStart, retreatedEnd);
  return cloneNormalizedRange(range, start, end, finalStart, retreatedEnd);
}

function sumChildTextLengths(children) {
  let total = 0;
  for (const child of children) total += child.textContent?.length ?? 0;
  return total;
}

function codeOffset(code, node, offset) {
  if (!Number.isInteger(offset) || offset < 0 || offset > nodeLength(node)) return undefined;
  let count = isTextNode(node) ? offset : sumChildTextLengths(Array.from(node.childNodes).slice(0, offset));
  for (let current = node; current !== code; current = current.parentNode) {
    if (!current?.parentNode) return undefined;
    for (let sibling = current.previousSibling; sibling; sibling = sibling.previousSibling) {
      count += sibling.textContent?.length ?? 0;
    }
  }
  return count;
}

export function annotationCodeRange(block, { startOffset, endOffset } = {}) {
  const code = block?.querySelector('pre code');
  const doc = code?.ownerDocument;
  if (!doc?.createRange || !validOffsets(startOffset, endOffset)
    || endOffset > code.textContent.replace(/\n$/, '').length) return undefined;
  let count = 0;
  const range = doc.createRange();
  let started = false;
  for (let node = deepestLeaf(code, true); node; node = adjacentLeaf(code, node, true)) {
    if (!isTextNode(node)) continue;
    const next = count + nodeLength(node);
    if (!started && startOffset < next) {
      range.setStart(node, startOffset - count);
      started = true;
    }
    if (started && endOffset <= next) {
      range.setEnd(node, endOffset - count);
      return range;
    }
    count = next;
  }
  return undefined;
}

function readArticleRawRange(article, selection) {
  if (!article || !selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  if (selection.rangeCount !== 1) return { clear: true };
  const rawRange = selection.getRangeAt(0);
  const insideStart = article.contains(rawRange.startContainer);
  const insideEnd = article.contains(rawRange.endContainer);
  if (!insideStart && !insideEnd) return { clear: true };
  return insideStart && insideEnd ? { rawRange } : { invalid: true };
}

function hasExcludedIntersection(block, range) {
  if (typeof range.intersectsNode !== 'function') return false;
  for (const other of block.querySelectorAll(`${BLOCK_MARKER},${EXCLUDED_SELECTION_SELECTOR}`)) {
    if (range.intersectsNode(other)) return true;
  }
  return false;
}

function findSingleSelectionBlock(article, range, start, end) {
  const a = elementOf(start);
  const b = elementOf(end);
  const block = a?.closest(BLOCK_MARKER);
  if (!block || b?.closest(BLOCK_MARKER) !== block || !article.contains(block)) return null;
  if (a.closest(EXCLUDED_SELECTION_SELECTOR) || b.closest(EXCLUDED_SELECTION_SELECTOR)) return null;
  return hasExcludedIntersection(block, range) ? null : block;
}

function extractCodeBlockQuote(block, target, range, start, end) {
  const code = block.querySelector('pre code');
  if (!target || !code || !code.contains(start) || !code.contains(end)) return null;
  const text = code.textContent.replace(/\n$/, '');
  const startOffset = codeOffset(code, start, range.startOffset);
  const endOffset = Math.min(codeOffset(code, end, range.endOffset), text.length);
  if (!validOffsets(startOffset, endOffset)) return null;
  target.codeRange = { startOffset, endOffset };
  return text.slice(startOffset, endOffset);
}

export function readDocumentSelection(article, selection, { maxQuote = 400, omitParagraphTarget = false } = {}) {
  const state = readArticleRawRange(article, selection);
  if (!state) return undefined;
  if (state.clear) return { clear: true };
  const invalid = { error: 'annotationSelectionInvalid' };
  if (state.invalid) return invalid;
  const { range, start, end } = normalizeSelectionRange(article, state.rawRange);
  const block = findSingleSelectionBlock(article, range, start, end);
  const lines = block ? readAnnotationLines(block) : undefined;
  const kind = block?.dataset?.dbpAnnotationKind;
  if (!lines || NON_SELECTABLE_KINDS.has(kind)) return invalid;
  const target = readAnnotationTarget(block, 'excerpt');
  const quote = kind === 'code'
    ? extractCodeBlockQuote(block, target, range, start, end)
    : range.toString().trim();
  if (!quote) return invalid;
  if (isOverLimit(quote, maxQuote)) return { error: 'annotationQuoteLimit' };
  const includeTarget = target && (!omitParagraphTarget || (kind !== 'paragraph' && kind !== 'list-item'));
  return { anchor: { ...lines, quote, ...(includeTarget ? { target } : {}) } };
}
