import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { parseUiPreviewSpec, uiPreviewCanvasRows } from './ui-preview-spec.js';

const ZOOM_STEP = 1.15;
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 2.4;

function PreviewCanvas({ spec, labels, spacious = false }) {
  const rows = uiPreviewCanvasRows(spec);
  return (
    <div
      className={spacious ? 'dbu-canvas is-spacious' : 'dbu-canvas'}
      data-ui-preview-canvas=""
      data-layout={spec.layout}
      data-rows={rows}
      role="group"
      aria-label={spec.title || labels.preview}
    >
      {spec.items.map((item, index) => (
        <div
          key={index}
          className={item.selected ? 'dbu-item is-selected' : 'dbu-item'}
          data-tone={item.tone}
          data-selected={item.selected ? '' : undefined}
        >
          <span className="dbu-item-label">{item.label}</span>
          <span className="dbu-item-tail">
            {item.value && <span className="dbu-item-value">{item.value}</span>}
            {item.badge && <span className="dbu-item-badge">{item.badge}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}

function PreviewZoom({ spec, labels, onClose }) {
  const scaleRef = useRef(1);
  const canvasRef = useRef(null);
  const closeRef = useRef(null);
  const backdropRef = useRef(null);
  const [scale, setScale] = useState(1);

  const apply = useCallback(() => {
    if (canvasRef.current) canvasRef.current.style.transform = 'scale(' + scaleRef.current + ')';
    setScale(scaleRef.current);
  }, []);

  const zoom = useCallback(factor => {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number((scaleRef.current * factor).toFixed(3))));
    scaleRef.current = next;
    apply();
  }, [apply]);

  useEffect(() => {
    // Focus moves into the dialog so Escape reaches it and screen readers announce it.
    const node = closeRef.current ?? backdropRef.current;
    if (node && typeof node.focus === 'function') node.focus({ preventScroll: true });
  }, []);

  // Escape is handled on the focused dialog itself: no document-level listener
  // can outlive the dialog or swallow Escape for the plan around it.
  const onKeyDown = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    onClose();
  };

  const title = spec.title || labels.preview;

  const overlay = (
    <div className="dbu-zoom-backdrop" role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={onKeyDown} tabIndex={-1} ref={backdropRef}>
      <div className="dbu-zoom-card">
        <div className="dbu-zoom-header">
          <span className="dbu-zoom-title">{title}</span>
          <span className="dbu-version-badge">{spec.version}</span>
          <div className="dbu-zoom-actions">
            <button type="button" className="dbu-btn" onClick={() => zoom(1 / ZOOM_STEP)} aria-label={labels.zoomOut} title={labels.zoomOut}>−</button>
            <span className="dbu-zoom-readout">{Math.round(scale * 100)}%</span>
            <button type="button" className="dbu-btn" onClick={() => zoom(ZOOM_STEP)} aria-label={labels.zoomIn} title={labels.zoomIn}>+</button>
            <button type="button" className="dbu-btn" onClick={() => { scaleRef.current = 1; apply(); }} aria-label={labels.zoomReset} title={labels.zoomReset}>⟲</button>
            <button type="button" ref={closeRef} className="dbu-btn" onClick={onClose} aria-label={labels.close} title={labels.close}>✕</button>
          </div>
        </div>
        <div className="dbu-zoom-viewport">
          <div ref={canvasRef} className="dbu-zoom-canvas">
            <PreviewCanvas spec={spec} labels={labels} spacious />
          </div>
        </div>
        <div className="dbu-zoom-hint">{labels.zoomHint}</div>
      </div>
    </div>
  );

  // Portal to the body so the dialog escapes any clipped or transformed
  // ancestor; without a body (SSR, headless rendering) keep it in place.
  return typeof document === 'undefined' || !document.body ? overlay : createPortal(overlay, document.body);
}

/**
 * One declarative preview card: identity, version, a bounded canvas, and an
 * optional zoom dialog. Both the plan document and the Chat fence layer use it.
 */
export function UiPreviewBlock({ spec, error, code, labels = {}, sourceVisible = false }) {
  const [zoomOpen, setZoomOpen] = useState(false);
  const closeZoom = useCallback(() => setZoomOpen(false), []);

  if (error) {
    return (
      <div className="dbu-card is-invalid" data-ui-preview-block="" data-invalid="">
        <div className="dbu-header">
          <span className="dbu-title">{labels.preview || 'Preview'}</span>
        </div>
        <div className="dbu-error" role="status">
          <strong>{labels.previewError || 'Could not read this preview.'}</strong>
          <span>{error}</span>
        </div>
        {sourceVisible && code ? <pre tabIndex={0} aria-label={labels.code}><code>{code}</code></pre> : null}
      </div>
    );
  }

  return (
    <div className="dbu-card" data-ui-preview-block="" data-preview-id={spec.id} data-preview-version={spec.version}>
      <div className="dbu-header">
        <span className="dbu-title">{spec.title || labels.preview || 'Preview'}</span>
        <span className="dbu-version-badge" title={labels.version}>v{spec.version.replace(/^v/i, '')}</span>
        <div className="dbu-actions">
          <button type="button" className="dbu-btn" onClick={() => setZoomOpen(true)}>{labels.zoom}</button>
        </div>
      </div>
      <PreviewCanvas spec={spec} labels={labels} />
      {spec.note && <p className="dbu-note">{spec.note}</p>}
      {zoomOpen && <PreviewZoom spec={spec} labels={labels} onClose={closeZoom} />}
    </div>
  );
}

export function useParsedUiPreview(code) {
  return useMemo(() => parseUiPreviewSpec(code), [code]);
}
