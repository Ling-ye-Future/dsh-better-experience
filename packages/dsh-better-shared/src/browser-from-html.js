// Browser-first + Node SSR-safe HTML fragment to HAST converter for KaTeX output.
// Replaces the 198 KB Node `parse5` + `entities` + `property-information` stack
// with native DOM `<template>` in browsers and a strict lightweight tag parser in Node SSR.

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const UNESCAPE_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g;
const BASIC_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
});

function decodeText(raw) {
  if (!raw || raw.indexOf('&') === -1) return raw;
  return raw.replace(UNESCAPE_RE, (full, dec, hex, name) => {
    if (dec) return String.fromCodePoint(Number.parseInt(dec, 10));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return Object.hasOwn(BASIC_ENTITIES, name) ? BASIC_ENTITIES[name] : full;
  });
}

function normalizeAttr(name, value, props) {
  if (name === 'class') {
    props.className = value.trim() ? value.trim().split(/\s+/) : [];
    return;
  }
  props[name] = value;
}

function domNodeToHast(node) {
  if (node.nodeType === 3) {
    return { type: 'text', value: node.nodeValue ?? '' };
  }
  if (node.nodeType !== 1) return null;
  const el = /** @type {Element} */ (node);
  const properties = {};
  const attrs = el.attributes;
  for (let i = 0; i < attrs.length; i += 1) {
    normalizeAttr(attrs[i].name, attrs[i].value, properties);
  }
  const children = [];
  for (let child = el.firstChild; child; child = child.nextSibling) {
    const converted = domNodeToHast(child);
    if (converted) children.push(converted);
  }
  return {
    type: 'element',
    tagName: el.namespaceURI === 'http://www.w3.org/1999/xhtml' ? el.localName : el.tagName,
    properties,
    children,
  };
}

function parseStrictFragmentToHast(html) {
  const root = { type: 'root', children: [] };
  const stack = [root];
  const len = html.length;
  let pos = 0;

  while (pos < len) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) {
      if (pos < len) stack[stack.length - 1].children.push({ type: 'text', value: decodeText(html.slice(pos)) });
      break;
    }
    if (lt > pos) {
      stack[stack.length - 1].children.push({ type: 'text', value: decodeText(html.slice(pos, lt)) });
    }
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      pos = endComment === -1 ? len : endComment + 3;
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      stack[stack.length - 1].children.push({ type: 'text', value: decodeText(html.slice(lt)) });
      break;
    }
    const rawTag = html.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) continue;
    if (rawTag[0] === '/') {
      const closeName = rawTag.slice(1).trim();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName === closeName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const selfClosing = rawTag.endsWith('/');
    const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = body.search(/\s/);
    const tagName = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const attrStr = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1);
    const properties = {};
    if (attrStr) {
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let match;
      while ((match = attrRe.exec(attrStr)) !== null) {
        const attrName = match[1];
        const attrVal = match[2] ?? match[3] ?? match[4] ?? '';
        normalizeAttr(attrName, decodeText(attrVal), properties);
      }
    }
    const el = { type: 'element', tagName, properties, children: [] };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing && !VOID_TAGS.has(tagName.toLowerCase())) {
      stack.push(el);
    }
  }
  return root;
}

/** @type {HTMLTemplateElement | null} */
let cachedTemplate = null;

export function fromHtmlIsomorphic(value, _options) {
  const html = String(value ?? '');
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    if (!cachedTemplate) cachedTemplate = document.createElement('template');
    cachedTemplate.innerHTML = html;
    const children = [];
    for (let child = cachedTemplate.content.firstChild; child; child = child.nextSibling) {
      const converted = domNodeToHast(child);
      if (converted) children.push(converted);
    }
    cachedTemplate.innerHTML = '';
    return { type: 'root', children };
  }
  return parseStrictFragmentToHast(html);
}
