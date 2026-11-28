import { fileSession } from './plan-data.js';

export const annotationLimits = { count: 10, quote: 400, comment: 800 };

function hasPendingMethods(pending) {
  return typeof pending?.snapshot === 'function'
    && typeof pending.subscribe === 'function'
    && typeof pending.answer === 'function';
}

function isValidPendingCarrier(pending, sessionId) {
  return Boolean(
    sessionId
    && pending?.sessionId === sessionId
    && pending.kind === 'plan-review'
    && typeof pending.key === 'string' && pending.key
    && hasPendingMethods(pending)
    && Array.isArray(pending.questions) && pending.questions.length === 1,
  );
}

function isMatchingPlanQuestion(question, callId, markdown) {
  if (typeof callId !== 'string' || !callId || typeof markdown !== 'string' || !markdown.trim()) return false;
  const intent = question?.intent;
  return intent?.kind === 'plan-review'
    && intent.callId === callId
    && question.detail === markdown
    && typeof question.id === 'string' && Boolean(question.id)
    && question.multiSelect !== true;
}

function extractUniqueOptionLabels(options) {
  if (!Array.isArray(options) || options.length < 2) return;
  const labels = options.map(option => option?.label);
  if (labels.some(label => typeof label !== 'string' || !label)) return;
  return new Set(labels).size === labels.length ? labels : undefined;
}

function resolveReviseLabel(question) {
  const approve = question.intent.approve;
  if (typeof approve !== 'string' || !approve) return;
  const labels = extractUniqueOptionLabels(question.options);
  if (!labels || !labels.includes(approve)) return;
  const nonApprove = labels.filter(label => label !== approve);
  if (nonApprove.length === 1) return nonApprove[0];
  const explicitRevise = question.intent.revise ?? question.intent.reject;
  return typeof explicitRevise === 'string' && nonApprove.includes(explicitRevise) ? explicitRevise : undefined;
}

// The UI and the submit handler use the same match. The foreground question's
// carrier has no wait.callId; the plan invocation is named by its intent.
export function matchPlanReview(pending, target, seatSessionId, markdown) {
  const sessionId = fileSession(target, seatSessionId);
  if (!isValidPendingCarrier(pending, sessionId)) return;
  const question = pending.questions[0];
  if (!isMatchingPlanQuestion(question, target.callId, markdown)) return;
  const label = resolveReviseLabel(question);
  return label ? { pending, key: pending.key, id: question.id, label } : undefined;
}

export function canAnswerPlanReview(snapshot) {
  return snapshot?.closed === false && snapshot.channel === 'waterfall';
}

const blockMarker = '[data-dbp-plan-lines]';
export const annotationTargetSelector = '[data-dbp-annotation-kind]';
const excluded = 'iframe,svg,.katex,.katex-display,.katex-error,.math-inline,.math-display,.language-math,.dbp-code-header,.dbp-callout-label,.dbp-visually-hidden,.dbp-file-error:not(:empty)';
const kinds = new Set(['paragraph', 'list-item', 'heading', 'mermaid', 'code', 'table', 'cell', 'math']);
const nonSelectableKinds = new Set(['mermaid', 'math', 'table']);
const elementOf = node => node?.nodeType === 1 ? node : node?.parentElement;
const validLines = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start;
const overLimit = (text, max) => text.length > max && (text.length > max * 2 || [...text].length > max);
const validOffsets = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;

export function annotationBlockProps(node, kind) {
  const { start, end } = node?.position ?? {};
  if (!validLines(start?.line, end?.line)) return;
  const lines = { 'data-dbp-plan-lines': `${start.line}:${end.line}` };
  if (!kinds.has(kind) || !validOffsets(start.offset, end.offset)) return lines;
  return {
    ...lines,
    'data-dbp-annotation-kind': kind,
    'data-dbp-annotation-offsets': `${start.offset}:${end.offset}`,
  };
}

