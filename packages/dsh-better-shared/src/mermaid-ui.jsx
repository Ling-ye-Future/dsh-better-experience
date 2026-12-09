import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { disposeMermaidFrame as disposeMermaidFrameCore, renderMermaidDiagram } from './mermaid-frame.js';
import { sanitizeSvg } from './mermaid-sanitize.js';
import {
  useCopyFeedback,
  useHostDarkTheme,
  useModalFocusRestore,
  useModalInteractions,
} from './stage-modal.js';
import mermaidCss from './mermaid.css';

const MERMAID_SVG_CACHE_MAX = 24;
const mermaidSvgCache = new Map();

function readCachedMermaidSvg(key) {
  if (!mermaidSvgCache.has(key)) return null;
  const cached = mermaidSvgCache.get(key);
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, cached);
  return cached;
}

function writeCachedMermaidSvg(key, svg) {
  if (!svg) return;
  if (mermaidSvgCache.has(key)) mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  if (mermaidSvgCache.size > MERMAID_SVG_CACHE_MAX) {
    const oldestKey = mermaidSvgCache.keys().next().value;
    if (oldestKey !== undefined) mermaidSvgCache.delete(oldestKey);
  }
}

export function disposeMermaidFrame() {
  mermaidSvgCache.clear();
  disposeMermaidFrameCore();
}

export { mermaidCss };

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

function useMermaidRender(code, dark, fallbackError, enabled = true) {
  const cacheKey = `${dark ? '1' : '0'}\0${code ?? ''}`;
  const [svg, setSvg] = useState(() => (code?.trim() ? readCachedMermaidSvg(cacheKey) : null));
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    if (!code?.trim()) {
      setSvg(null);
      setError(fallbackError);
      return undefined;
    }
    const cached = readCachedMermaidSvg(cacheKey);
    if (cached) {
      setSvg(cached);
      setError(null);
      return undefined;
    }
    if (!enabled) return undefined;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    setSvg(null);
    setError(null);
    startSanitizedMermaidRender(code, dark, controller?.signal, fallbackError, {
      onSvg(clean) {
        writeCachedMermaidSvg(cacheKey, clean);
        if (!cancelled) setSvg(clean);
      },
      onError(msg) { if (!cancelled) setError(msg); },
    });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [cacheKey, code, dark, fallbackError, enabled]);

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
  const dark = useHostDarkTheme();
  const [mode, setMode] = useState('diagram');
  const cardRef = useRef(null);
  const [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver !== 'function');

  useEffect(() => {
    if (nearViewport || typeof IntersectionObserver !== 'function') return undefined;
    const node = cardRef.current;
    if (!node) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        setNearViewport(true);
        observer.disconnect();
      }
    }, { rootMargin: '250px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [nearViewport]);

  const { svg, error } = useMermaidRender(code, dark, labels.mermaidError, nearViewport);
  const [copied, onCopy] = useCopyFeedback(code);
  const [zoomOpen, setZoomOpen] = useState(false);
  const canvasRef = useRef(null);

  useSvgCanvasMount(canvasRef, svg, mode, error);

  const hasDiagram = Boolean(svg && !error);
  const showZoom = mode === 'diagram' && hasDiagram;
  const openZoom = () => setZoomOpen(true);
  const closeZoom = () => setZoomOpen(false);

  return (
    <div ref={cardRef} className="dbp-mermaid-card" data-mermaid-block {...anchorProps}>
      <MermaidCardHeader mode={mode} setMode={setMode} showZoom={showZoom}
        onOpenZoom={openZoom} copied={copied} onCopy={onCopy} labels={labels} />
      <MermaidDiagramStatus mode={mode} code={code} svg={svg} error={error} labels={labels} />
      {hasDiagram && <MermaidInteractiveCanvas canvasRef={canvasRef} hidden={mode !== 'diagram'}
        label={labels.mermaidZoom} onOpenZoom={openZoom} />}
      {zoomOpen && svg && <MermaidZoomModal svgMarkup={svg} labels={labels} onClose={closeZoom} />}
    </div>
  );
}
