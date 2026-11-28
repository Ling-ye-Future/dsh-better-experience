import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { disposeMermaidFrame, renderMermaidDiagram } from './mermaid-frame.js';
import { sanitizeSvg } from './mermaid-sanitize.js';
import mermaidCss from './plan-mermaid.css';

export { disposeMermaidFrame, mermaidCss };

function isDarkTheme() {
  return typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme') === true;
}

function summarizeError(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n').slice(0, 4).join('\n');
}

function importSvgElement(svgMarkup) {
  if (typeof DOMParser === 'undefined' || !svgMarkup) return null;
  const parsed = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
  const sourceSvg = parsed.documentElement;
  if (!sourceSvg || sourceSvg.localName !== 'svg') return null;
  return document.importNode(sourceSvg, true);
}

function isPositivePair(width, height) {
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;
}

function parseViewBoxSize(rawViewBox) {
  const viewBox = rawViewBox.trim().split(/[\s,]+/).map(Number);
  return viewBox.length === 4 && isPositivePair(viewBox[2], viewBox[3])
    ? { width: viewBox[2], height: viewBox[3] }
    : null;
}

function parseExplicitSvgSize(rawWidth, rawHeight) {
  if (rawWidth.includes('%') || rawHeight.includes('%')) return null;
  const width = Number.parseFloat(rawWidth);
  const height = Number.parseFloat(rawHeight);
  return isPositivePair(width, height) ? { width, height } : null;
}

function readNaturalSvgSize(node) {
  return parseViewBoxSize(node.getAttribute('viewBox') ?? '')
    ?? parseExplicitSvgSize(node.getAttribute('width') ?? '', node.getAttribute('height') ?? '');
}

function readComputedPadding(viewport) {
  const styles = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(viewport) : null;
  if (!styles) return { padX: 0, padY: 0 };
  const padX = (Number.parseFloat(styles.paddingLeft) || 0) + (Number.parseFloat(styles.paddingRight) || 0);
  const padY = (Number.parseFloat(styles.paddingTop) || 0) + (Number.parseFloat(styles.paddingBottom) || 0);
  return { padX, padY };
}

function measureUnscaledSvgRect(node) {
  const prev = node.style.transform;
  node.style.transform = 'none';
  const rect = node.getBoundingClientRect();
  node.style.transform = prev;
  return rect;
}

function computeViewportFitScale(viewport, node) {
  if (!viewport || !node) return 1;
  const box = viewport.getBoundingClientRect();
  const { padX, padY } = readComputedPadding(viewport);
  const availWidth = Math.max(1, box.width - padX);
  const availHeight = Math.max(1, box.height - padY);
  const rect = measureUnscaledSvgRect(node);
  const scale = isPositivePair(rect.width, rect.height)
    ? Math.min(1, availWidth / rect.width, availHeight / rect.height)
    : 1;
  return Math.min(8, Math.max(0.2, scale));
}

function trapModalTabFocus(event, modal) {
  const buttons = modal ? [...modal.querySelectorAll('button:not(:disabled)')] : [];
  if (buttons.length === 0) return;
  const first = buttons[0];
  const last = buttons[buttons.length - 1];
  const active = document.activeElement;
  const outside = !modal.contains(active);
  if (event.shiftKey && (active === first || outside)) {
    event.preventDefault();
    last.focus({ preventScroll: true });
  } else if (!event.shiftKey && (active === last || outside)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

function handleZoomModalKeyDown(event, { modalRef, onClose, zoom, reset }) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    onClose();
    return;
  }
  if (event.key === 'Tab') {
    trapModalTabFocus(event, modalRef.current);
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === '+' || event.key === '=') zoom(1.2);
  else if (event.key === '-') zoom(1 / 1.2);
  else if (event.key === '0') reset();
}

function bindStageDragEvents(viewport, handlers) {
  const usePointer = typeof window !== 'undefined' && 'PointerEvent' in window;
  if (usePointer) {
    viewport.addEventListener('pointerdown', handlers.onPointerDown);
    window.addEventListener('pointermove', handlers.onPointerMove);
    window.addEventListener('pointerup', handlers.onPointerUp);
    window.addEventListener('pointercancel', handlers.onPointerUp);
    return () => {
      viewport.removeEventListener('pointerdown', handlers.onPointerDown);
      window.removeEventListener('pointermove', handlers.onPointerMove);
      window.removeEventListener('pointerup', handlers.onPointerUp);
      window.removeEventListener('pointercancel', handlers.onPointerUp);
    };
  }
  viewport.addEventListener('mousedown', handlers.onMouseDown);
  window.addEventListener('mousemove', handlers.onMouseMove);
  window.addEventListener('mouseup', handlers.endDrag);
  return () => {
    viewport.removeEventListener('mousedown', handlers.onMouseDown);
    window.removeEventListener('mousemove', handlers.onMouseMove);
    window.removeEventListener('mouseup', handlers.endDrag);
  };
}