function readLines(block) {
  const [lineStart, lineEnd] = (block?.dataset?.dbpPlanLines ?? '').split(':').map(Number);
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

function readTarget(block, scope) {
  const kind = block?.dataset?.dbpAnnotationKind;
  const [startOffset, endOffset] = (block?.dataset?.dbpAnnotationOffsets ?? '').split(':').map(Number);
  if (!kinds.has(kind) || !validOffsets(startOffset, endOffset)) return;
  const target = { kind, scope, source: { startOffset, endOffset } };
  if (kind === 'cell') {
    const coords = readCellCoordinates(block);
    if (!coords) return;
    target.row = coords.row;
    target.column = coords.column;
  }
  return target;
}

export function wholeAnnotationAnchor(block, markdown) {
  const lines = readLines(block);
  const target = readTarget(block, 'whole');
  if (!lines || !target || target.source.endOffset > markdown.length) return;
  const { startOffset, endOffset } = target.source;
  const excerpt = markdown.slice(startOffset, endOffset).trim();
  // One lookahead and at most two UTF-16 code units per displayed character.
  const chars = [...excerpt.slice(0, annotationLimits.quote * 2 + 2)];
  const quote = chars.length > annotationLimits.quote
    ? chars.slice(0, annotationLimits.quote - 1).join('') + '…' : excerpt;
  return { ...lines, quote, target };
}

function isLegacyParagraphOrListBlock(block) {
  const kind = block.dataset?.dbpAnnotationKind;
  return !kind || kind === 'paragraph' || kind === 'list-item';
}

export function findAnnotationBlock(article, { lineStart, lineEnd, target }) {
  if (!article || !validLines(lineStart, lineEnd)) return;
  if (target) {
    const { kind, source } = target;
    if (!kinds.has(kind) || !validOffsets(source?.startOffset, source?.endOffset)) return;
    return article.querySelector(`[data-dbp-annotation-kind="${kind}"][data-dbp-annotation-offsets="${source.startOffset}:${source.endOffset}"]`);
  }
  const matches = article.querySelectorAll(`[data-dbp-plan-lines="${lineStart}:${lineEnd}"]`);
  // Legacy anchors were only attached to paragraphs and list items.
  return Array.from(matches).reverse().find(isLegacyParagraphOrListBlock);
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
  if (!isSelectionFullyInView(selection, view) || button.width + 2 * gap > right - left) return;
  const below = selection.bottom + gap;
  const above = selection.top - button.height - gap;
  const y = below + button.height <= bottom ? below : above >= top ? above : undefined;
  if (y === undefined) return;
  return { left: Math.max(left + gap, Math.min(selection.right - button.width, right - button.width - gap)), top: y };
}

function clipRect(rect, view) {
  if (!rect) return;
  const rLeft = rect.left;
  const rRight = rect.right ?? (rect.left + rect.width);
  const rTop = rect.top;
  const rBottom = rect.bottom ?? (rect.top + rect.height);
  if (!(rRight > rLeft && rBottom > rTop)) return;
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

/**
 * Compute popup coordinates near a selection clipped to the visible scrollport.
 * Prefers below/above the visible selection bounds and clamps tall selections inside view.
 */
export function selectionPopupPosition(rects, view, button) {
  const gap = 6;
  if (!canPopupFitInView(view, button, gap)) return;
  const visible = (rects ?? []).map(rect => clipRect(rect, view)).filter(Boolean);
  if (visible.length === 0) return;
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
const nodeLength = node => isTextNode(node) ? (node.length ?? node.nodeValue?.length ?? 0) : (node?.childNodes?.length ?? 0);
const leafEndOffset = node => isTextNode(node) ? nodeLength(node) : 1;
const isBlankInterBlockLeaf = node => !elementOf(node)?.closest(`${excluded},pre`)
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

/**
 * Resolve zero-width browser range endpoints (such as Chromium triple-click ending
 * at offset 0 of the following block) back onto the actual selected content inside article.
 */
export function normalizePlanRange(article, range) {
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
  if (!Number.isInteger(offset) || offset < 0 || offset > nodeLength(node)) return;
  let count = isTextNode(node) ? offset : sumChildTextLengths(Array.from(node.childNodes).slice(0, offset));
  for (let current = node; current !== code; current = current.parentNode) {
    if (!current?.parentNode) return;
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
    || endOffset > code.textContent.replace(/\n$/, '').length) return;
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
}

function readArticleRawRange(article, selection) {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  if (selection.rangeCount !== 1) return { clear: true };
  const rawRange = selection.getRangeAt(0);
  const insideStart = article.contains(rawRange.startContainer);
  const insideEnd = article.contains(rawRange.endContainer);
  if (!insideStart && !insideEnd) return { clear: true };
  return insideStart && insideEnd ? { rawRange } : { invalid: true };
}

function hasExcludedIntersection(block, range) {
  for (const other of block.querySelectorAll(`${blockMarker},${excluded}`)) {
    if (range.intersectsNode(other)) return true;
  }
  return false;
}

function findSingleSelectionBlock(article, range, start, end) {
  const a = elementOf(start);
  const b = elementOf(end);
  const block = a?.closest(blockMarker);
  if (!block || b?.closest(blockMarker) !== block || !article.contains(block)) return null;
  if (a.closest(excluded) || b.closest(excluded)) return null;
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

function buildSelectionAnchor(lines, kind, target, quote) {
  if (!quote) return { error: 'annotationSelectionInvalid' };
  if (overLimit(quote, annotationLimits.quote)) return { error: 'annotationQuoteLimit' };
  const includeTarget = target && kind !== 'paragraph' && kind !== 'list-item';
  return { anchor: { ...lines, quote, ...(includeTarget ? { target } : {}) } };
}

// undefined keeps the captured excerpt when focus collapses the DOM selection.
// An empty object clears it if the user makes a different selection elsewhere.
export function readPlanSelection(article, selection) {
  const state = readArticleRawRange(article, selection);
  if (!state) return;
  if (state.clear) return {};
  const invalid = { error: 'annotationSelectionInvalid' };
  if (state.invalid) return invalid;
  const { range, start, end } = normalizePlanRange(article, state.rawRange);
  const block = findSingleSelectionBlock(article, range, start, end);
  const lines = block ? readLines(block) : undefined;
  const kind = block?.dataset?.dbpAnnotationKind;
  if (!lines || nonSelectableKinds.has(kind)) return invalid;
  const target = readTarget(block, 'excerpt');
  const quote = kind === 'code'
    ? extractCodeBlockQuote(block, target, range, start, end)
    : range.toString().trim();
  return buildSelectionAnchor(lines, kind, target, quote);
}

function isMatchingCurrentReview(current, expected, owner) {
  return Boolean(
    current
    && current.pending === owner && expected.pending === owner
    && current.key === expected.key && current.id === expected.id
    && current.label === expected.label
    && canAnswerPlanReview(owner.snapshot()),
  );
}

function formatAnnotationSubmission(entries) {
  const comments = entries.map(({ lineStart, lineEnd, quote, comment, target }) => ({ lineStart, lineEnd, quote, comment, target }));
  return 'Please revise the plan using the comments below. Line numbers refer to the submitted plan Markdown. Each quote is only a location reference; the comment field is the user feedback. When present, target identifies the element by type and zero-based UTF-16 source offsets (exclusive end); codeRange is relative to the code content, and table row and column are one-based.\n\n'
    + JSON.stringify(comments, null, 2);
}

function createDraft(owner) {
  let snapshot = { entries: [], phase: 'idle' };
  let nextId = 0;
  const listeners = new Set();
  const update = (phase, entries = snapshot.entries) => {
    snapshot = { phase, entries };
    for (const listener of listeners) listener();
  };
  const editable = () => snapshot.phase !== 'sending' && snapshot.phase !== 'sent';

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    save(anchor, text, previous) {
      if (!editable()) return 'annotationReviewUnavailable';
      const comment = text.trim();
      if (!comment) return 'annotationCommentEmpty';
      if (overLimit(comment, annotationLimits.comment)) return 'annotationCommentLimit';
      const index = previous === undefined ? -1 : snapshot.entries.indexOf(previous);
      if (previous !== undefined && index < 0) return 'annotationEditChanged';
      if (index < 0 && snapshot.entries.length >= annotationLimits.count) return 'annotationCountLimit';
      const entries = snapshot.entries.slice();
      const entry = { ...anchor, comment, id: previous?.id ?? ++nextId };
      if (index < 0) entries.push(entry);
      else entries[index] = entry;
      update('idle', entries);
    },
    remove(entry) {
      if (editable() && snapshot.entries.includes(entry)) update('idle', snapshot.entries.filter(item => item !== entry));
    },
    async submit(expected, readCurrent) {
      if (!editable() || snapshot.entries.length === 0) return 'ignored';
      const current = readCurrent();
      if (!isMatchingCurrentReview(current, expected, owner)) return 'unavailable';
      const custom = formatAnnotationSubmission(snapshot.entries);
      update('sending');
      try {
        await owner.answer({ answers: [{ id: current.id, selected: [current.label], custom }] });
      } catch {
        update('failed');
        return 'failed';
      }
      update('sent');
      return 'sent';
    },
  };
}

// Scoped to one activation; saved entries survive a tab remount, not a new review or reload.
export function createAnnotationDrafts() {
  const drafts = new WeakMap();
  return (pending) => {
    let draft = drafts.get(pending);
    if (!draft) {
      draft = createDraft(pending);
      drafts.set(pending, draft);
    }
    return draft;
  };
}
