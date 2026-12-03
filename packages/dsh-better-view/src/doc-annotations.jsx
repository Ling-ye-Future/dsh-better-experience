import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRafCoalescer } from '@local/dsh-better-shared/client';
import { HOVERABLE_KINDS } from '@local/dsh-better-shared/markdown';
import {
  annotationCodeRange,
  computeWholeBlockHoverPosition,
  findLocatedAnnotationBlock,
  normalizeSelectionRange,
  readDocumentSelection,
  resolveHoverAnnotationBlock,
  selectionPopupPosition,
  wholeBlockAnchor,
} from '@local/dsh-better-shared/annotations-core';

export { HOVERABLE_KINDS, computeWholeBlockHoverPosition, resolveHoverAnnotationBlock };

export const DOC_ANNOTATION_LIMITS = { count: 15, quote: 400, comment: 800 };

const KIND_LABEL_KEY = {
  paragraph: 'annotationParagraph',
  'list-item': 'annotationListItem',
  heading: 'annotationHeading',
  mermaid: 'annotationDiagram',
  'flow-diagram': 'annotationFlowDiagram',
  code: 'codeBlock',
  table: 'table',
  cell: 'annotationCell',
  math: 'annotationMath',
  carousel: 'annotationCarousel',
};

function isSameHover(a, b) {
  return Boolean(a && b && a.block === b.block && a.x === b.x && a.y === b.y && a.tone === b.tone);
}

const isNonEmptyRect = rect => Boolean(rect && rect.width > 0 && rect.height > 0);

export function wholeDocAnchor(block, rawMarkdown) {
  return wholeBlockAnchor(block, rawMarkdown, DOC_ANNOTATION_LIMITS.quote);
}

