import { parse as parseHtml, serialize as serializeHtml } from 'parse5';
import { codec, failure } from './policy.js';
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/gu;
// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const XHTML = 'http://www.w3.org/1999/xhtml';
const MAX_HTML_NODES = 200_000;
const MAX_HTML_DEPTH = 200;

// Static, non-interactive elements only. Everything else is either unwrapped
// (plain unknown wrappers) or dropped with its content (see DROP_HTML).
const KEEP_HTML = new Set([
  'html', 'head', 'body', 'title', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'div', 'span', 'br', 'hr', 'wbr', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'kbd', 'samp', 'var', 'em', 'strong', 'b', 'i', 'u', 's',
  'del', 'ins', 'sub', 'sup', 'small', 'mark', 'abbr', 'cite', 'q', 'dfn', 'time',
  'a', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'details', 'summary', 'figure', 'figcaption', 'address', 'article', 'section',
  'aside', 'header', 'footer', 'main', 'nav',
]);

// Elements whose subtree must never be copied, because the content itself is
// active, references a resource, or would be re-parsed as markup.
const DROP_HTML = new Set([
  'script', 'style', 'noscript', 'noembed', 'noframes', 'template', 'iframe', 'frame', 'frameset',
  'object', 'embed', 'applet', 'param', 'svg', 'math', 'canvas', 'img', 'picture', 'source', 'track',
  'audio', 'video', 'map', 'area', 'form', 'input', 'button', 'select', 'option', 'optgroup',
  'textarea', 'label', 'fieldset', 'legend', 'datalist', 'output', 'progress', 'meter', 'dialog',
  'base', 'link', 'meta', 'title', 'marquee', 'blink', 'portal', 'xmp', 'plaintext', 'listing',
  'slot', 'shadow', 'keygen', 'menuitem',
]);

