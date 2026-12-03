import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRafCoalescer } from '@local/dsh-better-shared/client';
import {
  computeWholeBlockHoverPosition,
  resolveHoverAnnotationBlock,
} from '@local/dsh-better-shared/annotations-core';
import {
  annotationCodeRange,
  annotationLimits,
  annotationTargetSelector,
  canAnswerPlanReview,
  findAnnotationBlock,
  matchPlanReview,
  normalizePlanRange,
  readPlanSelection,
  selectionPopupPosition,
  wholeAnnotationAnchor,
} from './plan-annotations.js';

const noSubscription = () => () => {};
const annotationLines = ({ lineStart, lineEnd }) => lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}–L${lineEnd}`;
const isNonEmptyRect = rect => Boolean(rect && rect.width > 0 && rect.height > 0);
const isSamePoint = (a, b) => a?.left === b?.left && a?.top === b?.top;
const isSameHover = (a, b) => a?.block === b.block && a.x === b.x && a.y === b.y && a.tone === b.tone;

const annotationKindLabel = {
  paragraph: 'annotationParagraph', 'list-item': 'annotationListItem', heading: 'annotationHeading',
  mermaid: 'annotationDiagram', 'flow-diagram': 'annotationFlowDiagram', code: 'codeBlock', table: 'table', cell: 'annotationCell', math: 'annotationMath',
};
const phaseStatusKey = { failed: 'annotationSendFailed', sending: 'annotationSending', sent: 'annotationSent' };

function annotationTargetName(anchor, t) {
  const target = anchor.target;
  if (!target) return '';
  const label = t(annotationKindLabel[target.kind]);
  return target.kind === 'cell' ? label + ' ' + target.row + ':' + target.column : label;
}

function hasUncollapsedSelection(doc) {
  const selected = doc.getSelection();
  return Boolean(selected && !selected.isCollapsed && selected.rangeCount > 0);
}

function resolveSelectionDomRange(article, rawRange) {
  if (!article.contains(rawRange.startContainer) && !article.contains(rawRange.endContainer)) return null;
  if (article.contains(rawRange.startContainer) && article.contains(rawRange.endContainer)) {
    return normalizePlanRange(article, rawRange).range;
  }
  return rawRange;
}

function selectionRectsOf(article, selection) {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return [];
  const range = resolveSelectionDomRange(article, selection.getRangeAt(0));
  if (!range) return [];
  const rects = typeof range.getClientRects === 'function' ? [...range.getClientRects()] : [];
  if (rects.some(isNonEmptyRect)) return rects;
  const box = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
  return isNonEmptyRect(box) ? [box] : [];
}

function buildVisiblePaneBounds(preview, header, view) {
  const pane = preview.getBoundingClientRect();
  const left = pane.left + (preview.clientLeft || 0);
  const top = pane.top + (preview.clientTop || 0);
  const width = preview.clientWidth || pane.width;
  const height = preview.clientHeight || pane.height;
  const winRight = view?.innerWidth || (left + width);
  const winBottom = view?.innerHeight || (top + height);
  return {
    left: Math.max(0, left),
    right: Math.min(winRight, left + width),
    top: Math.max(0, top, header.bottom),
    bottom: Math.min(winBottom, top + height),
  };
}

function computeSelectionPromptOffset(article, preview, panel, popup, doc, view) {
  const rects = selectionRectsOf(article, doc.getSelection());
  if (rects.length === 0) return undefined;
  const header = panel.getBoundingClientRect();
  const bounds = buildVisiblePaneBounds(preview, header, view);
  const point = selectionPopupPosition(rects, bounds, popup.getBoundingClientRect());
  if (!point) return undefined;
  return {
    left: point.left - header.left - (panel.clientLeft || 0),
    top: point.top - header.top - (panel.clientTop || 0),
  };
}

function observeSelectionLayoutTargets(view, targets, callback) {
  if (typeof view?.ResizeObserver !== 'function') return undefined;
  const observer = new view.ResizeObserver(callback);
  for (const element of targets) observer.observe(element);
  return observer;
}

function useSelectionPromptPosition({ articleRef, previewRef, panelRef, kind, label, popupRef }) {
  const [position, setPosition] = useState();
  // This overlay is mounted only after an actual selection, never during server rendering.
  useLayoutEffect(() => {
    const popup = popupRef.current;
    const preview = previewRef.current;
    const panel = panelRef.current;
    const article = articleRef.current;
    if (!popup || !preview || !panel || !article) return;
    const doc = popup.ownerDocument;
    const view = doc.defaultView;
    const place = () => {
      const next = computeSelectionPromptOffset(article, preview, panel, popup, doc, view);
      setPosition(previous => isSamePoint(previous, next) ? previous : next);
    };
    place();
    doc.addEventListener('selectionchange', place);
    preview.addEventListener('scroll', place, { passive: true });
    view?.addEventListener('resize', place);
    const observer = observeSelectionLayoutTargets(view, [preview, panel, article, popup], place);
    return () => {
      observer?.disconnect();
      doc.removeEventListener('selectionchange', place);
      preview.removeEventListener('scroll', place);
      view?.removeEventListener('resize', place);
    };
  }, [articleRef, previewRef, panelRef, kind, label, popupRef]);
  return position;
}

function SelectionPrompt({ articleRef, previewRef, panelRef, kind, label, onAdd }) {
  const popupRef = useRef(null);
  const position = useSelectionPromptPosition({ articleRef, previewRef, panelRef, kind, label, popupRef });
  const keepSelectionOnDown = event => {
    if (event.button === 0) event.preventDefault(); // Keep the text selection until click opens the editor.
  };

  if (kind === 'hint') {
    return <div role="status" className="dbp-annotation-at-selection dbp-annotation-at-selection-hint"
      ref={popupRef} style={position ?? { visibility: 'hidden' }}>{label}</div>;
  }
  return <button type="button" className="dbp-annotation-at-selection" ref={popupRef} tabIndex={-1}
    style={position ?? { visibility: 'hidden' }} onPointerDown={keepSelectionOnDown} onClick={onAdd}>{label}</button>;
}

function AnnotationQuote({ anchor, label, locateLabel, onLocate, t }) {
  const lines = annotationLines(anchor);
  const target = annotationTargetName(anchor, t);
  const targetSuffix = target ? ` · ${target}` : '';
  return <div className="dbp-annotation-quote">
    <small>{label}{targetSuffix} {onLocate ? <button type="button" className="dbp-annotation-location"
      aria-label={`${locateLabel} ${lines}${targetSuffix}`} onClick={onLocate}>{lines}</button> : lines}</small>
    <blockquote>{anchor.quote}</blockquote>
  </div>;
}

function attachWholeShortcutListeners(preview, article, view, move, clear, cancel) {
  preview.addEventListener('pointermove', move);
  preview.addEventListener('pointerleave', clear);
  article.addEventListener('pointerdown', clear);
  preview.addEventListener('scroll', clear, true);
  view?.addEventListener('blur', clear);
  view?.addEventListener('resize', clear);
  return () => {
    cancel();
    preview.removeEventListener('pointermove', move);
    preview.removeEventListener('pointerleave', clear);
    article.removeEventListener('pointerdown', clear);
    preview.removeEventListener('scroll', clear, true);
    view?.removeEventListener('blur', clear);
    view?.removeEventListener('resize', clear);
  };
}

function createWholeBlockMoveProcessor({ article, preview, panel, doc, view, buttonRef, lastBlockRef, clear, cancel, leave, setHover }) {
  return (target, pointerType, buttons) => {
    if (pointerType === 'touch' || buttons) return clear();
    if (buttonRef.current?.contains(target)) return cancel();
    if (panel.contains?.(target)) return clear();
    const block = resolveHoverAnnotationBlock(target, article);
    if (!block) return leave();
    if (hasUncollapsedSelection(doc)) return clear();
    cancel();
    if (block === lastBlockRef.current) return undefined;
    const next = computeWholeBlockHoverPosition(block, article, preview, panel, view);
    if (!next) return clear();
    lastBlockRef.current = block;
    setHover(previous => isSameHover(previous, next) ? previous : next);
    return undefined;
  };
}

function useWholeBlockShortcut({ enabled, previewRef, panelRef, articleRef, buttonRef }) {
  const [hover, setHover] = useState(null);
  const lastBlockRef = useRef(null);
  useEffect(() => {
    const preview = previewRef.current;
    const article = articleRef.current;
    const panel = panelRef.current;
    if (!enabled || !preview || !article || !panel) {
      lastBlockRef.current = null;
      setHover(null);
      return;
    }
    const doc = article.ownerDocument;
    const view = doc.defaultView;
    let timer;
    const cancel = () => { clearTimeout(timer); timer = undefined; };
    const clear = () => {
      moveCoalescer.cancel();
      cancel();
      lastBlockRef.current = null;
      setHover(null);
    };
    const leave = () => { if (timer === undefined) timer = setTimeout(clear, 180); };
    const processMove = createWholeBlockMoveProcessor({
      article, preview, panel, doc, view, buttonRef, lastBlockRef, clear, cancel, leave, setHover,
    });
    const moveCoalescer = createRafCoalescer(processMove);
    const move = event => {
      moveCoalescer.schedule(event.target, event.pointerType, event.buttons);
      if (typeof requestAnimationFrame !== 'function') moveCoalescer.flush();
    };
    const cleanup = () => {
      moveCoalescer.cancel();
      cancel();
      lastBlockRef.current = null;
    };
    return attachWholeShortcutListeners(preview, article, view, move, clear, cleanup);
  }, [enabled, previewRef, panelRef, articleRef, buttonRef]);
  return enabled ? hover : null;
}

function listAnnotationTargets(root, markdown, cells = false) {
  const blocks = Array.from(root?.querySelectorAll(annotationTargetSelector) ?? []);
  const targets = [];
  for (const block of blocks) {
    if ((block.dataset.dbpAnnotationKind === 'cell') !== cells) continue;
    const anchor = wholeAnnotationAnchor(block, markdown);
    if (anchor) targets.push(anchor);
  }
  return targets;
}

function revealAnnotationInScroller(scroller, rect) {
  if (!scroller || !rect) return;
  const view = scroller.getBoundingClientRect();
  const left = view.left + (scroller.clientLeft || 0);
  const right = left + (scroller.clientWidth || view.width);
  if (rect.left < left || rect.right > right) scroller.scrollLeft += rect.left - left;
  const top = view.top + (scroller.clientTop || 0);
  const bottom = top + (scroller.clientHeight || view.height);
  if (rect.top < top || rect.bottom > bottom) scroller.scrollTop += rect.top - top;
}

function isEmptySelectionState(state) {
  return !state.anchor && !state.error && !state.hasRange;
}

function reduceCollapsedSelection(previous, clearCollapsed) {
  if (clearCollapsed) return isEmptySelectionState(previous) ? previous : {};
  if (!previous.hasRange) return previous;
  return previous.anchor ? { anchor: previous.anchor } : {};
}

function applyCapturedSelection(previous, next) {
  const hasRange = Boolean(next.anchor || next.error);
  if (!hasRange) return isEmptySelectionState(previous) ? previous : {};
  return { ...next, hasRange: true };
}

function stripFloatingRangeFlag(previous) {
  if (!previous.hasRange) return previous;
  const next = {};
  if (previous.anchor) next.anchor = previous.anchor;
  if (previous.error) next.error = previous.error;
  return next;
}

function attachArticleSelectionListeners(doc, article, view, handlers) {
  const { onDocPointerDown, onDocKeyDown, handleSelectionChange, startSelection, finishSelection } = handlers;
  doc.addEventListener('pointerdown', onDocPointerDown, true);
  doc.addEventListener('keydown', onDocKeyDown, true);
  doc.addEventListener('selectionchange', handleSelectionChange);
  article.addEventListener('pointerdown', startSelection);
  doc.addEventListener('pointerup', finishSelection);
  doc.addEventListener('pointercancel', finishSelection);
  view?.addEventListener('blur', finishSelection);
  return () => {
    doc.removeEventListener('pointerdown', onDocPointerDown, true);
    doc.removeEventListener('keydown', onDocKeyDown, true);
    doc.removeEventListener('selectionchange', handleSelectionChange);
    article.removeEventListener('pointerdown', startSelection);
    doc.removeEventListener('pointerup', finishSelection);
    doc.removeEventListener('pointercancel', finishSelection);
    view?.removeEventListener('blur', finishSelection);
  };
}

function useArticleSelection(articleRef) {
  const [selection, setSelection] = useState({});
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const doc = article.ownerDocument;
    const view = doc.defaultView;
    let dragging = false;
    let pointerInArticle = false;
    let clearNextCollapse = false;
    const capture = (clearCollapsed = false) => {
      const next = readPlanSelection(article, doc.getSelection());
      if (!next) {
        // Toolbar focus can collapse the range without discarding the captured quote.
        setSelection(previous => reduceCollapsedSelection(previous, clearCollapsed));
        return;
      }
      setSelection(previous => applyCapturedSelection(previous, next));
    };
    const onDocPointerDown = event => { if (!article.contains(event.target)) clearNextCollapse = false; };
    const onDocKeyDown = event => { if (event.key === 'Tab') clearNextCollapse = false; };
    const startSelection = event => {
      if (event.button !== 0) return;
      dragging = true;
      pointerInArticle = true;
      clearNextCollapse = false;
      // Hide only the floating range overlay during drag so header height does not jump mid-drag.
      setSelection(stripFloatingRangeFlag);
    };
    const finishSelection = () => {
      if (!dragging) return;
      dragging = false;
      const fromArticle = pointerInArticle;
      pointerInArticle = false;
      // Clicking inside an existing selection collapses it on mouseup right after pointerup.
      clearNextCollapse = fromArticle && hasUncollapsedSelection(doc);
      capture(fromArticle);
    };
    const handleSelectionChange = () => {
      if (dragging) return;
      const shouldClear = clearNextCollapse && !hasUncollapsedSelection(doc);
      clearNextCollapse = false;
      capture(shouldClear);
    };
    capture(false);
    return attachArticleSelectionListeners(doc, article, view, {
      onDocPointerDown, onDocKeyDown, handleSelectionChange, startSelection, finishSelection,
    });
  }, [articleRef]);
  return [selection, setSelection];
}

function firstPositiveClientRect(codeRange) {
  return [...(codeRange?.getClientRects() ?? [])].find(isNonEmptyRect);
}

function focusJumpBlockTemporarily(block) {
  const hadTabIndex = block.hasAttribute('tabindex');
  const clearFocus = () => { if (!hadTabIndex) block.removeAttribute('tabindex'); };
  if (!hadTabIndex) {
    block.tabIndex = -1;
    block.addEventListener('blur', clearFocus, { once: true });
  }
  block.focus({ preventScroll: true });
  return () => {
    block.removeEventListener('blur', clearFocus);
    clearFocus();
  };
}

function scrollAnnotationJumpIntoView(preview, panel, jump) {
  const { block, codeRange, cell } = jump;
  const rect = firstPositiveClientRect(codeRange);
  if (cell) revealAnnotationInScroller(block.closest('.dbp-table'), block.getBoundingClientRect());
  if (codeRange) revealAnnotationInScroller(block.querySelector('pre'), rect);
  const visibleTop = Math.max(preview.getBoundingClientRect().top, panel.getBoundingClientRect().bottom);
  preview.scrollTop += (rect ?? block.getBoundingClientRect()).top - visibleTop - 8;
}

function useAnnotationJump(articleRef, previewRef, panelRef) {
  const [jump, setJump] = useState(null);
  useEffect(() => {
    const preview = previewRef.current;
    const panel = panelRef.current;
    if (!jump || !preview || !panel || !articleRef.current?.contains(jump.block)) return;
    const { block } = jump;
    const releaseFocus = focusJumpBlockTemporarily(block);
    scrollAnnotationJumpIntoView(preview, panel, jump);
    const clearMark = () => block.removeAttribute('data-dbp-annotation-located');
    block.setAttribute('data-dbp-annotation-located', '');
    const finishJump = () => {
      clearMark();
      setJump(current => (current === jump ? null : current));
    };
    const timer = setTimeout(finishJump, 1200);
    return () => {
      clearTimeout(timer);
      clearMark();
      releaseFocus();
    };
  }, [jump, articleRef, previewRef, panelRef]);
  return [jump, setJump];
}

function resolveLocateJump(article, anchor) {
  const block = findAnnotationBlock(article, anchor);
  const offsets = anchor.target?.codeRange;
  const codeRange = offsets && annotationCodeRange(block, offsets);
  if (!block || (offsets && !codeRange)) return null;
  return { block, codeRange, cell: anchor.target?.kind === 'cell', lines: annotationLines(anchor) };
}

function resolveChosenTarget(article, markdown, chooser) {
  if (!chooser) return { cells: [], chosenTarget: undefined };
  const chosen = chooser.targets[chooser.index];
  const cells = chosen?.target.kind === 'table'
    ? listAnnotationTargets(findAnnotationBlock(article, chosen), markdown, true)
    : [];
  const chosenTarget = chooser.cellIndex >= 0 ? cells[chooser.cellIndex] : chosen;
  return { cells, chosenTarget };
}

function describeAnnotationTarget(anchor, t) {
  const excerpt = [...anchor.quote.replace(/\s+/g, ' ')];
  const snippet = excerpt.length ? ' · ' + excerpt.slice(0, 50).join('') + (excerpt.length > 50 ? '…' : '') : '';
  return annotationTargetName(anchor, t) + ' · ' + annotationLines(anchor) + snippet;
}

function resolveFloatingPromptState({ locked, editor, choosing, canAdd, selection, t }) {
  const hasContent = Boolean(selection.anchor || selection.error);
  if (locked || editor || choosing || !selection.hasRange || !hasContent) return null;
  if (canAdd && selection.anchor) {
    return { kind: 'add', label: t('annotationAdd') };
  }
  const reasonKey = selection.anchor ? 'annotationCountLimit' : selection.error;
  return { kind: 'hint', label: t(reasonKey) };
}

function deriveAnnotationPanelState({ phase, editor, chooser, entriesCount, error, selection, t }) {
  const locked = phase === 'sending' || phase === 'sent';
  const choosing = Boolean(chooser);
  const idle = !locked && !editor && !chooser;
  const canAdd = !locked && !editor && entriesCount < annotationLimits.count;
  const submitDisabled = !idle || entriesCount === 0;
  const showWarning = entriesCount > 0 && !locked;
  const statusKey = error || phaseStatusKey[phase] || '';
  const statusTone = error || phase === 'failed' ? 'error' : undefined;
  const prompt = resolveFloatingPromptState({ locked, editor, choosing, canAdd, selection, t });
  return { locked, choosing, idle, canAdd, submitDisabled, showWarning, statusKey, statusTone, prompt };
}

function AnnotationToolbar({ toolbarRef, addButtonRef, hintId, idle, choosing, canAdd, submitDisabled, count, onAdd, onSend, t }) {
  return <div className="dbp-annotation-toolbar" ref={toolbarRef} tabIndex={-1}>
    <strong>{t('annotations')}</strong>
    <div className="dbp-annotation-actions">
      <button type="button" ref={addButtonRef} aria-describedby={idle ? hintId : undefined}
        aria-expanded={choosing} disabled={!canAdd} onClick={onAdd}>{t('annotationAdd')}</button>
      <button type="button" className="dbp-annotation-submit" disabled={submitDisabled}
        onClick={onSend}>{t('annotationSubmit')} ({count})</button>
    </div>
  </div>;
}

function AnnotationHintBox({ hintId, selection, entryCount, t }) {
  if (selection.anchor && entryCount < annotationLimits.count) {
    return <div id={hintId} className="dbp-annotation-hint">
      <AnnotationQuote t={t} anchor={selection.anchor} label={t('annotationSelected')} />
    </div>;
  }
  const hintKey = entryCount >= annotationLimits.count && !selection.error
    ? 'annotationCountLimit'
    : (selection.error ?? 'annotationHint');
  return <div id={hintId} className="dbp-annotation-hint">{t(hintKey)}</div>;
}

function AnnotationTargetOptionList({ anchors, t }) {
  return anchors.map((anchor, index) => (
    <option key={index} value={index}>{describeAnnotationTarget(anchor, t)}</option>
  ));
}

function AnnotationChooser({ chooser, cells, chosenTarget, canAdd, setChooser, onBeginWhole, onClose, t }) {
  const firstTarget = useRef(null);
  useEffect(() => { firstTarget.current?.focus(); }, []);

  const handleKeyDown = event => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
  };
  const handleBlockChange = event => setChooser({ ...chooser, index: Number(event.target.value), cellIndex: -1 });
  const handleCellChange = event => setChooser({ ...chooser, cellIndex: Number(event.target.value) });
  const hasTargets = chooser.targets.length > 0;

  return <div className="dbp-annotation-chooser" onKeyDown={handleKeyDown}>
    {hasTargets ? <>
      <label>{t('annotationTarget')}
        <select ref={firstTarget} value={chooser.index} onChange={handleBlockChange}>
          <AnnotationTargetOptionList anchors={chooser.targets} t={t} />
        </select>
      </label>
      {cells.length > 0 && <label>{t('annotationTableTarget')}
        <select value={chooser.cellIndex} onChange={handleCellChange}>
          <option value={-1}>{t('annotationWholeTable')}</option>
          <AnnotationTargetOptionList anchors={cells} t={t} />
        </select>
      </label>}
    </> : <div role="status">{t('annotationNoTargets')}</div>}
    <div className="dbp-annotation-actions">
      <button type="button" disabled={!canAdd || !chosenTarget} onClick={() => onBeginWhole(chosenTarget)}>
        {t('annotationNext')}
      </button>
      <button type="button" ref={hasTargets ? undefined : firstTarget} onClick={onClose}>{t('annotationCancel')}</button>
    </div>
  </div>;
}

function AnnotationEditor({ editor, locked, onChangeText, onSave, onClose, t }) {
  const input = useRef(null);
  const editorAnchor = editor.anchor;
  useEffect(() => { input.current?.focus(); }, [editorAnchor]);
  const handleChange = event => onChangeText(event.target.value);

  return <div className="dbp-annotation-editor">
    <AnnotationQuote t={t} anchor={editor.anchor} label={t('annotationPlanLines')} />
    <label>{t('annotationComment')}
      <textarea ref={input} rows={3} value={editor.text} disabled={locked} onChange={handleChange} />
    </label>
    <div className="dbp-annotation-actions">
      <button type="button" disabled={locked || !editor.text.trim()} onClick={onSave}>{t('annotationSave')}</button>
      <button type="button" onClick={onClose}>{t('annotationCancel')}</button>
    </div>
  </div>;
}

function AnnotationEntryItem({ entry, index, disabled, onLocate, onEdit, onRemove, t }) {
  return <li>
    <AnnotationQuote t={t} anchor={entry} label={t('annotationPlanLines')} locateLabel={t('annotationLocate')}
      onLocate={() => onLocate(entry)} />
    <div className="dbp-annotation-memo">{entry.comment}</div>
    <div className="dbp-annotation-actions">
      <button type="button" aria-label={`${t('annotationEdit')} ${index + 1}`} disabled={disabled}
        onClick={() => onEdit(entry)}>{t('annotationEdit')}</button>
      <button type="button" aria-label={`${t('annotationRemove')} ${index + 1}`} disabled={disabled}
        onClick={() => onRemove(entry)}>{t('annotationRemove')}</button>
    </div>
  </li>;
}

function AnnotationEntryList({ entries, disabled, onLocate, onEdit, onRemove, t }) {
  return <ol className="dbp-annotation-list">
    {entries.map((entry, index) => (
      <AnnotationEntryItem key={entry.id} entry={entry} index={index} disabled={disabled}
        onLocate={onLocate} onEdit={onEdit} onRemove={onRemove} t={t} />
    ))}
  </ol>;
}

function WholeBlockHoverButton({ hover, wholeButtonRef, canAdd, articleRef, markdown, onBeginWhole, t }) {
  const handleClick = () => {
    if (!canAdd || !articleRef.current?.contains(hover.block)) return;
    onBeginWhole(wholeAnnotationAnchor(hover.block, markdown));
  };
  return <button type="button" ref={wholeButtonRef} className="dbp-annotation-whole"
    data-tone={hover.tone} aria-label={t('annotationWholeBlock')} title={t('annotationWholeBlock')} tabIndex={-1}
    style={{ left: hover.x, top: hover.y }} onClick={handleClick}>
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" focusable="false">
      <path d="M2 6h8M6 2v8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  </button>;
}

function PlanAnnotations({ articleRef, previewRef, draft, review, markdown, readCurrent, onSent, t }) {
  const { entries, phase } = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot);
  const [selection, setSelection] = useArticleSelection(articleRef);
  const [editor, setEditor] = useState(null);
  const [chooser, setChooser] = useState(null);
  const [error, setError] = useState('');
  const panelRef = useRef(null);
  const toolbar = useRef(null);
  const addButton = useRef(null);
  const wholeButton = useRef(null);
  const hintId = useId();
  const [jump, setJump] = useAnnotationJump(articleRef, previewRef, panelRef);

  const ui = deriveAnnotationPanelState({ phase, editor, chooser, entriesCount: entries.length, error, selection, t });
  const wholeEnabled = ui.idle && ui.canAdd && !selection.hasRange;
  const hover = useWholeBlockShortcut({ enabled: wholeEnabled, previewRef, panelRef, articleRef, buttonRef: wholeButton });
  const { cells, chosenTarget } = resolveChosenTarget(articleRef.current, markdown, chooser);

  const locate = anchor => {
    const targetJump = resolveLocateJump(articleRef.current, anchor);
    setSelection({});
    setError(targetJump ? '' : 'annotationLocationUnavailable');
    setJump(targetJump);
  };
  const begin = (anchor, previous) => {
    setSelection({});
    setChooser(null);
    setError('');
    setEditor({ anchor, previous, text: previous?.comment ?? '' });
  };
  const beginWhole = anchor => {
    const block = anchor && findAnnotationBlock(articleRef.current, anchor);
    if (block) begin(anchor);
    else setError('annotationLocationUnavailable');
  };
  const closeChooser = () => {
    setChooser(null);
    setError('');
    addButton.current?.focus();
  };
  const add = () => {
    if (chooser) return closeChooser();
    if (selection.anchor) return begin(selection.anchor);
    setSelection({});
    setError('');
    setChooser({ targets: listAnnotationTargets(articleRef.current, markdown), index: 0, cellIndex: -1 });
  };
  const closeEditor = () => {
    setEditor(null);
    setSelection({});
    setError('');
    toolbar.current?.focus();
  };
  const updateEditorText = text => {
    setEditor(prev => prev ? { ...prev, text } : null);
    setError('');
  };
  const save = () => {
    const problem = draft.save(editor.anchor, editor.text, editor.previous);
    if (problem) { setError(problem); return; }
    closeEditor();
  };
  const removeEntry = entry => {
    draft.remove(entry);
    toolbar.current?.focus();
  };
  const send = async () => {
    if (!ui.idle) return;
    setError('');
    const result = await draft.submit(review, readCurrent);
    if (result === 'sent') onSent();
    if (result === 'unavailable') setError('annotationReviewUnavailable');
  };

  return <section className="dbp-annotations" ref={panelRef} aria-label={t('annotations')}>
    <AnnotationToolbar toolbarRef={toolbar} addButtonRef={addButton} hintId={hintId} idle={ui.idle}
      choosing={ui.choosing} canAdd={ui.canAdd} submitDisabled={ui.submitDisabled} count={entries.length}
      onAdd={add} onSend={send} t={t} />
    {ui.showWarning && <div className="dbp-annotation-warning">{t('annotationDraftWarning')}</div>}
    <div className="dbp-annotation-status" role="status" data-tone={ui.statusTone}>
      {ui.statusKey && t(ui.statusKey)}
    </div>
    <div className="dbp-visually-hidden" role="status">{jump && `${t('annotationLocated')} ${jump.lines}`}</div>
    <div className="dbp-annotation-details">
      {ui.idle && <AnnotationHintBox hintId={hintId} selection={selection} entryCount={entries.length} t={t} />}
      {chooser && <AnnotationChooser chooser={chooser} cells={cells} chosenTarget={chosenTarget}
        canAdd={ui.canAdd} setChooser={setChooser} onBeginWhole={beginWhole} onClose={closeChooser} t={t} />}
      {editor && <AnnotationEditor editor={editor} locked={ui.locked} onChangeText={updateEditorText}
        onSave={save} onClose={closeEditor} t={t} />}
      {entries.length > 0 && <AnnotationEntryList entries={entries} disabled={ui.locked || Boolean(editor)}
        onLocate={locate} onEdit={entry => begin(entry, entry)} onRemove={removeEntry} t={t} />}
    </div>
    {hover && <WholeBlockHoverButton hover={hover} wholeButtonRef={wholeButton} canAdd={ui.canAdd}
      articleRef={articleRef} markdown={markdown} onBeginWhole={beginWhole} t={t} />}
    {ui.prompt && <SelectionPrompt articleRef={articleRef} previewRef={previewRef} panelRef={panelRef}
      kind={ui.prompt.kind} label={ui.prompt.label} onAdd={() => begin(selection.anchor)} />}
  </section>;
}

export function PlanAnnotationBinding({
  sessionStatus, sessionId, target, markdown, articleRef, previewRef, getAnnotationDraft, t, showReceipt, onSent,
}) {
  const readPending = useCallback(() => sessionId === undefined ? undefined
    : sessionStatus?.getSnapshot()?.get(sessionId)?.pendingInteraction, [sessionStatus, sessionId]);
  const subscribe = useCallback(listener => sessionId === undefined || !sessionStatus
    ? noSubscription() : sessionStatus.subscribe(listener), [sessionStatus, sessionId]);
  const pending = useSyncExternalStore(subscribe, readPending, readPending);
  const match = useMemo(() => matchPlanReview(pending, target, sessionId, markdown), [pending, target, sessionId, markdown]);
  const readCard = useCallback(() => match ? match.pending.snapshot() : undefined, [match]);
  const subscribeCard = useCallback(listener => match ? match.pending.subscribe(listener) : noSubscription(), [match]);
  const card = useSyncExternalStore(subscribeCard, readCard, readCard);
  const review = canAnswerPlanReview(card) ? match : undefined;
  // A review can change between React's last render and the send click.
  const readCurrent = () => matchPlanReview(readPending(), target, sessionId, markdown);

  return <>
    {review && getAnnotationDraft && <PlanAnnotations key={review.key} articleRef={articleRef} previewRef={previewRef} review={review} markdown={markdown}
      draft={getAnnotationDraft(review.pending)} readCurrent={readCurrent} t={t} onSent={onSent} />}
    <div className="dbp-annotation-receipt" role="status">{!review && showReceipt ? t('annotationSent') : ''}</div>
  </>;
}
