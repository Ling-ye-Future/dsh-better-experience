import { useCallback, useEffect, useRef, useState } from 'react';
import { createRafCoalescer } from '@local/dsh-better-shared/client';

export const CANVAS_MIN_SCALE = 0.4;
export const CANVAS_MAX_SCALE = 2.4;

export function CanvasViewportToolbar({
  t,
  scale = 1,
  onZoomOut,
  onZoomIn,
  onReset,
  extraButtons = null,
}) {
  return (
    <div
      className="dad-wf-toolbar"
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <button
        type="button"
        className="dad-btn-ghost dad-btn-xs"
        title={t('orchZoomOutTitle')}
        aria-label="zoom out"
        onClick={onZoomOut}
      >
        −
      </button>
      <span className="dad-wf-zoom-readout">{Math.round(scale * 100)}%</span>
      <button
        type="button"
        className="dad-btn-ghost dad-btn-xs"
        title={t('orchZoomInTitle')}
        aria-label="zoom in"
        onClick={onZoomIn}
      >
        +
      </button>
      <button
        type="button"
        className="dad-btn-ghost dad-btn-xs"
        onClick={onReset}
      >
        {t('orchFitView')}
      </button>
      {extraButtons}
    </div>
  );
}

function formatViewportTransform(vp) {
  return `translate3d(${Math.round(vp.x)}px, ${Math.round(vp.y)}px, 0) scale(${vp.scale})`;
}

export const HUD_OVERLAY_SAFE_INSET = 56;

export function computeFitViewport({
  containerW,
  containerH,
  worldW = 640,
  worldH = 320,
  minScale = CANVAS_MIN_SCALE,
  fitPadding = 12,
  fitBottomInset = 0,
}) {
  const cw = containerW || worldW;
  const ch = containerH || worldH;
  const bottomInset = Math.max(0, Number(fitBottomInset) || 0);
  const usableH = Math.max(120, ch - bottomInset);
  const gw = Math.max(180, worldW);
  const gh = Math.max(140, worldH);
  const rawScale = Math.min(
    (cw - fitPadding * 2) / gw,
    (usableH - fitPadding * 2) / gh,
  );
  const scale = Number(Math.min(1, Math.max(Math.max(minScale, 0.45), rawScale)).toFixed(3));
  const x = Math.round((cw - gw * scale) / 2);
  const y = Math.round((usableH - gh * scale) / 2);
  return { x, y, scale };
}