const GLOBAL_ATTRS = new Set(['id', 'title', 'lang', 'dir', 'class']);
const TAG_ATTRS = {
  a: new Set(['href', 'title']),
  ol: new Set(['start', 'type', 'reversed']),
  li: new Set(['value']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  td: new Set(['colspan', 'rowspan']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  time: new Set(['datetime']),
  del: new Set(['datetime']),
  ins: new Set(['datetime']),
  details: new Set(['open']),
  code: new Set(['class']),
  pre: new Set(['class']),
};

const CSP = "default-src 'none'; img-src 'none'; media-src 'none'; font-src 'none'; script-src 'none'; " +
  "style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'; " +
  "frame-src 'none'; object-src 'none'; worker-src 'none'";

// Fixed, self-contained CSS: no url(), no @import, nothing fetched.
const CSS = `
:root { color-scheme: light dark; }
body { margin: 0; padding: 16px 20px 32px; font: 15px/1.65 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: #1b1f24; background: #ffffff; overflow-wrap: anywhere; }
h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 0.5em; }
p, ul, ol, dl, blockquote, pre, table, figure { margin: 0 0 1em; }
ul, ol { padding-left: 1.4em; }
a { color: #0b63ce; }
blockquote { padding-left: 0.85em; border-left: 3px solid #d5d9df; color: #555b63; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
code { background: #f2f4f7; border-radius: 4px; padding: 0.1em 0.32em; font-size: 0.92em; }
pre { background: #f2f4f7; border-radius: 6px; padding: 10px 12px; overflow-x: auto; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; }
th, td { border: 1px solid #d5d9df; padding: 4px 8px; text-align: left; vertical-align: top; }
th { background: #f2f4f7; }
hr { border: 0; border-top: 1px solid #d5d9df; margin: 1.4em 0; }
img { display: none; }
@media (prefers-color-scheme: dark) {
  body { color: #e6e8eb; background: #16181c; }
  a { color: #6aa9ff; }
  blockquote { border-left-color: #3a4048; color: #a8b0b8; }
  code, pre, th { background: #22262c; }
  th, td { border-color: #3a4048; }
}
`.trim();

function htmlText(value) {
  return String(value ?? '').replace(BIDI, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, '');
}

function element(tagName, attrs, childNodes) {
  const node = { nodeName: tagName, tagName, attrs, namespaceURI: XHTML, childNodes, parentNode: null };
  for (const child of childNodes) child.parentNode = node;
  return node;
}

function textNode(value) {
  return { nodeName: '#text', value, parentNode: null };
}

function attr(name, value) {
  return { name, value, namespace: undefined, prefix: undefined };
}

function sanitizeHrefValue(raw, linkPort) {
  if (typeof raw !== 'string') return null;
  const value = htmlText(raw).trim();
  if (value.length === 0 || value.length > 8192) return null;
  if (value.startsWith('#')) return /^#[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(value) ? value : null;
  return codec.parse(value, linkPort) ? value : null;
}

function htmlAttributes(node, linkPort) {
  const tag = node.tagName;
  const allowed = TAG_ATTRS[tag];
  const out = [];
  let href = null;
  for (const item of node.attrs ?? []) {
    const name = String(item.name ?? '').toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,31}$/u.test(name)) continue;
    if (name.startsWith('on') || name === 'style' || name === 'srcdoc' || name === 'srcset') continue;
    const perTag = allowed ? allowed.has(name) : false;
    if (!GLOBAL_ATTRS.has(name) && !perTag) continue;
    const value = htmlText(item.value);
    switch (name) {
      case 'id':
        if (/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(value)) out.push(attr('id', value));
        break;
      case 'title': {
        const clean = value.slice(0, 512);
        if (!/[<>\uFF1C\uFF1E]/u.test(clean)) out.push(attr('title', clean));
        break;
      }
      case 'lang':
        if (/^[A-Za-z0-9-]{1,35}$/u.test(value)) out.push(attr('lang', value));
        break;
      case 'dir':
        if (value === 'ltr' || value === 'rtl' || value === 'auto') out.push(attr('dir', value));
        break;
      case 'class': {
        const tokens = value.split(/\s+/u).filter(token => /^(?:language-)?[A-Za-z0-9+#._-]{1,40}$/u.test(token));
        if (tokens.length && tokens.length <= 8) out.push(attr('class', tokens.join(' ')));
        break;
      }
      case 'colspan':
      case 'rowspan':
      case 'span': {
        if (/^[0-9]{1,4}$/u.test(value) && Number(value) >= 1 && Number(value) <= 1000) out.push(attr(name, String(Number(value))));
        break;
      }
      case 'start':
        if (/^-?[0-9]{1,7}$/u.test(value)) out.push(attr('start', String(Number(value))));
        break;
      case 'value':
        if (/^-?[0-9]{1,7}$/u.test(value)) out.push(attr('value', String(Number(value))));
        break;
      case 'type':
        if (tag === 'ol' && /^[1aAiI]$/u.test(value)) out.push(attr('type', value));
        break;
      case 'scope':
        if (['row', 'col', 'rowgroup', 'colgroup'].includes(value)) out.push(attr('scope', value));
        break;
      case 'reversed':
      case 'open':
        out.push(attr(name, ''));
        break;
      case 'datetime':
        if (/^[A-Za-z0-9:.+ -]{1,64}$/u.test(value)) out.push(attr('datetime', value));
        break;
      case 'href':
        href = sanitizeHrefValue(value, linkPort);
        break;
      default:
        break;
    }
  }
  if (tag === 'a') {
    if (!href) return { attrs: [], blocked: true };
    out.push(attr('href', href));
    out.push(attr('target', '_blank'));
    out.push(attr('rel', 'noopener noreferrer'));
  }
  return { attrs: out, blocked: false };
}

export function sanitizeHtml(source, linkPort = codec.port) {
  let document;
  try {
    document = parseHtml(source, { scriptingEnabled: false });
  } catch {
    throw failure('unsupported');
  }
  const state = { nodes: 0 };

  function childOf(node, name) {
    for (const child of node?.childNodes ?? []) if (child.tagName === name || child.nodeName === name) return child;
    return null;
  }

  const htmlElement = childOf(document, 'html');
  const body = childOf(htmlElement, 'body');
  const head = childOf(htmlElement, 'head');
  const titleElement = childOf(head, 'title');
  let title = '';
  if (titleElement) {
    let raw = '';
    for (const child of titleElement.childNodes ?? []) if (child.nodeName === '#text') raw += child.value;
    title = htmlText(raw).replace(/\s+/gu, ' ').trim().slice(0, 200);
  }

  function children(nodes, depth) {
    if (depth > MAX_HTML_DEPTH) throw failure('too_large');
    const out = [];
    for (const node of nodes ?? []) {
      if (++state.nodes > MAX_HTML_NODES) throw failure('too_large');
      const value = serializeNode(node, depth);
      for (const item of value) out.push(item);
    }
    return out;
  }

  function serializeNode(node, depth) {
    if (node.nodeName === '#text') {
      const value = htmlText(node.value);
      return value ? [textNode(value)] : [];
    }
    if (node.nodeName === '#comment' || node.nodeName === '#documentType' || node.nodeName === '#document') return [];
    if (!node.tagName) return [];
    const tag = String(node.tagName).toLowerCase();
    if (tag === 'img') {
      // Images never load: only their alternative text survives.
      let alt = '';
      for (const item of node.attrs ?? []) if (String(item.name).toLowerCase() === 'alt') alt = htmlText(item.value).trim();
      return alt ? [textNode('[' + alt + ']')] : [];
    }
    if (DROP_HTML.has(tag)) return [];
    if (!KEEP_HTML.has(tag)) return children(node.childNodes, depth + 1);
    const { attrs, blocked } = htmlAttributes(node, linkPort);
    const inner = children(node.childNodes, depth + 1);
    if (blocked) return inner;
    return [element(tag, attrs, inner)];
  }

  const bodyChildren = body ? children(body.childNodes, 1) : [];
  const headChildren = [
    element('meta', [attr('charset', 'utf-8')], []),
    element('meta', [attr('name', 'viewport'), attr('content', 'width=device-width, initial-scale=1')], []),
    element('meta', [attr('name', 'referrer'), attr('content', 'no-referrer')], []),
    element('meta', [attr('http-equiv', 'Content-Security-Policy'), attr('content', CSP)], []),
    element('title', [], [textNode(title || 'Preview')]),
    element('style', [], [textNode(CSS)]),
  ];
  const html = element('html', [attr('lang', 'zh-CN')], [
    element('head', [], headChildren),
    element('body', [], bodyChildren),
  ]);
  const documentNode = { nodeName: '#document', mode: 'no-quirks', childNodes: [html], parentNode: null };
  html.parentNode = documentNode;
  let output;
  try {
    output = serializeHtml(documentNode);
  } catch {
    throw failure('unsupported');
  }
  if (!/^<!doctype html>/iu.test(output)) output = '<!doctype html>' + output;
  return output;
}

