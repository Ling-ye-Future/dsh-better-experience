const STRIP_ELEMENTS = new Set([
  'foreignobject',
  'script',
  'img',
  'image',
  'feimage',
  'iframe',
  'object',
  'embed',
  'video',
  'audio',
  'input',
  'button',
  'form',
  'link',
  'meta',
  'base',
  'animate',
  'set',
  'animatetransform',
  'animatemotion',
]);

const INTERNAL_HREF_ELEMENTS = new Set([
  'use',
  'lineargradient',
  'radialgradient',
  'pattern',
  'textpath',
  'filter',
  'mpath',
]);

const BLOCKED_AT_RULES = new Set(['import', 'charset', 'namespace', 'font-face']);
const SCOPED_GROUP_AT_RULES = new Set(['media', 'supports', 'layer']);
const BLOCKED_CSS_FUNCTIONS = new Set([
  'expression',
  'image-set',
  '-webkit-image-set',
  'src',
  'alpha',
]);
const SAFE_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;
const CSS_IDENT_AT_RE = /(?:[a-zA-Z0-9_-]|[^\x00-\x7f]|\\(?:[0-9a-fA-F]{1,6}[ \t\r\n\f]?|[^\r\n\f]))+/y;
const CSS_WS_AT_RE = /\s+/y;

const isCssQuote = ch => ch === '"' || ch === "'";

function decodeCssEscapeSequence(_, seq) {
  if (!/^[0-9a-fA-F]/.test(seq)) return seq;
  const code = Number.parseInt(seq, 16);
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

function decodeCssEscapes(text) {
  return text.replace(/\\([0-9a-fA-F]{1,6}[ \t\r\n\f]?|[^\r\n\f0-9a-fA-F])/g, decodeCssEscapeSequence);
}

function escapeCssId(id) {
  return id.replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
}

function scanQuotedCssString(text, quoteStart) {
  const quote = text[quoteStart];
  let i = quoteStart + 1;
  while (i < text.length) {
    const cur = text[i];
    i += 1;
    if (cur === '\\' && i < text.length) i += 1;
    else if (cur === quote) break;
  }
  return i;
}

function skipBalancedBlock(text, openIndex, openChar, closeChar) {
  let depth = 1;
  let i = openIndex + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (isCssQuote(ch)) {
      i = scanQuotedCssString(text, i);
    } else if (ch === '\\') {
      i += 2;
    } else {
      if (ch === openChar) depth += 1;
      else if (ch === closeChar) depth -= 1;
      i += 1;
    }
  }
  return i;
}

const skipBalancedParens = (text, openIndex) => skipBalancedBlock(text, openIndex, '(', ')');
const skipBalancedBraces = (text, openIndex) => skipBalancedBlock(text, openIndex, '{', '}');