function createStageDragHandlers(viewport, dragRef, zoomRef, applyTransform) {
  const startDrag = (clientX, clientY, pointerId = null) => {
    dragRef.current = {
      active: true, pointerId, moved: false,
      originX: clientX, originY: clientY,
      startX: clientX - zoomRef.current.tx, startY: clientY - zoomRef.current.ty,
    };
  };
  const moveDrag = (clientX, clientY) => {
    if (!dragRef.current.active) return;
    if (Math.abs(clientX - dragRef.current.originX) > 3 || Math.abs(clientY - dragRef.current.originY) > 3) {
      dragRef.current.moved = true;
    }
    zoomRef.current.tx = clientX - dragRef.current.startX;
    zoomRef.current.ty = clientY - dragRef.current.startY;
    applyTransform();
  };
  const endDrag = () => {
    dragRef.current.active = false;
    dragRef.current.pointerId = null;
  };
  const isTrackedPointer = pointerId => dragRef.current.pointerId === null || pointerId === dragRef.current.pointerId;
  return {
    endDrag,
    onPointerDown(event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      viewport.setPointerCapture?.(event.pointerId);
      startDrag(event.clientX, event.clientY, event.pointerId);
    },
    onPointerMove(event) {
      if (dragRef.current.active && isTrackedPointer(event.pointerId)) moveDrag(event.clientX, event.clientY);
    },
    onPointerUp(event) {
      if (isTrackedPointer(event.pointerId)) endDrag();
    },
    onMouseDown(event) {
      if (event.button !== 0) return;
      event.preventDefault();
      startDrag(event.clientX, event.clientY);
    },
    onMouseMove(event) { moveDrag(event.clientX, event.clientY); },
  };
}

function useModalFocusRestore(closeButtonRef) {
  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (prevFocused && typeof prevFocused.focus === 'function') {
        prevFocused.focus({ preventScroll: true });
      }
    };
  }, [closeButtonRef]);
}

function useModalSvgStage(viewportRef, svgRef, svgMarkup, applyFit) {
  useEffect(() => {
    const viewport = viewportRef.current;
    const node = importSvgElement(svgMarkup);
    if (!viewport || !node) return undefined;
    const size = readNaturalSvgSize(node);
    node.removeAttribute('style');
    node.removeAttribute('width');
    node.removeAttribute('height');
    if (size) {
      node.style.width = `${size.width}px`;
      node.style.height = `${size.height}px`;
    }
    svgRef.current = node;
    viewport.replaceChildren(node);
    applyFit();
    return () => {
      node.remove();
      svgRef.current = null;
    };
  }, [viewportRef, svgRef, svgMarkup, applyFit]);
}

function useModalInteractions({ viewportRef, modalRef, dragRef, zoomRef, zoom, reset, onClose, applyTransform }) {
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = event => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX - rect.left, event.clientY - rect.top);
    };
    const onKey = event => handleZoomModalKeyDown(event, { modalRef, onClose, zoom, reset });
    const dragHandlers = createStageDragHandlers(viewport, dragRef, zoomRef, applyTransform);
    viewport.addEventListener('wheel', onWheel, { passive: false });
    const releaseDrag = bindStageDragEvents(viewport, dragHandlers);
    window.addEventListener('keydown', onKey, true);
    return () => {
      viewport.removeEventListener('wheel', onWheel);
      releaseDrag();
      window.removeEventListener('keydown', onKey, true);
    };
  }, [viewportRef, modalRef, dragRef, zoomRef, zoom, reset, onClose, applyTransform]);
}