export function useCanvasViewport({
  shellRef,
  worldRef = null,
  worldW = 640,
  worldH = 320,
  minScale = CANVAS_MIN_SCALE,
  maxScale = CANVAS_MAX_SCALE,
  fitPadding = 12,
  fitBottomInset = 0,
  autoFitKey = '',
  resetOnKeyChange = false,
  suspendAutoFit = false,
  onBlankClick = null,
}) {
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [isPanning, setIsPanning] = useState(false);
  const viewportRef = useRef(viewport);
  const panRef = useRef(null);
  const userAdjustedRef = useRef(false);
  const suspendAutoFitRef = useRef(Boolean(suspendAutoFit));
  suspendAutoFitRef.current = Boolean(suspendAutoFit);
  const pendingAutoFitRef = useRef(false);
  const prevAutoFitKeyRef = useRef(autoFitKey);
  const suppressClickUntilRef = useRef(0);
  const wheelCommitTimerRef = useRef(null);

  const applyTransform = useCallback((vp) => {
    const worldEl = worldRef?.current;
    if (worldEl) {
      worldEl.style.transform = formatViewportTransform(vp);
    }
  }, [worldRef]);

  const applyTransformRef = useRef(applyTransform);
  applyTransformRef.current = applyTransform;

  const rafCoalescerRef = useRef(null);
  if (!rafCoalescerRef.current) {
    rafCoalescerRef.current = createRafCoalescer(() => {
      if (worldRef?.current) {
        applyTransformRef.current(viewportRef.current);
      } else {
        setViewport({ ...viewportRef.current });
      }
    });
  }

  useEffect(() => () => {
    rafCoalescerRef.current?.cancel();
    if (wheelCommitTimerRef.current !== null) {
      clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
  }, []);

  const commitViewport = useCallback((next) => {
    viewportRef.current = next;
    applyTransform(next);
    setViewport(next);
  }, [applyTransform]);

  const fitView = useCallback(() => {
    const el = shellRef.current;
    if (!el) {
      commitViewport({ x: 0, y: 0, scale: 1 });
      return;
    }
    commitViewport(computeFitViewport({
      containerW: el.clientWidth,
      containerH: el.clientHeight,
      worldW,
      worldH,
      minScale,
      fitPadding,
      fitBottomInset,
    }));
  }, [shellRef, worldW, worldH, fitPadding, fitBottomInset, minScale, commitViewport]);

  useEffect(() => {
    if (resetOnKeyChange && prevAutoFitKeyRef.current !== autoFitKey) {
      prevAutoFitKeyRef.current = autoFitKey;
      userAdjustedRef.current = false;
    }
    if (!userAdjustedRef.current) {
      if (suspendAutoFitRef.current) {
        pendingAutoFitRef.current = true;
      } else {
        pendingAutoFitRef.current = false;
        fitView();
      }
    }
  }, [autoFitKey, resetOnKeyChange, fitView]);

  useEffect(() => {
    if (!suspendAutoFit && pendingAutoFitRef.current && !userAdjustedRef.current) {
      pendingAutoFitRef.current = false;
      fitView();
    }
  }, [suspendAutoFit, fitView]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => {
      if (userAdjustedRef.current) return;
      if (suspendAutoFitRef.current) {
        pendingAutoFitRef.current = true;
        return;
      }
      fitView();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [shellRef, fitView]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el) return undefined;
    const onWheel = (ev) => {
      ev.preventDefault();
      userAdjustedRef.current = true;
      const rect = el.getBoundingClientRect();
      const cx = ev.clientX - rect.left;
      const cy = ev.clientY - rect.top;
      const prev = viewportRef.current;
      const factor = ev.deltaY < 0 ? 1.11 : 0.9;
      const nextScale = Math.min(maxScale, Math.max(minScale, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      viewportRef.current = {
        scale: nextScale,
        x: Math.round(cx - (cx - prev.x) * ratio),
        y: Math.round(cy - (cy - prev.y) * ratio),
      };
      rafCoalescerRef.current.schedule();
      if (wheelCommitTimerRef.current !== null) {
        clearTimeout(wheelCommitTimerRef.current);
      }
      wheelCommitTimerRef.current = setTimeout(() => {
        wheelCommitTimerRef.current = null;
        rafCoalescerRef.current.flush();
        setViewport({ ...viewportRef.current });
      }, 120);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (wheelCommitTimerRef.current !== null) {
        clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
    };
  }, [shellRef, minScale, maxScale]);

  const zoomBy = useCallback((factor) => {
    const el = shellRef.current;
    const cw = (el?.clientWidth || worldW) / 2;
    const ch = (el?.clientHeight || worldH) / 2;
    userAdjustedRef.current = true;
    const prev = viewportRef.current;
    const nextScale = Math.min(maxScale, Math.max(minScale, Number((prev.scale * factor).toFixed(3))));
    const ratio = nextScale / prev.scale;
    commitViewport({
      scale: nextScale,
      x: Math.round(cw - (cw - prev.x) * ratio),
      y: Math.round(ch - (ch - prev.y) * ratio),
    });
  }, [shellRef, worldW, worldH, minScale, maxScale, commitViewport]);

  const resetView = useCallback(() => {
    userAdjustedRef.current = false;
    fitView();
  }, [fitView]);

  const onPointerDown = useCallback((ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target?.closest?.('.dad-wf-toolbar, .dad-hud-bar, .dad-syn-back-btn')) return;
    panRef.current = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      origX: viewportRef.current.x,
      origY: viewportRef.current.y,
      moved: false,
      captured: false,
    };
  }, []);

  const onPointerMove = useCallback((ev) => {
    const p = panRef.current;
    if (!p) return;
    const dx = ev.clientX - p.startX;
    const dy = ev.clientY - p.startY;
    if (!p.moved && Math.hypot(dx, dy) >= 4) {
      p.moved = true;
      userAdjustedRef.current = true;
      setIsPanning(true);
      if (!p.captured && p.pointerId !== undefined) {
        try {
          shellRef.current?.setPointerCapture?.(p.pointerId);
          p.captured = true;
        } catch {
          // Ignore optional pointer capture failure.
        }
      }
    }
    if (p.moved) {
      viewportRef.current = {
        ...viewportRef.current,
        x: Math.round(p.origX + dx),
        y: Math.round(p.origY + dy),
      };
      rafCoalescerRef.current.schedule();
    }
  }, [shellRef]);

  const onPointerUp = useCallback((ev) => {
    const p = panRef.current;
    panRef.current = null;
    if (!p) return;
    if (p.captured && p.pointerId !== undefined) {
      try {
        shellRef.current?.releasePointerCapture?.(p.pointerId);
      } catch {
        // Ignore release error.
      }
    }
    setIsPanning(false);
    if (p.moved) {
      rafCoalescerRef.current.flush();
      setViewport({ ...viewportRef.current });
      suppressClickUntilRef.current = Date.now() + 140;
    } else if (!ev.target?.closest?.('.dad-syn-node, .dad-metro-stop, .dad-wf-toolbar, .dad-syn-back-btn')) {
      onBlankClick?.();
    }
  }, [shellRef, onBlankClick]);

  const onClickCapture = useCallback((ev) => {
    if (Date.now() < suppressClickUntilRef.current) {
      ev.stopPropagation();
      ev.preventDefault();
    }
  }, []);

  return {
    viewport,
    isPanning,
    zoomBy,
    resetView,
    bindCanvasHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onClickCapture,
    },
  };
}

export { formatViewportTransform };