function stripCssComments(cssText) {
  let out = '';
  let i = 0;
  while (i < cssText.length) {
    const ch = cssText[i];
    if (isCssQuote(ch)) {
      const end = scanQuotedCssString(cssText, i);
      out += cssText.slice(i, end);
      i = end;
    } else if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      i = end === -1 ? cssText.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function skipAtRuleStatement(text, start) {
  let i = start;
  let parenDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (isCssQuote(ch)) { i = scanQuotedCssString(text, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (parenDepth === 0) {
      if (ch === ';') return i + 1;
      if (ch === '{') return skipBalancedBraces(text, i);
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    i += 1;
  }
  return text.length;
}

function hasWrappedQuotes(inner) {
  if (inner.length < 2) return false;
  const first = inner[0];
  return isCssQuote(first) && inner.endsWith(first);
}

function sanitizeUrlCall(rawInner) {
  let inner = rawInner.trim();
  let quote = '';
  if (hasWrappedQuotes(inner)) {
    quote = inner[0];
    inner = inner.slice(1, -1).trim();
  }
  if (/["'()\\\s]/.test(inner)) {
    inner = decodeCssEscapes(inner).trim();
  }
  return SAFE_FRAGMENT_RE.test(inner) ? `url(${quote}${inner}${quote})` : 'none';
}

function readAtRuleName(text, atIndex) {
  CSS_IDENT_AT_RE.lastIndex = atIndex + 1;
  const match = CSS_IDENT_AT_RE.exec(text);
  if (!match) return null;
  return { raw: match[0], name: decodeCssEscapes(match[0]).toLowerCase() };
}

function trySkipBlockedAtRule(text, atIndex) {
  const atRule = readAtRuleName(text, atIndex);
  if (!atRule || !BLOCKED_AT_RULES.has(atRule.name)) return -1;
  return skipAtRuleStatement(text, atIndex + 1 + atRule.raw.length);
}

function sanitizeCssFunctionCall(text, identRaw, openParenIndex) {
  const closeAfter = skipBalancedParens(text, openParenIndex);
  const fnName = decodeCssEscapes(identRaw).toLowerCase();
  if (BLOCKED_CSS_FUNCTIONS.has(fnName)) return { replacement: 'none', nextIndex: closeAfter };
  if (fnName === 'url') {
    const hasClosingParen = text[closeAfter - 1] === ')';
    const rawInner = text.slice(openParenIndex + 1, hasClosingParen ? closeAfter - 1 : closeAfter);
    return { replacement: sanitizeUrlCall(rawInner), nextIndex: closeAfter };
  }
  return null;
}

function consumeCssIdentifierToken(text, startIndex) {
  CSS_IDENT_AT_RE.lastIndex = startIndex;
  const ident = CSS_IDENT_AT_RE.exec(text);
  if (!ident) return null;
  const identEnd = startIndex + ident[0].length;
  let lookahead = identEnd;
  while (lookahead < text.length && /[ \t\r\n\f]/.test(text[lookahead])) lookahead += 1;
  if (text[lookahead] === '(') {
    const sanitizedCall = sanitizeCssFunctionCall(text, ident[0], lookahead);
    if (sanitizedCall) return sanitizedCall;
  }
  return { replacement: ident[0], nextIndex: identEnd };
}

function sanitizeCssTokens(rawCss) {
  const text = stripCssComments(rawCss);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (isCssQuote(ch)) {
      const end = scanQuotedCssString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '@') {
      const skippedTo = trySkipBlockedAtRule(text, i);
      if (skippedTo !== -1) { i = skippedTo; continue; }
      out += ch;
      i += 1;
      continue;
    }
    const token = consumeCssIdentifierToken(text, i);
    if (token) {
      out += token.replacement;
      i = token.nextIndex;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function updateSelectorGroupDepth(ch, depth) {
  if (ch === '(' || ch === '[') return depth + 1;
  if ((ch === ')' || ch === ']') && depth > 0) return depth - 1;
  return depth;
}

function splitTopLevelSelectors(selectorList) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < selectorList.length) {
    const ch = selectorList[i];
    if (isCssQuote(ch)) { i = scanQuotedCssString(selectorList, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === ',' && depth === 0) {
      parts.push(selectorList.slice(start, i));
      start = i + 1;
    } else {
      depth = updateSelectorGroupDepth(ch, depth);
    }
    i += 1;
  }
  parts.push(selectorList.slice(start));
  return parts;
}

function isAlreadyScopedToSvgId(trimmed, scopePrefix, rawSvgId) {
  if (!rawSvgId) return /^svg(?:$|[\s>+~.:[#])/i.test(trimmed);
  if (!trimmed.startsWith(`#${rawSvgId}`) && !trimmed.startsWith(scopePrefix)) return false;
  const prefixLen = trimmed.startsWith(scopePrefix) ? scopePrefix.length : rawSvgId.length + 1;
  const after = trimmed.slice(prefixLen);
  return !after || /^[\s>+~.:[#]/.test(after);
}

function scopeSingleSelector(rawSel, scopePrefix, rawSvgId) {
  const trimmed = rawSel.trim();
  if (!trimmed) return rawSel;
  if (isAlreadyScopedToSvgId(trimmed, scopePrefix, rawSvgId)) return trimmed;
  if (/^(?:html|body|:root)\b/i.test(decodeCssEscapes(trimmed))) {
    const rest = trimmed.replace(/^[^\s>+~]+/, '').trim();
    return rest ? `${scopePrefix} ${rest}` : scopePrefix;
  }
  return `${scopePrefix} ${trimmed}`;
}

function scopeSelectorList(selectorText, scopePrefix, rawSvgId) {
  return splitTopLevelSelectors(selectorText)
    .map(rawSel => scopeSingleSelector(rawSel, scopePrefix, rawSvgId))
    .join(', ');
}

function scopeAtRuleBlock(cssText, atIndex, svgId) {
  const atRule = readAtRuleName(cssText, atIndex);
  const nameLen = atRule ? atRule.raw.length : 0;
  const end = skipAtRuleStatement(cssText, atIndex + 1 + nameLen);
  const chunk = cssText.slice(atIndex, end);
  const braceAt = chunk.indexOf('{');
  if (braceAt === -1 || !atRule || !SCOPED_GROUP_AT_RULES.has(atRule.name)) {
    return { text: chunk, nextIndex: end };
  }
  const hasClosingBrace = chunk.endsWith('}');
  const header = chunk.slice(0, braceAt + 1);
  const body = chunk.slice(braceAt + 1, hasClosingBrace ? -1 : chunk.length);
  const suffix = hasClosingBrace ? '}' : '';
  return { text: `${header}${scopeSvgStylesheet(body, svgId)}${suffix}`, nextIndex: end };
}

function scanUntilBrace(cssText, start) {
  let cursor = start;
  while (cursor < cssText.length && cssText[cursor] !== '{' && cssText[cursor] !== '}') {
    const ch = cssText[cursor];
    if (isCssQuote(ch)) cursor = scanQuotedCssString(cssText, cursor);
    else if (ch === '\\') cursor += 2;
    else cursor += 1;
  }
  return cursor;
}

function scopeSvgStylesheet(cssText, svgId) {
  const scopePrefix = svgId ? `#${escapeCssId(svgId)}` : 'svg';
  let out = '';
  let i = 0;
  while (i < cssText.length) {
    CSS_WS_AT_RE.lastIndex = i;
    const wsMatch = CSS_WS_AT_RE.exec(cssText);
    if (wsMatch) {
      out += wsMatch[0];
      i += wsMatch[0].length;
      if (i >= cssText.length) break;
    }
    if (cssText[i] === '@') {
      const scopedAt = scopeAtRuleBlock(cssText, i, svgId);
      out += scopedAt.text;
      i = scopedAt.nextIndex;
      continue;
    }
    const cursor = scanUntilBrace(cssText, i);
    if (cssText[cursor] !== '{') {
      out += cssText.slice(i, cursor + 1);
      i = cursor + 1;
      continue;
    }
    const selector = cssText.slice(i, cursor);
    const blockEnd = skipAtRuleStatement(cssText, cursor);
    out += `${scopeSelectorList(selector, scopePrefix, svgId)} ${cssText.slice(cursor, blockEnd)}`;
    i = blockEnd;
  }
  return out;
}

function sanitizeStyleText(cssText, { isStylesheet = false, svgId = '' } = {}) {
  const sanitized = sanitizeCssTokens(cssText);
  return isStylesheet ? scopeSvgStylesheet(sanitized, svgId) : sanitized;
}

function parseValidSvgDocument(svg) {
  if (typeof svg !== 'string' || !svg.trim()) return null;
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return null;
  let doc;
  try {
    doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  } catch {
    return null;
  }
  if (doc.querySelector('parsererror') !== null) return null;
  if (doc.documentElement === null || doc.documentElement.localName !== 'svg') return null;
  return doc;
}

function sanitizeHrefAttribute(node, tag, name, rawValue) {
  const trimmed = rawValue.trim();
  if (INTERNAL_HREF_ELEMENTS.has(tag) && SAFE_FRAGMENT_RE.test(trimmed)) {
    node.setAttribute(name, trimmed);
  } else {
    node.removeAttribute(name);
  }
}

function sanitizeNodeAttributes(node, tag) {
  for (const attribute of [...node.attributes]) {
    const name = attribute.name;
    const normalized = name.toLowerCase();
    if (normalized.startsWith('@') || normalized.startsWith('on')) {
      node.removeAttribute(name);
    } else if (normalized === 'href' || normalized === 'xlink:href') {
      sanitizeHrefAttribute(node, tag, name, attribute.value);
    } else if (normalized === 'style' && attribute.value) {
      node.setAttribute(name, sanitizeStyleText(attribute.value));
    }
  }
}

function sanitizeSvgElement(node, svgId) {
  const tag = node.localName.toLowerCase();
  if (STRIP_ELEMENTS.has(tag)) {
    node.remove();
    return;
  }
  if (tag === 'style' && node.textContent) {
    node.textContent = sanitizeStyleText(node.textContent, { isStylesheet: true, svgId });
  }
  sanitizeNodeAttributes(node, tag);
}

export function sanitizeSvg(svg) {
  const doc = parseValidSvgDocument(svg);
  if (!doc) return '';
  const rawSvgId = doc.documentElement.getAttribute?.('id')?.trim() ?? '';
  const svgId = /^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(rawSvgId) ? rawSvgId : '';
  for (const node of doc.querySelectorAll('*')) {
    sanitizeSvgElement(node, svgId);
  }
  return new XMLSerializer().serializeToString(doc.documentElement);
}
