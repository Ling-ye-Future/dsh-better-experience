// Pure label mapping shared by both preview surfaces. No React and no DOM, so
// the Chat fence layer, the plan document, and the tests read one table.

/** Locale key for each label, in the plugin's own `betterPlan` dictionary. */
export const UI_PREVIEW_LOCALE_KEYS = {
  code: 'code',
  preview: 'uiPreview',
  previewError: 'uiPreviewError',
  version: 'uiPreviewVersion',
  zoom: 'uiPreviewZoom',
  zoomIn: 'uiPreviewZoomIn',
  zoomOut: 'uiPreviewZoomOut',
  zoomReset: 'uiPreviewZoomReset',
  zoomHint: 'uiPreviewZoomHint',
  close: 'uiPreviewClose',
};

/** English fallback for each label, used when the binder cannot translate it. */
export const UI_PREVIEW_LABEL_FALLBACKS = {
  code: 'Code',
  preview: 'Preview',
  previewError: 'Could not read this preview.',
  version: 'Version',
  zoom: 'Zoom',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  zoomReset: 'Reset view',
  zoomHint: 'Esc to close',
  close: 'Close',
};

/**
 * Resolve one preview label through a locale binder, falling back to English
 * when the binder is missing or returns the key itself.
 */
export function translatePreviewLabel(t, name) {
  const fallback = UI_PREVIEW_LABEL_FALLBACKS[name];
  if (typeof t !== 'function') return fallback;
  const localeKey = UI_PREVIEW_LOCALE_KEYS[name];
  try {
    const value = t(localeKey);
    return typeof value === 'string' && value !== localeKey ? value : fallback;
  } catch {
    return fallback;
  }
}

export function buildPreviewLabels(t) {
  const labels = {};
  for (const name of Object.keys(UI_PREVIEW_LABEL_FALLBACKS)) labels[name] = translatePreviewLabel(t, name);
  return labels;
}
/** Locale keys for the shared diagram renderers (flow-diagram and Mermaid). */
export const DIAGRAM_LOCALE_KEYS = {
  code: 'code',
  copy: 'copy',
  copied: 'copied',
  mermaid: 'mermaid',
  mermaidLoading: 'mermaidLoading',
  mermaidDiagram: 'mermaidDiagram',
  mermaidSource: 'mermaidSource',
  mermaidZoom: 'mermaidZoom',
  mermaidZoomIn: 'mermaidZoomIn',
  mermaidZoomOut: 'mermaidZoomOut',
  mermaidZoomReset: 'mermaidZoomReset',
  mermaidZoomHint: 'mermaidZoomHint',
  mermaidClose: 'mermaidClose',
  mermaidError: 'mermaidError',
  flowDiagram: 'flowDiagram',
  flowDiagramError: 'flowDiagramError',
};

export const DIAGRAM_LABEL_FALLBACKS = {
  code: 'Code',
  copy: 'Copy',
  copied: 'Copied',
  mermaid: 'Mermaid',
  mermaidLoading: 'Rendering diagram…',
  mermaidDiagram: 'Diagram',
  mermaidSource: 'Source',
  mermaidZoom: 'Zoom',
  mermaidZoomIn: 'Zoom in',
  mermaidZoomOut: 'Zoom out',
  mermaidZoomReset: 'Reset view',
  mermaidZoomHint: 'Esc to close',
  mermaidClose: 'Close',
  mermaidError: 'Could not render diagram; showing source.',
  flowDiagram: 'Flow diagram',
  flowDiagramError: 'Could not parse flow diagram; showing source.',
};

/**
 * Resolve one diagram label through the plugin's own dictionary, falling back
 * to English when the binder is missing or cannot translate the key.
 */
export function translateDiagramLabel(t, key) {
  const fallback = DIAGRAM_LABEL_FALLBACKS[key];
  if (typeof t !== 'function') return fallback;
  const localeKey = DIAGRAM_LOCALE_KEYS[key];
  try {
    const value = t(localeKey);
    return typeof value === 'string' && value !== localeKey ? value : fallback;
  } catch {
    return fallback;
  }
}

/** Build the complete label set both shared diagram renderers expect. */
export function buildDiagramLabels(t) {
  const labels = {};
  for (const key of Object.keys(DIAGRAM_LABEL_FALLBACKS)) labels[key] = translateDiagramLabel(t, key);
  return labels;
}