export function readDocSelection(article, selection) {
  return readDocumentSelection(article, selection, { maxQuote: DOC_ANNOTATION_LIMITS.quote }) ?? null;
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

function isAnchorStillValid(entry, rawMarkdown) {
  if (!entry || typeof rawMarkdown !== 'string') return false;
  const quoteProbe = String(entry.quote ?? '').replace(/…$/, '').trim();
  if (!quoteProbe) return false;
  const source = entry.target?.source;
  if (source && Number.isSafeInteger(source.startOffset) && Number.isSafeInteger(source.endOffset)) {
    if (source.startOffset < 0 || source.endOffset > rawMarkdown.length || source.endOffset <= source.startOffset) {
      return false;
    }
    const slice = rawMarkdown.slice(source.startOffset, source.endOffset);
    if (entry.target.scope === 'whole') {
      return slice.trim().startsWith(quoteProbe);
    }
    if (slice.includes(quoteProbe)) return true;
  }
  const lines = rawMarkdown.split(/\r?\n/);
  if (entry.lineStart < 1 || entry.lineEnd > lines.length || entry.lineEnd < entry.lineStart) {
    return false;
  }
  const lineSlice = lines.slice(entry.lineStart - 1, entry.lineEnd).join('\n');
  return lineSlice.includes(quoteProbe);
}

function selectionRectsOf(article, selection) {
  if (!article || !selection || selection.isCollapsed || selection.rangeCount !== 1) return [];
  const rawRange = selection.getRangeAt(0);
  if (!article.contains(rawRange.startContainer) && !article.contains(rawRange.endContainer)) return [];
  const range = article.contains(rawRange.startContainer) && article.contains(rawRange.endContainer)
    ? normalizeSelectionRange(article, rawRange).range
    : rawRange;
  const rects = typeof range.getClientRects === 'function' ? [...range.getClientRects()] : [];
  if (rects.some(isNonEmptyRect)) return rects;
  const box = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
  return isNonEmptyRect(box) ? [box] : [];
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
    const view = doc?.defaultView;
    const place = () => {
      const rects = selectionRectsOf(article, doc.getSelection());
      if (rects.length === 0) {
        setPos(prev => (prev === null ? prev : null));
        return;
      }
      const paneRect = preview.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const width = preview.clientWidth || paneRect.width;
      const height = preview.clientHeight || paneRect.height;
      const bounds = {
        left: Math.max(0, paneRect.left + (preview.clientLeft || 0)),
        right: Math.min(view?.innerWidth || paneRect.right, paneRect.left + width),
        top: Math.max(0, paneRect.top + (preview.clientTop || 0), panelRect.bottom),
        bottom: Math.min(view?.innerHeight || paneRect.bottom, paneRect.top + height),
      };
      const point = selectionPopupPosition(rects, bounds, popup.getBoundingClientRect());
      if (!point) {
        setPos(prev => (prev === null ? prev : null));
        return;
      }
      const left = point.left - panelRect.left - (panel.clientLeft || 0);
      const top = point.top - panelRect.top - (panel.clientTop || 0);
      setPos(prev => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
    };
    const scrollCoalescer = createRafCoalescer(place);
    const schedulePlace = () => {
      scrollCoalescer.schedule();
      if (typeof requestAnimationFrame !== 'function') scrollCoalescer.flush();
    };
    place();
    doc.addEventListener('selectionchange', place);
    preview.addEventListener('scroll', schedulePlace, { passive: true });
    view?.addEventListener('resize', schedulePlace);
    return () => {
      scrollCoalescer.cancel();
      doc.removeEventListener('selectionchange', place);
      preview.removeEventListener('scroll', schedulePlace);
      view?.removeEventListener('resize', schedulePlace);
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
        className="dbv-annotation-at-selection dbv-annotation-at-selection-hint"
        style={pos ?? { visibility: 'hidden' }}
      >
        {t(selection.error)}
      </div>
    );
  }

  return (
    <div
      ref={popupRef}
      className="dbv-annotation-at-selection dbv-selection-bar"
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
  const [statusState, setStatusState] = useState(null);
  const [errorKey, setErrorKey] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  const panelRef = useRef(null);
  const wholeButtonRef = useRef(null);
  const lastBlockRef = useRef(null);
  const textareaRef = useRef(null);
  const nextIdRef = useRef(1);
  const prevDocRef = useRef({ path: relativePath, raw: rawMarkdown });
  const locateTimerRef = useRef(0);
  const locatedBlockRef = useRef(null);
  const confirmTimerRef = useRef(0);

  const clearLocateHighlight = () => {
    if (locateTimerRef.current) {
      clearTimeout(locateTimerRef.current);
      locateTimerRef.current = 0;
    }
    if (locatedBlockRef.current) {
      locatedBlockRef.current.removeAttribute?.('data-dbp-annotation-located');
      locatedBlockRef.current = null;
    }
  };

  const clearConfirmTimer = () => {
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = 0;
    }
  };

  useEffect(() => () => {
    clearLocateHighlight();
    clearConfirmTimer();
  }, []);

  // Reset on document switch; revalidate anchors if rawMarkdown changed after in-place Edit.
  useEffect(() => {
    const prev = prevDocRef.current;
    prevDocRef.current = { path: relativePath, raw: rawMarkdown };
    if (prev.path !== relativePath) {
      clearLocateHighlight();
      clearConfirmTimer();
      setEntries([]);
      setEditor(null);
      setSelection({});
      setHover(null);
      setStatusState(null);
      setErrorKey('');
      setConfirmClear(false);
      return;
    }
    if (prev.raw !== rawMarkdown) {
      clearLocateHighlight();
      clearConfirmTimer();
      setConfirmClear(false);
      setSelection({});
      setEditor(null);
      setEntries(cur => (cur.length === 0 ? cur : cur.filter(item => isAnchorStillValid(item, rawMarkdown))));
    }
  }, [relativePath, rawMarkdown]);

  useEffect(() => {
    if (entries.length < 2 && confirmClear) {
      clearConfirmTimer();
      setConfirmClear(false);
    }
  }, [entries.length, confirmClear]);

  useEffect(() => {
    if (editor) textareaRef.current?.focus?.();
  }, [editor?.anchor, editor?.existing]);

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return undefined;
    const doc = article.ownerDocument;
    const updateSelection = () => {
      if (article.closest?.('[hidden]')) return;
      const parsed = readDocSelection(article, doc.getSelection());
      if (!parsed) {
        setSelection((prev) => {
          if (prev.anchor) return prev.live || prev.error ? { anchor: prev.anchor } : prev;
          return prev.live || prev.error ? {} : prev;
        });
        return;
      }
      if (parsed.clear) {
        setSelection(prev => (prev.anchor || prev.error || prev.live ? {} : prev));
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
      lastBlockRef.current = null;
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
      moveCoalescer.cancel();
      cancelLeave();
      lastBlockRef.current = null;
      setHover(null);
    };
    const scheduleLeave = () => {
      if (leaveTimer === undefined) {
        leaveTimer = setTimeout(clear, 180);
      }
    };
    const processMove = (target, pointerType, buttons) => {
      if (pointerType === 'touch' || buttons) {
        clear();
        return;
      }
      if (wholeButtonRef.current?.contains(target)) {
        cancelLeave();
        return;
      }
      if (panel.contains(target)) {
        clear();
        return;
      }
      const sel = doc?.getSelection?.();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        clear();
        return;
      }
      const block = resolveHoverAnnotationBlock(target, article);
      if (!block) {
        scheduleLeave();
        return;
      }
      cancelLeave();
      if (block === lastBlockRef.current) return;
      const next = computeWholeBlockHoverPosition(block, article, preview, panel, view);
      if (!next) {
        clear();
        return;
      }
      lastBlockRef.current = block;
      setHover(prev => (isSameHover(prev, next) ? prev : next));
    };
    const moveCoalescer = createRafCoalescer(processMove);
    const onMove = (event) => {
      moveCoalescer.schedule(event.target, event.pointerType, event.buttons);
      if (typeof requestAnimationFrame !== 'function') moveCoalescer.flush();
    };
    preview.addEventListener('pointermove', onMove);
    preview.addEventListener('pointerleave', clear);
    article.addEventListener('pointerdown', clear);
    preview.addEventListener('scroll', clear, true);
    view?.addEventListener('blur', clear);
    view?.addEventListener('resize', clear);
    return () => {
      moveCoalescer.cancel();
      cancelLeave();
      lastBlockRef.current = null;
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
    setStatusState(null);
    setSelection({});
    setEditor({ anchor, existing, text: existing?.comment ?? '' });
  };

  const closeNoteEditor = () => {
    setEditor(null);
    setErrorKey('');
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
    const block = findLocatedAnnotationBlock(articleRef.current, entry)
      ?? articleRef.current?.querySelector?.(`[data-dbp-plan-lines="${entry.lineStart}:${entry.lineEnd}"]`);
    const preview = previewRef.current;
    const panel = panelRef.current;
    if (!block || !preview || !panel) return;

    const codeOffsets = entry.target?.codeRange;
    const codeRange = codeOffsets ? annotationCodeRange(block, codeOffsets) : undefined;
    const codeRect = [...(codeRange?.getClientRects?.() ?? [])].find(isNonEmptyRect);
    const visibleTop = Math.max(preview.getBoundingClientRect().top, panel.getBoundingClientRect().bottom);
    preview.scrollTop += (codeRect ?? block.getBoundingClientRect()).top - visibleTop - 10;

    clearLocateHighlight();
    locatedBlockRef.current = block;
    block.setAttribute('data-dbp-annotation-located', '');
    locateTimerRef.current = setTimeout(() => {
      block.removeAttribute('data-dbp-annotation-located');
      if (locatedBlockRef.current === block) locatedBlockRef.current = null;
      locateTimerRef.current = 0;
    }, 1200);
  };

  const handleQuoteSelection = () => {
    if (!selection.anchor) return;
    const anchor = selection.anchor;
    setSelection({});
    Promise.resolve(onQuoteAnchor?.(anchor)).then((outcome) => {
      if (outcome === true || outcome === 'inserted') {
        setStatusState({ tone: 'pass', text: t('insertedFeedback') });
      } else if (outcome === 'copied') {
        setStatusState({ tone: 'pass', text: t('copied') });
      } else {
        setStatusState({ tone: 'critical', text: t('composerUnavailable') });
      }
    });
  };

  const handleSubmitBatch = () => {
    if (entries.length === 0) return;
    const text = formatDocReviewBatch(relativePath, entries);
    Promise.resolve(onInsertBatch?.(text)).then((outcome) => {
      if (outcome === true || outcome === 'inserted') {
        setStatusState({ tone: 'pass', text: t('annotationInserted') });
        setEntries([]);
        setConfirmClear(false);
      } else if (outcome === 'copied') {
        setStatusState({ tone: 'pass', text: t('copied') });
        setEntries([]);
        setConfirmClear(false);
      } else {
        setStatusState({ tone: 'critical', text: t('composerUnavailable') });
      }
    });
  };

  const handleClearClick = () => {
    if (entries.length >= 2 && !confirmClear) {
      setConfirmClear(true);
      clearConfirmTimer();
      confirmTimerRef.current = setTimeout(() => {
        confirmTimerRef.current = 0;
        setConfirmClear(false);
      }, 3000);
      return;
    }
    clearConfirmTimer();
    setConfirmClear(false);
    setEntries([]);
  };

  const showExpanded = Boolean(editor || entries.length > 0 || errorKey || statusState);

  return (
    <section className="dbv-annotations" ref={panelRef} aria-label={t('annotations')}>
      <div className="dbv-annotation-toolbar">
        <span className="dbv-annotation-summary">
          <strong>{t('annotations')}</strong>
          {entries.length > 0 ? ` (${entries.length})` : <span className="dbv-annotation-subtle"> · {t('annotationHint')}</span>}
        </span>
        <div className="dbv-toolbar-trailing">
          <div className="dbv-annotation-actions">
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
                <button type="button" className="dbv-annotation-submit" onClick={handleSubmitBatch}>
                  {t('annotationInsertComposer')} ({entries.length})
                </button>
                <button
                  type="button"
                  className={confirmClear ? 'dbv-annotation-clear-confirm' : undefined}
                  onClick={handleClearClick}
                >
                  {confirmClear ? t('annotationClearConfirm') : t('annotationClear')}
                </button>
              </>
            )}
          </div>
          {trailingSlot}
        </div>
      </div>

      {showExpanded && (
        <div className="dbv-annotation-details">
          {errorKey && (
            <div className="dbv-annotation-status" data-tone="error" role="status">
              <span className="dsh-sdot" data-tone="critical" aria-hidden="true" />
              <span>{t(errorKey)}</span>
            </div>
          )}
          {statusState && (
            <div className="dbv-annotation-status" data-tone={statusState.tone === 'critical' ? 'error' : undefined} role="status">
              <span className="dsh-sdot" data-tone={statusState.tone} aria-hidden="true" />
              <span>{statusState.text}</span>
            </div>
          )}
          {editor && (
            <div className="dbv-annotation-editor">
              <div className="dbv-annotation-quote">
                <small>
                  {t('annotationLines')} · {formatLineLabel(editor.anchor)}
                  {editor.anchor.target?.kind ? ` · ${t(KIND_LABEL_KEY[editor.anchor.target.kind] || 'annotationParagraph')}` : ''}
                </small>
                <blockquote>{editor.anchor.quote}</blockquote>
              </div>
              <label>
                {t('annotationComment')}
                <textarea
                  ref={textareaRef}
                  rows={3}
                  value={editor.text}
                  onChange={e => { setEditor(prev => (prev ? { ...prev, text: e.target.value } : null)); setErrorKey(''); }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      saveNote();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      closeNoteEditor();
                    }
                  }}
                />
              </label>
              <div className="dbv-annotation-actions">
                <button type="button" className="dbv-annotation-submit" disabled={!editor.text.trim()} onClick={saveNote}>
                  {t('annotationSave')}
                </button>
                <button type="button" onClick={closeNoteEditor}>{t('annotationCancel')}</button>
              </div>
            </div>
          )}
          {entries.length > 0 && (
            <ol className="dbv-annotation-list">
              {entries.map((entry) => (
                <li key={entry.id}>
                  <div className="dbv-annotation-quote">
                    <small>
                      {t('annotationLines')}{' '}
                      <button type="button" className="dbv-annotation-location" onClick={() => locateEntry(entry)}>
                        {formatLineLabel(entry)}
                      </button>
                    </small>
                    <blockquote>{entry.quote}</blockquote>
                  </div>
                  <div className="dbv-annotation-memo">{entry.comment}</div>
                  <div className="dbv-annotation-actions">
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
          className="dbv-annotation-whole"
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
