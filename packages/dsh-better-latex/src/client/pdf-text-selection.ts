const registeredTextLayers = new Map<HTMLElement, HTMLDivElement>();
let selectionController: AbortController | null = null;
let isPointerDown = false;
let prevRange: Range | null = null;

/**
 * Normalize text copied or quoted from PDF.js TextLayer (strip NUL bytes, tidy line endings).
 */
export function normalizePdfSelectedText(raw: string): string {
  return String(raw ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Prevent `.dbl-drag-shield` from intercepting mouse selection/drag events that originate
 * inside the PDF viewer itself (while still shielding external file/tab drags over the pane).
 */
export function shouldActivatePdfDragShield(
  event: Pick<Event, 'target'> | null | undefined,
  shellEl: { contains?: (node: Node | null) => boolean } | null | undefined,
): boolean {
  const target = event?.target;
  if (!target || !shellEl || typeof shellEl.contains !== 'function') return true;
  try {
    return !shellEl.contains(target as Node);
  } catch {
    return true;
  }
}

function resetTextLayerEnd(endDiv: HTMLDivElement, textLayerDiv: HTMLElement): void {
  if (endDiv.parentElement !== textLayerDiv || textLayerDiv.lastElementChild !== endDiv) {
    textLayerDiv.append(endDiv);
  }
  endDiv.style.width = '';
  endDiv.style.height = '';
  textLayerDiv.classList.remove('selecting');
}

function ensureGlobalSelectionListener(): void {
  if (selectionController || typeof document === 'undefined' || typeof window === 'undefined') return;
  selectionController = new AbortController();
  const { signal } = selectionController;

  document.addEventListener('pointerdown', () => {
    isPointerDown = true;
  }, { signal });

  const resetAll = () => {
    isPointerDown = false;
    prevRange = null;
    registeredTextLayers.forEach(resetTextLayerEnd);
  };

  document.addEventListener('pointerup', resetAll, { signal });
  window.addEventListener('blur', resetAll, { signal });
  document.addEventListener('keyup', () => {
    if (!isPointerDown) resetAll();
  }, { signal });

  document.addEventListener('selectionchange', () => {
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0) {
      prevRange = null;
      registeredTextLayers.forEach(resetTextLayerEnd);
      return;
    }

    const activeLayers = new Set<HTMLElement>();
    for (let i = 0; i < selection.rangeCount; i += 1) {
      const range = selection.getRangeAt(i);
      for (const layerDiv of registeredTextLayers.keys()) {
        if (!activeLayers.has(layerDiv) && range.intersectsNode(layerDiv)) {
          activeLayers.add(layerDiv);
        }
      }
    }

    for (const [layerDiv, endDiv] of registeredTextLayers) {
      if (activeLayers.has(layerDiv)) {
        layerDiv.classList.add('selecting');
      } else {
        resetTextLayerEnd(endDiv, layerDiv);
      }
    }

    if (activeLayers.size === 0) {
      prevRange = null;
      return;
    }

    // Chromium/WebKit endOfContent repositioning (mirrors Mozilla PDF.js TextLayerBuilder):
    // keeps drag selection anchored cleanly when the pointer passes over line gaps or margins.
    const range = selection.getRangeAt(0);
    const modifyStart = Boolean(
      prevRange && (
        range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0
        || range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0
      ),
    );
    let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
    if (anchor && anchor.nodeType === Node.TEXT_NODE) {
      anchor = anchor.parentNode;
    }
    const anchorEl = anchor instanceof Element ? anchor : null;
    const parentTextLayer = anchorEl?.closest<HTMLElement>('.dbl-pdf-text-layer') ?? null;
    const endDiv = parentTextLayer ? registeredTextLayers.get(parentTextLayer) : undefined;
    if (
      parentTextLayer
      && endDiv
      && anchorEl
      && anchorEl !== endDiv
      && anchorEl !== parentTextLayer
      && anchorEl.parentElement
      && parentTextLayer.contains(anchorEl.parentElement)
    ) {
      endDiv.style.width = parentTextLayer.style.width;
      endDiv.style.height = parentTextLayer.style.height;
      anchorEl.parentElement.insertBefore(endDiv, modifyStart ? anchorEl : anchorEl.nextSibling);
    }
    prevRange = range.cloneRange();
  }, { signal });
}

/**
 * Bind Mozilla PDF.js-style `endOfContent` drag stabilization & clean `copy` normalization
 * onto a rendered `.dbl-pdf-text-layer` container.
 */
export function registerPdfTextLayerSelection(
  textLayerDiv: HTMLElement,
  endOfContentDiv: HTMLDivElement,
): () => void {
  const onMouseDown = () => {
    textLayerDiv.classList.add('selecting');
  };
  const onCopy = (event: ClipboardEvent) => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed) return;
    const text = normalizePdfSelectedText(selection.toString());
    if (!text || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  };

  textLayerDiv.addEventListener('mousedown', onMouseDown);
  textLayerDiv.addEventListener('copy', onCopy);
  registeredTextLayers.set(textLayerDiv, endOfContentDiv);
  ensureGlobalSelectionListener();

  return () => {
    textLayerDiv.removeEventListener('mousedown', onMouseDown);
    textLayerDiv.removeEventListener('copy', onCopy);
    registeredTextLayers.delete(textLayerDiv);
    textLayerDiv.classList.remove('selecting');
    if (registeredTextLayers.size === 0 && selectionController) {
      selectionController.abort();
      selectionController = null;
      prevRange = null;
      isPointerDown = false;
    }
  };
}