function MermaidZoomModal({ svgMarkup, labels, onClose }) {
  const modalRef = useRef(null);
  const viewportRef = useRef(null);
  const closeButtonRef = useRef(null);
  const svgRef = useRef(null);
  const dragRef = useRef({ active: false, pointerId: null, moved: false, originX: 0, originY: 0, startX: 0, startY: 0 });
  const zoomRef = useRef({ scale: 1, tx: 0, ty: 0 });
  const fitRef = useRef(1);

  const applyTransform = useCallback(() => {
    const node = svgRef.current;
    if (!node) return;
    const { scale, tx, ty } = zoomRef.current;
    node.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }, []);

  const applyFit = useCallback(() => {
    const clamped = computeViewportFitScale(viewportRef.current, svgRef.current);
    fitRef.current = clamped;
    zoomRef.current = { scale: clamped, tx: 0, ty: 0 };
    applyTransform();
  }, [applyTransform]);

  const zoom = useCallback((factor, cx, cy) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    const px = cx ?? rect.width / 2;
    const py = cy ?? rect.height / 2;
    const cur = zoomRef.current;
    const next = Math.min(8, Math.max(0.2, cur.scale * factor));
    const sx = rect.width / 2;
    const sy = rect.height / 2;
    const ratio = next / cur.scale;
    cur.tx = px - sx - (px - sx - cur.tx) * ratio;
    cur.ty = py - sy - (py - sy - cur.ty) * ratio;
    cur.scale = next;
    applyTransform();
  }, [applyTransform]);

  const reset = useCallback(() => {
    zoomRef.current = { scale: fitRef.current, tx: 0, ty: 0 };
    applyTransform();
  }, [applyTransform]);

  useModalFocusRestore(closeButtonRef);
  useModalSvgStage(viewportRef, svgRef, svgMarkup, applyFit);
  useModalInteractions({ viewportRef, modalRef, dragRef, zoomRef, zoom, reset, onClose, applyTransform });

  const onBackdropClick = event => {
    if (dragRef.current.moved) {
      dragRef.current.moved = false;
      return;
    }
    if (event.target === event.currentTarget) onClose();
  };

  if (typeof document === 'undefined' || !document.body) return null;
  return createPortal(
    <div ref={modalRef} className="dbp-mermaid-modal" role="dialog" aria-modal="true" aria-label={labels.mermaid} onClick={onBackdropClick}>
      <div className="dbp-mermaid-modal-toolbar">
        <button type="button" onClick={() => zoom(1 / 1.2)} aria-label={labels.mermaidZoomOut} title={labels.mermaidZoomOut}>−</button>
        <button type="button" onClick={() => zoom(1.2)} aria-label={labels.mermaidZoomIn} title={labels.mermaidZoomIn}>+</button>
        <button type="button" onClick={reset} aria-label={labels.mermaidZoomReset} title={labels.mermaidZoomReset}>⟲</button>
        <button type="button" ref={closeButtonRef} onClick={onClose} aria-label={labels.mermaidClose} title={labels.mermaidClose}>✕</button>
      </div>
      <div className="dbp-mermaid-modal-stage" ref={viewportRef} onClick={onBackdropClick} />
      <div className="dbp-mermaid-modal-hint">{labels.mermaidZoomHint}</div>
    </div>,
    document.body,
  );
}

function useDarkTheme() {
  const [dark, setDark] = useState(isDarkTheme);
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    const observer = new MutationObserver(() => setDark(isDarkTheme()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

function useCopyFeedback(code) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(0);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const onCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => {});
  };

  return [copied, onCopy];
}

function startSanitizedMermaidRender(code, dark, signal, fallbackError, callbacks) {
  renderMermaidDiagram(code, dark ? 'dark' : 'default', signal ? { signal } : undefined).then(
    raw => {
      const clean = sanitizeSvg(raw);
      if (clean) callbacks.onSvg(clean);
      else callbacks.onError(fallbackError);
    },
    err => {
      if (err?.name === 'AbortError') return;
      callbacks.onError(summarizeError(err) || fallbackError);
    },
  );
}

function useMermaidRender(code, dark, fallbackError) {
  const [svg, setSvg] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    setSvg(null);
    setError(null);
    if (!code?.trim()) {
      setError(fallbackError);
      return;
    }
    startSanitizedMermaidRender(code, dark, controller?.signal, fallbackError, {
      onSvg(clean) { if (!cancelled) setSvg(clean); },
      onError(msg) { if (!cancelled) setError(msg); },
    });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [code, dark, fallbackError]);

  return { svg, error };
}

function ensureSingleCanvasNode(canvas, node) {
  if (canvas.childNodes.length !== 1 || canvas.firstChild !== node) {
    canvas.replaceChildren(node);
  }
}

