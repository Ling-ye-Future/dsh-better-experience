import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export const DOC_ANNOTATION_LIMITS = { count: 15, quote: 400, comment: 800 };

const BLOCK_MARKER = '[data-dbp-plan-lines]';
const TARGET_SELECTOR = '[data-dbp-annotation-kind]';
const EXCLUDED = 'iframe,svg,.katex,.katex-display,.katex-error,.math-inline,.math-display,.language-math,.dbp-code-header,.dbp-callout-label,.dbp-visually-hidden,.dbp-file-error:not(:empty),.dbv-carousel-nav';
const VALID_KINDS = new Set(['paragraph', 'list-item', 'heading', 'mermaid', 'code', 'table', 'cell', 'math', 'carousel']);
const NON_SELECTABLE_KINDS = new Set(['mermaid', 'math', 'table', 'carousel']);
export const HOVERABLE_KINDS = new Set([
  'paragraph', 'list-item', 'heading', 'code', 'table', 'mermaid', 'math', 'carousel',
]);

function isSameHover(a, b) {
  return Boolean(a && b && a.block === b.block && a.x === b.x && a.y === b.y && a.tone === b.tone);
}

export function resolveHoverAnnotationBlock(target, article) {
  if (!target || typeof target.closest !== 'function' || !article) return null;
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

const KIND_LABEL_KEY = {
  paragraph: 'annotationParagraph',
  'list-item': 'annotationListItem',
  heading: 'annotationHeading',
  mermaid: 'annotationDiagram',
  code: 'codeBlock',
  table: 'table',
  cell: 'annotationCell',
  math: 'annotationMath',
  carousel: 'annotationCarousel',
};

const elementOf = node => (node?.nodeType === 1 ? node : node?.parentElement);
const validLines = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start;
const validOffsets = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;

function readLines(block) {
  const [lineStart, lineEnd] = String(block?.dataset?.dbpPlanLines ?? '').split(':').map(Number);
  return validLines(lineStart, lineEnd) ? { lineStart, lineEnd } : undefined;
}

function readTarget(block, scope) {
  const kind = block?.dataset?.dbpAnnotationKind;
  const [startOffset, endOffset] = String(block?.dataset?.dbpAnnotationOffsets ?? '').split(':').map(Number);
  if (!VALID_KINDS.has(kind) || !validOffsets(startOffset, endOffset)) return undefined;
  return { kind, scope, source: { startOffset, endOffset } };
}

export function wholeDocAnchor(block, rawMarkdown) {
  const lines = readLines(block);
  const target = readTarget(block, 'whole');
  if (!lines || !target || target.source.endOffset > rawMarkdown.length) return undefined;
  const excerpt = rawMarkdown.slice(target.source.startOffset, target.source.endOffset).trim();
  const chars = [...excerpt.slice(0, DOC_ANNOTATION_LIMITS.quote * 2 + 2)];
  const quote = chars.length > DOC_ANNOTATION_LIMITS.quote
    ? chars.slice(0, DOC_ANNOTATION_LIMITS.quote - 1).join('') + '…'
    : excerpt;
  return { ...lines, quote, target };
}

export function readDocSelection(article, selection) {
  if (!article || !selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  if (selection.rangeCount !== 1) return { clear: true };
  const range = selection.getRangeAt(0);
  const insideStart = article.contains(range.startContainer);
  const insideEnd = article.contains(range.endContainer);
  if (!insideStart && !insideEnd) return { clear: true };
  if (!insideStart || !insideEnd) return { error: 'annotationSelectionInvalid' };

  const a = elementOf(range.startContainer);
  const b = elementOf(range.endContainer);
  const block = a?.closest(BLOCK_MARKER);
  if (!block || b?.closest(BLOCK_MARKER) !== block || !article.contains(block)) {
    return { error: 'annotationSelectionInvalid' };
  }
  if (a.closest(EXCLUDED) || b.closest(EXCLUDED)) return { error: 'annotationSelectionInvalid' };

  const lines = readLines(block);
  const kind = block?.dataset?.dbpAnnotationKind;
  if (!lines || NON_SELECTABLE_KINDS.has(kind)) return { error: 'annotationSelectionInvalid' };

  const quote = range.toString().trim();
  if (!quote) return null;
  if ([...quote].length > DOC_ANNOTATION_LIMITS.quote) return { error: 'annotationQuoteLimit' };
  const target = readTarget(block, 'excerpt');
  return { anchor: { ...lines, quote, ...(target ? { target } : {}) } };
}

export function formatDocReviewBatch(relativePath, entries) {
  const cleanPath = relativePath || 'document.md';
  const items = entries.map((entry, idx) => {
    const lineRef = entry.lineStart === entry.lineEnd
      ? `L${entry.lineStart}`
      : `L${entry.lineStart}-L${entry.lineEnd}`;
    return `${idx + 1}. \`${cleanPath}#${lineRef}\`:\n   > ${entry.quote.replace(/\r?\n/g, ' ')}\n   - **Feedback**: ${entry.comment}`;
  });
  return `Please revise \`${cleanPath}\` based on the following anchored review notes:\n\n${items.join('\n\n')}`;
}

function formatLineLabel({ lineStart, lineEnd }) {
  return lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}–L${lineEnd}`;
}

function findLocatedBlock(article, anchor) {
  if (!article || !anchor) return null;
  const { target, lineStart, lineEnd } = anchor;
  if (target?.kind && target?.source) {
    const found = article.querySelector(
      `[data-dbp-annotation-kind="${target.kind}"][data-dbp-annotation-offsets="${target.source.startOffset}:${target.source.endOffset}"]`,
    );
    if (found) return found;
  }
  return article.querySelector(`[data-dbp-plan-lines="${lineStart}:${lineEnd}"]`);
}

function FloatingSelectionBar({ articleRef, previewRef, panelRef, selection, canAdd, onQuote, onAddNote, t }) {
  const popupRef = useRef(null);
  const [pos, setPos] = useState(null);

  useLayoutEffect(() => {
    const popup = popupRef.current;
    const preview = previewRef.current;
    const panel = panelRef.current;
    const article = articleRef.current;
    if (!popup || !preview || !panel || !article) return undefined;
    const doc = popup.ownerDocument;
    const place = () => {
      const sel = doc.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount !== 1) {
        setPos(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setPos(null);
        return;
      }
      const paneRect = preview.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const popRect = popup.getBoundingClientRect();
      const topBound = Math.max(paneRect.top, panelRect.bottom);
      const rawTop = rect.bottom + 6 + popRect.height <= paneRect.bottom
        ? rect.bottom + 6
        : Math.max(topBound + 4, rect.top - popRect.height - 6);
      const rawLeft = Math.max(
        paneRect.left + 6,
        Math.min(rect.right - popRect.width, paneRect.right - popRect.width - 8),
      );
      setPos({
        left: rawLeft - panelRect.left,
        top: rawTop - panelRect.top,
      });
    };
    place();
    doc.addEventListener('selectionchange', place);
    preview.addEventListener('scroll', place, { passive: true });
    return () => {
      doc.removeEventListener('selectionchange', place);
      preview.removeEventListener('scroll', place);
    };
  }, [articleRef, previewRef, panelRef, selection]);

  const keepSelection = event => {
    if (event.button === 0) event.preventDefault();
  };

  if (selection.error) {
    return (
      <div
        ref={popupRef}
        role="status"
        className="dbp-annotation-at-selection dbp-annotation-at-selection-hint"
        style={pos ?? { visibility: 'hidden' }}
      >
        {t(selection.error)}
      </div>
    );
  }

  return (
    <div
      ref={popupRef}
      className="dbp-annotation-at-selection dbv-selection-bar"
      style={pos ?? { visibility: 'hidden' }}
      onPointerDown={keepSelection}
    >
      <button type="button" onClick={onQuote}>{t('quoteSelection')}</button>
      {canAdd && <button type="button" onClick={onAddNote}>{t('annotationAdd')}</button>}
    </div>
  );
}

export function DocAnnotationsBar({
  articleRef,
  previewRef,
  rawMarkdown,
  relativePath,
  onQuoteAnchor,
  onInsertBatch,
  trailingSlot = null,
  suppressHover = false,
  t,
}) {
  const [entries, setEntries] = useState([]);
  const [selection, setSelection] = useState({});
  const [editor, setEditor] = useState(null);
  const [hover, setHover] = useState(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorKey, setErrorKey] = useState('');
  const panelRef = useRef(null);
  const wholeButtonRef = useRef(null);
  const nextIdRef = useRef(1);

  // Reset draft notes when switching documents.
  useEffect(() => {
    setEntries([]);
    setEditor(null);
    setSelection({});
    setHover(null);
    setStatusMsg('');
    setErrorKey('');
  }, [relativePath]);

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return undefined;
    const doc = article.ownerDocument;
    const updateSelection = () => {
      if (article.closest?.('[hidden]')) return;
      const parsed = readDocSelection(article, doc.getSelection());
      if (!parsed) {
        setSelection(prev => (prev.anchor ? { anchor: prev.anchor } : {}));
        return;
      }
      if (parsed.clear) {
        setSelection({});
        return;
      }
      setSelection({ ...parsed, live: true });
    };
    doc.addEventListener('selectionchange', updateSelection);
    return () => doc.removeEventListener('selectionchange', updateSelection);
  }, [articleRef]);

  const canAdd = !editor && entries.length < DOC_ANNOTATION_LIMITS.count;
  const hoverEnabled = canAdd && !suppressHover && !selection.live;

  useEffect(() => {
    const preview = previewRef.current;
    const article = articleRef.current;
    const panel = panelRef.current;
    if (!hoverEnabled || !preview || !article || !panel) {
      setHover(null);
      return undefined;
    }
    const doc = article.ownerDocument;
    const view = doc?.defaultView;
    let leaveTimer;
    const cancelLeave = () => {
      if (leaveTimer !== undefined) {
        clearTimeout(leaveTimer);
        leaveTimer = undefined;
      }
    };
    const clear = () => {
      cancelLeave();
      setHover(null);
    };
    const scheduleLeave = () => {
      if (leaveTimer === undefined) {
        leaveTimer = setTimeout(clear, 180);
      }
    };
    const onMove = (event) => {
      if (event.pointerType === 'touch' || event.buttons) {
        clear();
        return;
      }
      if (wholeButtonRef.current?.contains(event.target)) {
        cancelLeave();
        return;
      }
      if (panel.contains(event.target)) {
        clear();
        return;
      }
      const sel = doc?.getSelection?.();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        clear();
        return;
      }
      const block = resolveHoverAnnotationBlock(event.target, article);
      if (!block) {
        scheduleLeave();
        return;
      }
      const next = computeWholeBlockHoverPosition(block, article, preview, panel, view);
      if (!next) {
        clear();
        return;
      }
      cancelLeave();
      setHover(prev => (isSameHover(prev, next) ? prev : next));
    };
    preview.addEventListener('pointermove', onMove);
    preview.addEventListener('pointerleave', clear);
    article.addEventListener('pointerdown', clear);
    preview.addEventListener('scroll', clear, true);
    view?.addEventListener('blur', clear);
    view?.addEventListener('resize', clear);
    return () => {
      cancelLeave();
      preview.removeEventListener('pointermove', onMove);
      preview.removeEventListener('pointerleave', clear);
      article.removeEventListener('pointerdown', clear);
      preview.removeEventListener('scroll', clear, true);
      view?.removeEventListener('blur', clear);
      view?.removeEventListener('resize', clear);
    };
  }, [previewRef, articleRef, hoverEnabled]);

  const openNoteEditor = (anchor, existing) => {
    if (!anchor) return;
    setErrorKey('');
    setStatusMsg('');
    setSelection({});
    setEditor({ anchor, existing, text: existing?.comment ?? '' });
  };

  const saveNote = () => {
    if (!editor) return;
    const trimmed = editor.text.trim();
    if (!trimmed) { setErrorKey('annotationCommentEmpty'); return; }
    if ([...trimmed].length > DOC_ANNOTATION_LIMITS.comment) { setErrorKey('annotationCommentLimit'); return; }
    setEntries((prev) => {
      if (editor.existing) {
        return prev.map(item => (item.id === editor.existing.id ? { ...editor.anchor, comment: trimmed, id: item.id } : item));
      }
      return [...prev, { ...editor.anchor, comment: trimmed, id: nextIdRef.current++ }];
    });
    setEditor(null);
    setErrorKey('');
  };

  const locateEntry = (entry) => {
    const block = findLocatedBlock(articleRef.current, entry);
    const preview = previewRef.current;
    const panel = panelRef.current;
    if (!block || !preview || !panel) return;
    const visibleTop = Math.max(preview.getBoundingClientRect().top, panel.getBoundingClientRect().bottom);
    preview.scrollTop += block.getBoundingClientRect().top - visibleTop - 10;
    block.setAttribute('data-dbp-annotation-located', '');
    setTimeout(() => block.removeAttribute('data-dbp-annotation-located'), 1200);
  };

  const handleQuoteSelection = () => {
    if (!selection.anchor) return;
    const ok = onQuoteAnchor?.(selection.anchor);
    setStatusMsg(ok ? t('insertedFeedback') : '');
    setSelection({});
  };

  const handleSubmitBatch = () => {
    if (entries.length === 0) return;
    const text = formatDocReviewBatch(relativePath, entries);
    const ok = onInsertBatch?.(text);
    if (ok) {
      setStatusMsg(t('annotationInserted'));
      setEntries([]);
    }
  };

  const showExpanded = Boolean(editor || entries.length > 0 || errorKey || statusMsg);

  return (
    <section className="dbp-annotations dbv-annotations" ref={panelRef} aria-label={t('annotations')}>
      <div className="dbp-annotation-toolbar">
        <span className="dbv-annotation-summary">
          <strong>{t('annotations')}</strong>
          {entries.length > 0 ? ` (${entries.length})` : <span className="dbv-annotation-subtle"> · {t('annotationHint')}</span>}
        </span>
        <div className="dbv-toolbar-trailing">
          <div className="dbp-annotation-actions">
            {selection.anchor && (
              <button type="button" onClick={handleQuoteSelection}>{t('quoteSelection')}</button>
            )}
            <button
              type="button"
              disabled={!canAdd || !selection.anchor}
              onClick={() => openNoteEditor(selection.anchor)}
            >
              {t('annotationAdd')}
            </button>
            {entries.length > 0 && (
              <>
                <button type="button" className="dbp-annotation-submit" onClick={handleSubmitBatch}>
                  {t('annotationInsertComposer')} ({entries.length})
                </button>
                <button type="button" onClick={() => setEntries([])}>{t('annotationClear')}</button>
              </>
            )}
          </div>
          {trailingSlot}
        </div>
      </div>

      {showExpanded && (
        <div className="dbp-annotation-details">
          {errorKey && <div className="dbp-annotation-status" data-tone="error" role="status">{t(errorKey)}</div>}
          {statusMsg && <div className="dbp-annotation-status" role="status">{statusMsg}</div>}
          {editor && (
            <div className="dbp-annotation-editor">
              <div className="dbp-annotation-quote">
                <small>
                  {t('annotationLines')} · {formatLineLabel(editor.anchor)}
                  {editor.anchor.target?.kind ? ` · ${t(KIND_LABEL_KEY[editor.anchor.target.kind] || 'annotationParagraph')}` : ''}
                </small>
                <blockquote>{editor.anchor.quote}</blockquote>
              </div>
              <label>
                {t('annotationComment')}
                <textarea
                  rows={3}
                  value={editor.text}
                  onChange={e => { setEditor(prev => (prev ? { ...prev, text: e.target.value } : null)); setErrorKey(''); }}
                />
              </label>
              <div className="dbp-annotation-actions">
                <button type="button" className="dbp-annotation-submit" disabled={!editor.text.trim()} onClick={saveNote}>
                  {t('annotationSave')}
                </button>
                <button type="button" onClick={() => setEditor(null)}>{t('annotationCancel')}</button>
              </div>
            </div>
          )}
          {entries.length > 0 && (
            <ol className="dbp-annotation-list">
              {entries.map((entry) => (
                <li key={entry.id}>
                  <div className="dbp-annotation-quote">
                    <small>
                      {t('annotationLines')}{' '}
                      <button type="button" className="dbp-annotation-location" onClick={() => locateEntry(entry)}>
                        {formatLineLabel(entry)}
                      </button>
                    </small>
                    <blockquote>{entry.quote}</blockquote>
                  </div>
                  <div className="dbp-annotation-memo">{entry.comment}</div>
                  <div className="dbp-annotation-actions">
                    <button type="button" onClick={() => openNoteEditor(entry, entry)}>{t('annotationEdit')}</button>
                    <button type="button" onClick={() => setEntries(prev => prev.filter(i => i.id !== entry.id))}>{t('annotationRemove')}</button>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {hover && hoverEnabled && (
        <button
          ref={wholeButtonRef}
          type="button"
          className="dbp-annotation-whole"
          data-tone={hover.tone}
          title={t('annotationAdd')}
          aria-label={t('annotationAdd')}
          tabIndex={-1}
          style={{ left: hover.x, top: hover.y }}
          onClick={() => {
            if (!articleRef.current?.contains(hover.block)) return;
            openNoteEditor(wholeDocAnchor(hover.block, rawMarkdown));
          }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2 6h8M6 2v8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      )}

      {selection.live && (selection.anchor || selection.error) && !editor && (
        <FloatingSelectionBar
          articleRef={articleRef}
          previewRef={previewRef}
          panelRef={panelRef}
          selection={selection}
          canAdd={canAdd}
          onQuote={handleQuoteSelection}
          onAddNote={() => openNoteEditor(selection.anchor)}
          t={t}
        />
      )}
    </section>
  );
}
