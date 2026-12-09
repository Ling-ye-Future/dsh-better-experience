import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { toMarkdown } from 'mdast-util-to-markdown';
import { gfm } from 'micromark-extension-gfm';
import { codec, failure } from './policy.js';
import { matchFenceStart, skipFencedBlock } from './preview-core.js';
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/gu;
const ZERO_WIDTH_SPACE = '\u200B';

function neutralizeAutolinks(value) {
  return value
    .replace(/\b(https?|ftp):(?=\/\/)/giu, '$1:' + ZERO_WIDTH_SPACE)
    .replace(/\b(www)(?=\.)/giu, '$1' + ZERO_WIDTH_SPACE)
    .replace(/([A-Za-z0-9._%+-])@(?=[A-Za-z0-9-]+\.[A-Za-z])/gu, '$1' + ZERO_WIDTH_SPACE + '@');
}

function cleanInline(value) {
  return String(value ?? '').replace(BIDI, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, '');
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function isAllowedHref(href, linkPort) {
  if (typeof href !== 'string') return null;
  const value = href.trim();
  if (value.length === 0 || value.length > 8192) return null;
  if (value.startsWith('#')) return /^#[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(value) ? value : null;
  return codec.parse(value, linkPort) ? value : null;
}

function markdownTree(root, linkPort) {
  const state = { nodes: 0 };
  const budget = () => { if (++state.nodes > 200_000) throw failure('too_large'); };

  function phrasing(children) {
    const out = [];
    for (const child of children ?? []) {
      for (const node of transform(child)) {
        if (['text', 'emphasis', 'strong', 'inlineCode', 'break', 'delete', 'link'].includes(node.type)) out.push(node);
      }
    }
    return out;
  }

  function blocks(children) {
    const out = [];
    for (const child of children ?? []) {
      for (const node of transform(child)) {
        if (['paragraph', 'heading', 'blockquote', 'list', 'code', 'thematicBreak', 'table'].includes(node.type)) out.push(node);
      }
    }
    return out;
  }

  function transform(node) {
    if (!node || typeof node !== 'object') return [];
    budget();
    switch (node.type) {
      case 'root': return [{ type: 'root', children: blocks(node.children) }];
      case 'paragraph': return [{ type: 'paragraph', children: phrasing(node.children) }];
      case 'heading': {
        const depth = Number.isSafeInteger(node.depth) ? Math.min(6, Math.max(1, node.depth)) : 1;
        const children = phrasing(node.children);
        return children.length ? [{ type: 'heading', depth, children }] : [];
      }
      case 'blockquote': return [{ type: 'blockquote', children: blocks(node.children) }];
      case 'list': {
        const children = [];
        for (const child of node.children ?? []) {
          if (child?.type !== 'listItem') continue;
          for (const item of transform(child)) if (item.type === 'listItem') children.push(item);
        }
        return [{
          type: 'list',
          ordered: node.ordered === true,
          start: Number.isSafeInteger(node.start) && node.start >= 0 && node.start <= 1_000_000 ? node.start : null,
          spread: node.spread === true,
          children,
        }];
      }
      case 'listItem': return [{
        type: 'listItem',
        spread: node.spread === true,
        checked: node.checked === true ? true : node.checked === false ? false : null,
        children: blocks(node.children),
      }];
      case 'thematicBreak': return [{ type: 'thematicBreak' }];
      case 'code': {
        const raw = typeof node.lang === 'string' ? node.lang.trim().toLowerCase() : '';
        const lang = /^[a-z0-9+#._-]{1,32}$/u.test(raw) ? (raw === 'mermaid' ? 'text' : raw) : null;
        return [{ type: 'code', lang, meta: null, value: cleanInline(node.value) }];
      }
      case 'table': {
        const align = Array.isArray(node.align)
          ? node.align.map(value => (value === 'left' || value === 'right' || value === 'center' ? value : null))
          : null;
        const rows = [];
        for (const child of node.children ?? []) {
          if (child?.type !== 'tableRow') continue;
          budget();
          const cells = [];
          for (const cell of child.children ?? []) {
            if (cell?.type !== 'tableCell') continue;
            budget();
            cells.push({ type: 'tableCell', children: phrasing(cell.children) });
          }
          if (cells.length) rows.push({ type: 'tableRow', children: cells });
        }
        // A GFM table needs a header row and a delimiter row; fewer rows would
        // serialize as stray pipes, so short tables degrade to plain text.
        if (rows.length < 2 || align?.length !== rows[0].children.length) {
          return rows.flatMap(row => row.children.map(cell => ({ type: 'paragraph', children: cell.children })));
        }
        return [{ type: 'table', align, children: rows }];
      }
      case 'text': {
        const value = neutralizeAutolinks(cleanInline(node.value));
        return value ? [{ type: 'text', value }] : [];
      }
      case 'inlineCode': return [{ type: 'inlineCode', value: cleanInline(node.value) }];
      case 'emphasis': return [{ type: 'emphasis', children: phrasing(node.children) }];
      case 'strong': return [{ type: 'strong', children: phrasing(node.children) }];
      case 'delete': return [{ type: 'delete', children: phrasing(node.children) }];
      case 'break': return [{ type: 'break' }];
      case 'link': {
        const children = phrasing(node.children);
        const url = isAllowedHref(node.url, linkPort);
        // Anything that is not an authorized remote_file_link or a #anchor keeps
        // its text but loses the link, so the viewer never resolves a resource.
        return url ? [{ type: 'link', url, title: null, children }] : children;
      }
      case 'image':
        // Images are removed outright: their source is a local or remote resource
        // the viewer must never resolve. (HTML keeps the alt text instead.)
        return [];
      case 'linkReference':
      case 'imageReference':
        return node.type === 'linkReference' ? phrasing(node.children) : [];
      case 'html':
      case 'definition':
      case 'footnoteDefinition':
      case 'footnoteReference':
      case 'yaml':
      case 'toml':
        // Raw HTML and frontmatter are dropped wholesale: nothing to execute.
        return [];
      default:
        if (Array.isArray(node.children)) return phrasing(node.children);
        return [];
    }
  }

  const tree = transform(root);
  return tree[0] ?? { type: 'root', children: [] };
}

// A final, parser-independent guard: any `<` that could start a raw HTML tag is
// escaped, except inside fenced blocks and inline code where it is literal text.
function escapeRawHtml(markdown) {
  let chunks = null;
  let chunkStart = 0;
  let index = 0;
  let lineStart = true;
  const length = markdown.length;
  while (index < length) {
    const code = markdown.charCodeAt(index);
    if (lineStart && (code === 0x20 || code === 0x60 || code === 0x7e)) {
      const fence = matchFenceStart(markdown, index, length);
      if (fence) {
        index = skipFencedBlock(markdown, fence, length);
        lineStart = true;
        continue;
      }
    }
    if (code === 0x60) {
      let runEnd = index + 1;
      while (runEnd < length && markdown.charCodeAt(runEnd) === 0x60) runEnd++;
      const run = runEnd - index;
      let search = runEnd;
      let closing = -1;
      while (closing === -1) {
        const found = markdown.indexOf('`', search);
        if (found === -1) break;
        let end = found + 1;
        while (end < length && markdown.charCodeAt(end) === 0x60) end++;
        if (end - found === run) closing = end;
        else search = end;
      }
      index = closing !== -1 ? closing : runEnd;
      lineStart = false;
      continue;
    }
    if (code === 0x3c && index + 1 < length) {
      const next = markdown.charCodeAt(index + 1);
      if ((next >= 0x41 && next <= 0x5a) || (next >= 0x61 && next <= 0x7a) || next === 0x2f || next === 0x21 || next === 0x3f) {
        // Count the backslashes already written: toMarkdown escapes `<` itself, and
        // an odd run means the tag start is already inert. Adding another would
        // leave `\\<`, i.e. an escaped backslash plus a live tag.
        let run = 0;
        while (index - 1 - run >= 0 && markdown.charCodeAt(index - 1 - run) === 0x5c) run++;
        if (run % 2 === 0) {
          if (!chunks) chunks = [];
          chunks.push(markdown.slice(chunkStart, index), '\\<');
          chunkStart = index + 1;
        }
        index += 1;
        lineStart = false;
        continue;
      }
    }
    lineStart = code === 0x0a;
    index += 1;
  }
  if (!chunks) return markdown;
  if (chunkStart < length) chunks.push(markdown.slice(chunkStart));
  return chunks.join('');
}

// YAML frontmatter is metadata, not content: it is removed before parsing so no
// viewer can treat a field as a directive, a banner or an input.
function stripFrontmatter(source) {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(source);
  if (!match) return source;
  const body = match[1];
  if (!/^[A-Za-z0-9_.-]{1,64}[ \t]*:/mu.test(body)) return source;
  return source.slice(match[0].length);
}

export function sanitizeMarkdown(source, linkPort = codec.port) {
  let tree;
  try {
    tree = fromMarkdown(stripFrontmatter(source), { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  } catch {
    throw failure('unsupported');
  }
  const safe = markdownTree(tree, linkPort);
  let text;
  try {
    text = toMarkdown(safe, {
      extensions: [gfmToMarkdown()],
      bullet: '-',
      fence: '`',
      rule: '-',
      emphasis: '*',
      strong: '*',
      listItemIndent: 'one',
      ruleRepetition: 3,
      closeFence: false,
    });
  } catch {
    throw failure('unsupported');
  }
  return escapeRawHtml(text);
}

