// Declarative ui-preview specification shared by the Chat fence layer and the plan preview.
// Pure data only: this module never touches the DOM, so both surfaces can validate the same contract.

export const UI_PREVIEW_FENCE = 'ui-preview';
export const MAX_UI_PREVIEW_SOURCE = 20_000;
export const MAX_UI_PREVIEW_ITEMS = 12;
export const MAX_UI_PREVIEW_ROWS = 8;
export const DEFAULT_UI_PREVIEW_ROWS = 4;
export const UI_PREVIEW_LAYOUTS = ['rows', 'grid'];
export const UI_PREVIEW_TONES = ['neutral', 'info', 'success', 'warning', 'error'];

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,23}$/;
const TONE_ALIASES = new Map([
  ['info', 'info'],
  ['muted', 'neutral'],
  ['neutral', 'neutral'],
  ['success', 'success'],
  ['ok', 'success'],
  ['warning', 'warning'],
  ['warn', 'warning'],
  ['error', 'error'],
  ['danger', 'error'],
]);

function cleanText(raw, maxLength) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return String(raw).trim().slice(0, maxLength);
}

function cleanTone(raw) {
  const key = cleanText(raw, 16).toLowerCase();
  return TONE_ALIASES.get(key) ?? 'neutral';
}

function cleanLayout(raw) {
  const key = cleanText(raw, 16).toLowerCase();
  return UI_PREVIEW_LAYOUTS.includes(key) ? key : 'rows';
}

function cleanRows(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_UI_PREVIEW_ROWS) return DEFAULT_UI_PREVIEW_ROWS;
  return value;
}

function normalizeItem(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Item ' + (index + 1) + ' must be an object.' };
  }
  const label = cleanText(raw.label, 120);
  if (!label) return { error: 'Item ' + (index + 1) + ' requires a non-empty "label".' };
  return {
    item: {
      label,
      value: cleanText(raw.value, 80),
      badge: cleanText(raw.badge, 48),
      tone: cleanTone(raw.tone),
      selected: raw.selected === true,
    },
  };
}

function normalizeItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'Specification must define a non-empty "items" array.' };
  }
  if (raw.length > MAX_UI_PREVIEW_ITEMS) {
    return { error: 'Too many items (' + raw.length + ' > ' + MAX_UI_PREVIEW_ITEMS + ').' };
  }
  const items = [];
  for (let index = 0; index < raw.length; index += 1) {
    const { item, error } = normalizeItem(raw[index], index);
    if (error) return { error };
    items.push(item);
  }
  return { items };
}

function normalizeIdentity(root) {
  const id = typeof root.id === 'string' ? root.id.trim() : '';
  if (!ID_RE.test(id)) return { error: 'Specification requires an "id" of letters, digits, dot, dash, or underscore (up to 64).' };
  const version = typeof root.version === 'string' ? root.version.trim() : '';
  if (!VERSION_RE.test(version)) return { error: 'Specification requires a "version" of letters, digits, dot, dash, plus, or underscore (up to 24).' };
  return { id, version };
}

/**
 * Parse one ui-preview fence body into the shared display contract.
 * @param rawCode fenced JSON source.
 * @returns A parsed spec, or a bounded error message for local degradation.
 */
export function parseUiPreviewSpec(rawCode) {
  if (typeof rawCode !== 'string' || !rawCode.trim()) {
    return { ok: false, error: 'Empty ui-preview specification.' };
  }
  if (rawCode.length > MAX_UI_PREVIEW_SOURCE) {
    return { ok: false, error: 'ui-preview specification exceeds ' + MAX_UI_PREVIEW_SOURCE + ' characters.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawCode);
  } catch (error) {
    return { ok: false, error: 'Invalid JSON: ' + (error instanceof Error ? error.message : String(error)) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Root specification must be a JSON object.' };
  }
  const identity = normalizeIdentity(parsed);
  if (identity.error) return { ok: false, error: identity.error };
  const list = normalizeItems(parsed.items);
  if (list.error) return { ok: false, error: list.error };
  return {
    ok: true,
    spec: {
      id: identity.id,
      version: identity.version,
      title: cleanText(parsed.title, 120),
      layout: cleanLayout(parsed.layout),
      maxRows: cleanRows(parsed.maxRows),
      note: cleanText(parsed.note, 200),
      items: list.items,
    },
  };
}

export function isUiPreviewLanguage(language) {
  return cleanText(language, 32).toLowerCase() === UI_PREVIEW_FENCE;
}

/**
 * Whether a Chat fence may replace the host's plain code block.
 * A streaming fence can hold a partial body, so it stays a plain block until it
 * settles and a half-written spec never flashes an error.
 */
export function shouldRenderUiPreviewFence(fence) {
  return Boolean(
    fence
    && isUiPreviewLanguage(fence.lang)
    && fence.streaming !== true
    && typeof fence.code === 'string' && fence.code.trim(),
  );
}

/** Stable identity of one declared draft version, used by both display surfaces. */
export function uiPreviewKey(spec) {
  return spec ? spec.id + '@' + spec.version : '';
}

/** Bounded row count that keeps the inline canvas from growing with the document. */
export function uiPreviewCanvasRows(spec) {
  const declared = spec && spec.maxRows > 0 ? spec.maxRows : DEFAULT_UI_PREVIEW_ROWS;
  const used = spec && Array.isArray(spec.items) ? spec.items.length : 0;
  return Math.max(1, Math.min(declared, used || declared));
}
