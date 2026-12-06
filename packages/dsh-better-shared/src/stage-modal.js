import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isDocumentVisible, subscribeDocumentVisibility } from './client.js';

export function isHostDarkTheme() {
  return typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme') === true;
}

const DARK_THEME_STORE_BY_DOC = new WeakMap();

function subscribeHostDarkTheme(listener) {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || !document.body) {
    return () => { /* No observer was registered. */ };
  }
  let entry = DARK_THEME_STORE_BY_DOC.get(document);
  if (!entry) {
    entry = {
      listeners: new Set(),
      observer: null,
      value: isHostDarkTheme(),
    };
    DARK_THEME_STORE_BY_DOC.set(document, entry);
  }
  entry.listeners.add(listener);
  if (!entry.observer) {
    entry.value = isHostDarkTheme();
    const observer = new MutationObserver(() => {
      const next = isHostDarkTheme();
      if (next === entry.value) return;
      entry.value = next;
      for (const cb of entry.listeners) cb();
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
    entry.observer = observer;
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && entry.observer) {
      entry.observer.disconnect();
      entry.observer = null;
    }
  };
}

export function useHostDarkTheme() {
  return useSyncExternalStore(subscribeHostDarkTheme, isHostDarkTheme, () => false);
}

export function useDocumentVisible() {
  return useSyncExternalStore(subscribeDocumentVisibility, isDocumentVisible, () => true);
}

export function useElementInView(ref, rootMargin = '120px') {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const el = ref?.current;
    if (!el || typeof IntersectionObserver !== 'function') {
      setInView(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const next = Boolean(entry.isIntersecting || entry.intersectionRatio > 0);
      setInView(prev => (prev === next ? prev : next));
    }, { rootMargin });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, rootMargin]);
  return inView;
}

export function useCopyFeedback(code) {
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
    }).catch(() => { /* Keep the button in its original state if access is denied. */ });
  };

  return [copied, onCopy];
}

export function trapModalTabFocus(event, modal) {
  const buttons = modal ? [...modal.querySelectorAll('button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')] : [];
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

export function handleZoomModalKeyDown(event, { modalRef, onClose, zoom, reset }) {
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

function isInteractiveStageTarget(target, viewport) {
  if (!target || target === viewport || typeof target.closest !== 'function') return false;
  const hit = target.closest('button, a, input, select, textarea, [data-no-stage-drag]');
  return Boolean(hit && viewport.contains(hit));
}

export function bindStageDragEvents(viewport, handlers) {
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

export function createStageDragHandlers(viewport, dragRef, zoomRef, applyTransform) {
  const startDrag = (clientX, clientY, pointerId = null) => {
    dragRef.current = {
      active: true,
      pointerId,
      moved: false,
      originX: clientX,
      originY: clientY,
      startX: clientX - zoomRef.current.tx,
      startY: clientY - zoomRef.current.ty,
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
      if (isInteractiveStageTarget(event.target, viewport)) return;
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
      if (isInteractiveStageTarget(event.target, viewport)) return;
      event.preventDefault();
      startDrag(event.clientX, event.clientY);
    },
    onMouseMove(event) {
      moveDrag(event.clientX, event.clientY);
    },
  };
}

export function useModalFocusRestore(closeButtonRef) {
  useEffect(() => {
    const prevFocused = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (prevFocused && typeof prevFocused.focus === 'function') {
        prevFocused.focus({ preventScroll: true });
      }
    };
  }, [closeButtonRef]);
}

export function useModalInteractions({ viewportRef, modalRef, dragRef, zoomRef, zoom, reset, onClose, applyTransform }) {
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    const onWheel = (event) => {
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