function useSvgCanvasMount(canvasRef, svg, mode, error) {
  const svgNodeRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const node = importSvgElement(svg);
    svgNodeRef.current = node;
    if (node) canvas.replaceChildren(node);
    else canvas.replaceChildren();
    return () => {
      svgNodeRef.current = null;
      canvas.replaceChildren();
    };
  }, [canvasRef, svg]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const node = svgNodeRef.current;
    if (mode !== 'diagram' || error || !canvas || !node) return;
    // Ensure external DOM mutations or reconciler quirks never accumulate multiple SVGs.
    ensureSingleCanvasNode(canvas, node);
  }, [canvasRef, mode, error, svg]);
}

function MermaidCardHeader({ mode, setMode, showZoom, onOpenZoom, copied, onCopy, labels }) {
  return <div className="dbp-code-header">
    <span className="dbp-code-lang">{labels.mermaid}</span>
    <div className="dbp-code-actions">
      <div className="dbp-seg" role="tablist" aria-label={labels.mermaid}>
        <button type="button" role="tab" aria-selected={mode === 'diagram'} className={mode === 'diagram' ? 'is-active' : ''} onClick={() => setMode('diagram')}>
          {labels.mermaidDiagram}
        </button>
        <button type="button" role="tab" aria-selected={mode === 'source'} className={mode === 'source' ? 'is-active' : ''} onClick={() => setMode('source')}>
          {labels.mermaidSource}
        </button>
      </div>
      {showZoom && (
        <button type="button" className="dbp-code-btn" onClick={onOpenZoom}>
          {labels.mermaidZoom}
        </button>
      )}
      <button type="button" className="dbp-code-btn" onClick={onCopy}>
        {copied ? labels.copied : labels.copy}
      </button>
    </div>
  </div>;
}

function MermaidDiagramStatus({ mode, code, svg, error, labels }) {
  if (mode === 'source') {
    return <div className="dbp-mermaid-source">
      <pre tabIndex={0} aria-label={labels.code}><code>{code}</code></pre>
    </div>;
  }
  if (error) {
    return <div className="dbp-mermaid-fallback">
      <div className="dbp-mermaid-error" role="status">
        <strong>{labels.mermaidError}</strong>
        <span>{error}</span>
      </div>
      <pre tabIndex={0} aria-label={labels.code}><code>{code}</code></pre>
    </div>;
  }
  if (!svg) {
    return <div className="dbp-mermaid-loading" role="status" aria-busy="true">{labels.mermaidLoading}</div>;
  }
  return null;
}

function MermaidInteractiveCanvas({ canvasRef, hidden, label, onOpenZoom }) {
  const handleKeyDown = event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpenZoom();
    }
  };
  return <div ref={canvasRef} className="dbp-mermaid-canvas" role="button" tabIndex={0}
    hidden={hidden} aria-label={label} onClick={onOpenZoom} onKeyDown={handleKeyDown} />;
}

export function MermaidBlock({ code, labels, anchorProps }) {
  const dark = useDarkTheme();
  const [mode, setMode] = useState('diagram');
  const { svg, error } = useMermaidRender(code, dark, labels.mermaidError);
  const [copied, onCopy] = useCopyFeedback(code);
  const [zoomOpen, setZoomOpen] = useState(false);
  const canvasRef = useRef(null);

  useSvgCanvasMount(canvasRef, svg, mode, error);

  const hasDiagram = Boolean(svg && !error);
  const showZoom = mode === 'diagram' && hasDiagram;
  const openZoom = () => setZoomOpen(true);
  const closeZoom = () => setZoomOpen(false);

  return (
    <div className="dbp-mermaid-card" data-mermaid-block {...anchorProps}>
      <MermaidCardHeader mode={mode} setMode={setMode} showZoom={showZoom}
        onOpenZoom={openZoom} copied={copied} onCopy={onCopy} labels={labels} />
      <MermaidDiagramStatus mode={mode} code={code} svg={svg} error={error} labels={labels} />
      {hasDiagram && <MermaidInteractiveCanvas canvasRef={canvasRef} hidden={mode !== 'diagram'}
        label={labels.mermaidZoom} onOpenZoom={openZoom} />}
      {zoomOpen && svg && <MermaidZoomModal svgMarkup={svg} labels={labels} onClose={closeZoom} />}
    </div>
  );
}
