// Preview format gate: decide what a remote path may be previewed as, then make
// the local staged copy passive before Better Sidebar opens it.
//
// The native viewers are never trusted with attacker-controlled bytes:
//   * Markdown is parsed to mdast and re-serialized; raw HTML, images, embedded
//     resources and every link that is not an authorized remote_file_link or a
//     plain in-page `#anchor` are removed.
//   * HTML is rebuilt from the static element allow list on a fresh document;
//     scripts, event handlers, SVG/iframe/form/base/style, external references
//     and non-authorized links never reach the output, and a restrictive CSP meta
//     is added. Input is decoded as UTF-8 (fatal) and every value is re-escaped by
//     the serializer, so parser-encoding tricks cannot smuggle markup through.
//   * Text/code must be valid UTF-8 without NUL; images and PDF must carry their
//     magic bytes; OOXML is enumerated lazily with byte budgets, path/duplicate
//     checks, DTD-free XML parsing, and refuses macros, OLE payloads and every
//     external relationship.
import { randomUUID } from 'node:crypto';
import { chmod, lstat, open, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { toMarkdown } from 'mdast-util-to-markdown';
import { gfm } from 'micromark-extension-gfm';
import { parse as parseHtml, serialize as serializeHtml } from 'parse5';
import * as saxesModule from 'saxes';
import yauzlModule from 'yauzl';
import { codec, errorStatus, failure, pathUnder, remoteTarget as isValidRemoteTarget } from './policy.js';

// A failure raised by this module (as opposed to a host error such as ENOENT).
const isFailure = error => typeof error?.code === 'string' && Object.hasOwn(errorStatus, error.code);

const MiB = 1024 * 1024;
const TEXT_LIMIT = 2 * MiB;
const DOCUMENT_LIMIT = 24 * MiB;

const LIMITS = Object.freeze({
  markdown: TEXT_LIMIT,
  html: TEXT_LIMIT,
  text: TEXT_LIMIT,
  image: DOCUMENT_LIMIT,
  pdf: DOCUMENT_LIMIT,
  ooxml: DOCUMENT_LIMIT,
});

const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
const OOXML_EXT = ['.docx', '.pptx', '.xlsx'];
const MARKDOWN_EXT = ['.md', '.markdown', '.mdown', '.mkd', '.mkdn'];
const HTML_EXT = ['.html', '.htm'];
const TEXT_EXT = [
  '.txt', '.text', '.log', '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml',
  '.ini', '.cfg', '.conf', '.properties', '.xml', '.ics', '.vcf',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte',
  '.css', '.scss', '.sass', '.less', '.styl',
  '.py', '.pyi', '.rb', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.m', '.mm',
  '.java', '.kt', '.kts', '.scala', '.groovy', '.gradle', '.swift', '.cs', '.fs', '.fsx', '.vb',
  '.php', '.pl', '.pm', '.lua', '.r', '.jl', '.ex', '.exs', '.erl', '.hrl', '.hs', '.lhs',
  '.clj', '.cljs', '.edn', '.dart', '.nim', '.zig', '.v', '.sv', '.vhd', '.vhdl', '.asm', '.s',
  '.sql', '.proto', '.graphql', '.gql', '.tf', '.hcl', '.mk', '.make', '.cmake',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
  '.tex', '.sty', '.cls', '.bib', '.diff', '.patch', '.rst', '.adoc', '.org',
];

// Known containers and raw binaries: never decode, never hand to a viewer.
const BINARY_EXT = new Set([
  '.zip', '.rar', '.7z', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.tar', '.cab', '.lz', '.lzma',
  '.exe', '.dll', '.so', '.dylib', '.msi', '.bin', '.iso', '.dmg', '.img', '.com', '.scr',
  '.pyc', '.pyo', '.class', '.jar', '.war', '.ear', '.apk', '.ipa', '.deb', '.rpm', '.appimage',
  '.doc', '.xls', '.ppt', '.docm', '.xlsm', '.pptm', '.dotx', '.dotm', '.xltx', '.xltm', '.potx',
  '.odt', '.ods', '.odp', '.rtf', '.pages', '.numbers', '.key',
  '.mdb', '.accdb', '.sqlite', '.sqlite3', '.db', '.dbf', '.pkl', '.pickle',
  '.npy', '.npz', '.pt', '.pth', '.onnx', '.h5', '.hdf5', '.parquet', '.avro', '.orc', '.feather',
  '.mp3', '.mp4', '.m4a', '.m4v', '.aac', '.wav', '.flac', '.ogg', '.oga', '.opus', '.wma', '.aiff',
  '.avi', '.mkv', '.mov', '.webm', '.wmv', '.flv', '.mpeg', '.mpg', '.3gp',
  '.ttf', '.otf', '.woff', '.woff2', '.eot', '.ico', '.icns',
  '.psd', '.ai', '.eps', '.indd', '.sketch', '.xd', '.fig', '.blend', '.fbx', '.max', '.c4d',
  '.dwg', '.dxf', '.stl', '.step', '.stp',
]);

const EXT_KIND = new Map();
for (const ext of MARKDOWN_EXT) EXT_KIND.set(ext, 'markdown');
for (const ext of HTML_EXT) EXT_KIND.set(ext, 'html');
for (const ext of TEXT_EXT) EXT_KIND.set(ext, 'text');
for (const ext of IMAGE_EXT) EXT_KIND.set(ext, 'image');
for (const ext of OOXML_EXT) EXT_KIND.set(ext, 'ooxml');
EXT_KIND.set('.pdf', 'pdf');

const KINDS = new Set(Object.keys(LIMITS));

// `.svg` is deliberately absent from every list: it is text, but it can carry
// script and external references, so it is refused instead of guessed at.
const UNSUPPORTED_EXT = new Set(['.svg', '.svgz', '.mml', '.hta', '.xhtml', '.shtml', '.mhtml', '.mht']);

const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/gu;
const MAX_PATH = 4096;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function extensionOf(path) {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** Classify a remote path into the preview pipeline, or throw a coded failure. */
export function classifyPreview(remotePath) {
  if (typeof remotePath !== 'string' || remotePath.length === 0 || remotePath.length > MAX_PATH || CONTROL.test(remotePath)) {
    throw failure('invalid');
  }
  const ext = extensionOf(remotePath);
  const kind = EXT_KIND.get(ext);
  if (kind) return Object.freeze({ ext, kind, maxBytes: LIMITS[kind] });
  if (BINARY_EXT.has(ext)) throw failure('binary');
  if (UNSUPPORTED_EXT.has(ext)) throw failure('unsupported');
  throw failure('unsupported');
}

function normalizeFormat(target, format, linkPort) {
  if (!Number.isSafeInteger(linkPort) || linkPort < 1024 || linkPort > 65535) throw failure('invalid');
  let kind;
  let declared;
  if (typeof format === 'string') {
    kind = format;
  } else if (format && typeof format === 'object' && !Array.isArray(format)) {
    kind = format.kind;
    declared = format.ext;
  } else {
    throw failure('invalid');
  }
  if (typeof kind !== 'string' || !KINDS.has(kind)) throw failure('invalid');
  if (declared !== undefined && declared !== null) {
    if (typeof declared !== 'string' || declared.length > 16) throw failure('invalid');
    declared = declared.toLowerCase();
    if (declared !== '' && !declared.startsWith('.')) throw failure('invalid');
  }
  const actual = extensionOf(target);
  if (declared && actual && declared !== actual) throw failure('invalid');
  const ext = actual || declared || '';
  if (ext) {
    const expected = EXT_KIND.get(ext);
    if (expected !== kind) throw failure('invalid');
  }
  return { kind, ext, maxBytes: LIMITS[kind] };
}

/** Verify (and for Markdown/HTML rewrite) the staged local file in place. */
export async function preparePreviewFile(target, format, linkPort = codec.port, options = {}) {
  if (typeof target !== 'string' || target.length === 0 || target.length > 32768 || CONTROL.test(target)) throw failure('invalid');
  const richViewerActive = options?.richViewerActive === true;
  const remoteCtx = options?.remoteTarget ?? (options?.alias && options?.root && (options?.remotePath || options?.path)
    ? { alias: options.alias, root: options.root, path: options.remotePath ?? options.path }
    : null);
  const spec = normalizeFormat(target, format, linkPort);
  const info = await lstat(target).catch(() => { throw failure('not_found'); });
  if (!info.isFile() || info.isSymbolicLink()) throw failure('invalid');
  if (info.size === 0) {
    if (spec.kind === 'markdown' || spec.kind === 'html' || spec.kind === 'text') return;
    throw failure('binary');
  }
  if (info.size > spec.maxBytes) throw failure('too_large');
  if (spec.kind === 'image') {
    await verifyImageFile(target, spec.ext, spec.maxBytes);
    return;
  }
  if (spec.kind === 'pdf') {
    await verifyPdfFile(target, spec.maxBytes);
    return;
  }
  if (spec.kind === 'ooxml') {
    await verifyOoxmlFile(target, spec.ext, spec.maxBytes);
    return;
  }
  const bytes = await readBounded(target, spec.maxBytes);
  if (bytes.length > spec.maxBytes) throw failure('too_large');
  const mode = info.mode & 0o777;

  let output;
  switch (spec.kind) {
    case 'markdown':
      if (richViewerActive) {
        const rawText = decodeRichMarkdown(bytes);
        const richText = rewriteRichMarkdownLinks(rawText, linkPort, remoteCtx);
        if (richText === rawText) return;
        output = Buffer.from(richText, 'utf8');
      } else {
        output = Buffer.from(sanitizeMarkdown(decodeText(bytes), linkPort), 'utf8');
      }
      break;
    case 'html':
      if (richViewerActive) {
        decodeText(bytes);
        return;
      }
      output = Buffer.from(sanitizeHtml(decodeText(bytes), linkPort), 'utf8');
      break;
    case 'text':
      decodeText(bytes);
      return;
    default:
      throw failure('unsupported');
  }
  if (output.length > spec.maxBytes) throw failure('too_large');
  await replaceFile(target, output, mode);
  const after = await lstat(target);
  if (!after.isFile() || after.size !== output.length || after.size > spec.maxBytes) throw failure('invalid');
}

async function readSlice(handle, position, length) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

async function readBounded(file, limit) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw failure('invalid');
    if (info.size > limit) throw failure('too_large');
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== buffer.length) throw failure('invalid');
    return buffer;
  } finally {
    await handle.close();
  }
}

// Write next to the target so the replacement is atomic, never partially visible.
async function replaceFile(target, data, mode) {
  const dir = dirname(target);
  const temp = join(dir, '.' + basename(target) + '.dsh-preview-' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o600 });
    if (mode) await chmod(temp, mode).catch(() => {});
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw isFailure(error) ? error : failure('unavailable');
  }
}

function decodeText(bytes) {
  let text;
  try { text = utf8.decode(bytes); } catch { throw failure('binary'); }
  if (text.includes('\u0000')) throw failure('binary');
  return text;
}

function decodeRichMarkdown(bytes) {
  const text = decodeText(bytes);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw failure('binary');
  return text;
}

function resolveRelativeRemotePath(baseDir, relHref) {
  if (typeof relHref !== 'string') return null;
  const trimmed = relHref.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('\\')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) return null;
  const cleanHref = trimmed.split(/[?#]/u)[0];
  if (!cleanHref) return null;
  let decoded;
  try { decoded = decodeURIComponent(cleanHref); } catch { decoded = cleanHref; }
  if (decoded.includes('\\') || CONTROL.test(decoded)) return null;
  const stack = baseDir === '/' ? [] : baseDir.slice(1).split('/');
  for (const part of decoded.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return '/' + stack.join('/');
}

// Zero-allocation CommonMark fence detector at `index` (must be at line start).
function matchFenceStart(markdown, index, length) {
  let p = index;
  const maxSpace = index + 3 < length ? index + 3 : length;
  while (p < maxSpace && markdown.charCodeAt(p) === 0x20) p++;
  if (p + 2 >= length) return null;
  const ch = markdown.charCodeAt(p);
  if (ch !== 0x60 && ch !== 0x7e) return null;
  if (markdown.charCodeAt(p + 1) !== ch || markdown.charCodeAt(p + 2) !== ch) return null;
  let end = p + 3;
  while (end < length && markdown.charCodeAt(end) === ch) end++;
  const lineEnd = markdown.indexOf('\n', end);
  const infoEnd = lineEnd === -1
    ? length
    : (lineEnd > end && markdown.charCodeAt(lineEnd - 1) === 0x0d ? lineEnd - 1 : lineEnd);
  return {
    markerChar: ch,
    markerLen: end - p,
    infoStart: end,
    infoEnd,
    nextLine: lineEnd === -1 ? length : lineEnd + 1,
  };
}

function isFenceClose(markdown, start, end, markerChar, markerLen) {
  let p = start;
  const maxSpace = start + 3 < end ? start + 3 : end;
  while (p < maxSpace && markdown.charCodeAt(p) === 0x20) p++;
  let count = 0;
  while (p < end && markdown.charCodeAt(p) === markerChar) {
    p++;
    count++;
  }
  if (count < markerLen) return false;
  while (p < end) {
    const c = markdown.charCodeAt(p);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0d) return false;
    p++;
  }
  return true;
}

function skipFencedBlock(markdown, fence, length) {
  let cursor = fence.nextLine;
  while (cursor < length) {
    const nl = markdown.indexOf('\n', cursor);
    const lineEnd = nl === -1 ? length : nl;
    const closed = isFenceClose(markdown, cursor, lineEnd, fence.markerChar, fence.markerLen);
    cursor = nl === -1 ? length : nl + 1;
    if (closed) break;
  }
  return cursor;
}

/**
 * Rewrite relative file links into authorized loopback links when rich viewer is active,
 * preserving YAML frontmatter, Mermaid fences, HTML slide comments, and clean URLs.
 */
export function rewriteRichMarkdownLinks(markdown, linkPort = codec.port, remoteCtx = null) {
  if (!remoteCtx || !isValidRemoteTarget(remoteCtx.alias, remoteCtx.root) ||
      !isValidRemoteTarget(remoteCtx.alias, remoteCtx.path) || !pathUnder(remoteCtx.root, remoteCtx.path)) {
    return markdown;
  }
  const slash = remoteCtx.path.lastIndexOf('/');
  const baseDir = slash <= 0 ? '/' : remoteCtx.path.slice(0, slash);
  let chunks = null;
  let chunkStart = 0;
  let index = 0;
  const length = markdown.length;

  // Preserve leading YAML frontmatter untouched.
  if (length >= 4 && (markdown.charCodeAt(0) === 0x2d || markdown.charCodeAt(0) === 0xfeff)) {
    const fm = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(markdown);
    if (fm) index = fm[0].length;
  }

  let lineStart = true;
  while (index < length) {
    const code = markdown.charCodeAt(index);
    if (lineStart && (code === 0x20 || code === 0x60 || code === 0x7e)) {
      const fence = matchFenceStart(markdown, index, length);
      if (fence && !markdown.slice(fence.infoStart, fence.infoEnd).trim().startsWith('carousel')) {
        index = skipFencedBlock(markdown, fence, length);
        lineStart = true;
        continue;
      }
    }
    if (code === 0x60) {
      let runEnd = index + 1;
      while (runEnd < length && markdown.charCodeAt(runEnd) === 0x60) runEnd++;
      const run = runEnd - index;
      if (lineStart && run >= 4) {
        index = runEnd;
        lineStart = false;
        continue;
      }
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
    if (code === 0x3c && markdown.startsWith('<!--', index)) {
      const commentEnd = markdown.indexOf('-->', index + 4);
      const endPos = commentEnd === -1 ? length : commentEnd + 3;
      index = endPos;
      lineStart = endPos > 0 && markdown.charCodeAt(endPos - 1) === 0x0a;
      continue;
    }
    if (code === 0x5b && (index === 0 || (markdown.charCodeAt(index - 1) !== 0x21 && markdown.charCodeAt(index - 1) !== 0x5c))) {
      let labelEnd = index + 1;
      let depth = 1;
      while (labelEnd < length && depth > 0) {
        const c = markdown.charCodeAt(labelEnd);
        if (c === 0x0a) { depth = -1; break; }
        if (c === 0x5c) { labelEnd += 2; continue; }
        if (c === 0x5b) depth++;
        else if (c === 0x5d) depth--;
        labelEnd++;
      }
      if (depth === 0 && labelEnd < length && markdown.charCodeAt(labelEnd) === 0x28) {
        let destCursor = labelEnd + 1;
        let parenDepth = 1;
        while (destCursor < length && parenDepth > 0) {
          const c = markdown.charCodeAt(destCursor);
          if (c === 0x0a || c === 0x0d) { parenDepth = -1; break; }
          if (c === 0x5c) { destCursor += 2; continue; }
          if (c === 0x28) parenDepth++;
          else if (c === 0x29) parenDepth--;
          destCursor++;
        }
        if (parenDepth === 0) {
          const inner = markdown.slice(labelEnd + 1, destCursor - 1).trim();
          let rawUrl = inner;
          let titleSuffix = '';
          if (inner.startsWith('<')) {
            const gt = inner.indexOf('>');
            if (gt > 0) {
              rawUrl = inner.slice(1, gt);
              titleSuffix = inner.slice(gt + 1);
            }
          } else {
            const spaceMatch = /^(\S+)(\s+[\s\S]+)$/u.exec(inner);
            if (spaceMatch) {
              rawUrl = spaceMatch[1];
              titleSuffix = spaceMatch[2];
            }
          }
          const resolved = resolveRelativeRemotePath(baseDir, rawUrl);
          if (resolved && pathUnder(remoteCtx.root, resolved) && isValidRemoteTarget(remoteCtx.alias, resolved)) {
            const formatted = codec.format({ alias: remoteCtx.alias, path: resolved }, linkPort);
            if (formatted) {
              if (!chunks) chunks = [];
              chunks.push(markdown.slice(chunkStart, labelEnd), '(', formatted, titleSuffix, ')');
              chunkStart = destCursor;
              index = destCursor;
              lineStart = false;
              continue;
            }
          }
        }
      }
    }
    lineStart = code === 0x0a;
    index += 1;
  }
  if (!chunks) return markdown;
  if (chunkStart < length) chunks.push(markdown.slice(chunkStart));
  return chunks.join('');
}

// A viewer that re-parses our Markdown may turn bare URLs and e-mail addresses
// into live links (GFM autolink literals), which would resolve resources we never
// approved. A zero-width space inside the trigger sequence keeps the text visible
// while making the pattern unrecognizable to that second parser. It is applied to
// prose only: links we kept, inline code and fenced code are untouched.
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

// ---------------------------------------------------------------------------
// Images and PDF
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF_EOF_MARKER = Buffer.from('%%EOF', 'latin1');
const PDF_HEADER_BYTES = 1024;
const PDF_TRAILER_BYTES = 4096;

function verifyImage(ext, bytes) {
  const head = bytes.subarray(0, 12);
  const ascii = head.toString('latin1');
  const ok = ext === '.png' ? head.length >= 8 && head.subarray(0, 8).equals(PNG_SIGNATURE)
    : ext === '.jpg' || ext === '.jpeg' ? head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
      : ext === '.gif' ? ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')
        : ext === '.webp' ? ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP'
          : false;
  if (!ok) throw failure('binary');
}

async function verifyImageFile(file, ext, limit) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw failure('invalid');
    if (info.size === 0) throw failure('binary');
    if (info.size > limit) throw failure('too_large');
    const head = await readSlice(handle, 0, Math.min(info.size, 16));
    verifyImage(ext, head);
  } finally {
    await handle.close();
  }
}

async function verifyPdfFile(file, limit) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw failure('invalid');
    if (info.size < 8) throw failure('binary');
    if (info.size > limit) throw failure('too_large');
    const headLen = Math.min(info.size, PDF_HEADER_BYTES);
    const head = await readSlice(handle, 0, headLen);
    if (head.length < 8 || !/^%PDF-[12]\.[0-9]/u.test(head.subarray(0, 9).toString('latin1'))) {
      throw failure('binary');
    }
    // A real PDF always terminates an update with %%EOF near the end of the file;
    // reading only the trailing slice avoids buffering up to 24 MiB into RAM.
    const tail = info.size <= headLen
      ? head
      : await readSlice(handle, Math.max(0, info.size - PDF_TRAILER_BYTES), Math.min(info.size, PDF_TRAILER_BYTES));
    if (tail.indexOf(PDF_EOF_MARKER) === -1) throw failure('binary');
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// OOXML
// ---------------------------------------------------------------------------

const ZIP_LOCAL = 0x04034b50;
const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const OOXML = Object.freeze({
  '.docx': { main: 'word/document.xml', root: 'document', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml' },
  '.pptx': { main: 'ppt/presentation.xml', root: 'presentation', type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml' },
  '.xlsx': { main: 'xl/workbook.xml', root: 'workbook', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml' },
});
const MAX_ENTRIES = 4096;
const MAX_ENTRY_BYTES = 24 * MiB;
const MAX_TOTAL_BYTES = 96 * MiB;
const MAX_XML_PARSE = 8 * MiB;
const FORBIDDEN_PART = /(?:vbaproject|activex|oleobject|embeddings\/|customui|externallink|externalreferences|connections|querytable|macrosheet|attachedtoolbar|webextension|slideshow\/comment)/iu;

const yauzl = yauzlModule?.default ?? yauzlModule;
const SaxesParser = saxesModule.SaxesParser ?? saxesModule.default?.SaxesParser;

function checkZipName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 512) throw failure('invalid');
  if (CONTROL.test(name)) throw failure('invalid');
  // yauzl rewrites backslashes to slashes before this runs, so a DOS-style
  // separator can only arrive here from a non-standard reader; refuse both.
  if (name.includes('\\')) throw failure('invalid');
  if (name.startsWith('/') || /^[A-Za-z]:/u.test(name)) throw failure('invalid');
  if (name.endsWith('/')) {
    // Directory record: still must not traverse.
    if (name.slice(0, -1).split('/').some(part => part === '' || part === '.' || part === '..')) throw failure('invalid');
    return;
  }
  const parts = name.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw failure('invalid');
}

function openZipFile(filePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, autoClose: false }, (error, zip) => {
      if (error) reject(failure('invalid'));
      else resolve(zip);
    });
  });
}

function closeZip(zip) {
  if (!zip || !zip.isOpen) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    zip.once('close', finish);
    try { zip.close(); } catch { finish(); }
    if (!zip.isOpen) finish();
  });
}

function nextEntry(zip) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      zip.removeListener('entry', onEntry);
      zip.removeListener('end', onEnd);
      zip.removeListener('error', onError);
    };
    const onEntry = entry => { cleanup(); resolve(entry); };
    const onEnd = () => { cleanup(); resolve(null); };
    const onError = () => { cleanup(); reject(failure('invalid')); };
    zip.once('entry', onEntry);
    zip.once('end', onEnd);
    zip.once('error', onError);
    zip.readEntry();
  });
}

async function readEntry(zip, entry, limit, keep) {
  const stream = await new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, result) => (error ? reject(failure('invalid')) : resolve(result)));
  });
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > limit) {
      stream.destroy();
      throw failure('too_large');
    }
    if (keep) chunks.push(chunk);
  }
  if (entry.uncompressedSize >= 0 && total !== entry.uncompressedSize) throw failure('invalid');
  return keep ? Buffer.concat(chunks) : Buffer.alloc(0);
}

function decodeXml(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw failure('invalid');
  }
}

// Parse one XML part with a DTD-free, entity-free parser. Refuses DOCTYPE,
// entity declarations and xml-stylesheet processing instructions outright, so
// no part can expand entities or pull in a stylesheet.
function scanXml(buffer, visit) {
  const text = decodeXml(buffer);
  if (/<!doctype/iu.test(text) || /<!entity/iu.test(text)) throw failure('invalid');
  const parser = new SaxesParser({ xmlns: true });
  let problem = false;
  parser.on('error', () => { problem = true; });
  parser.on('doctype', () => { problem = true; });
  parser.on('processinginstruction', instruction => {
    if (/^xml-stylesheet$/iu.test(instruction.target ?? '')) problem = true;
  });
  if (visit) {
    parser.on('opentag', node => { if (!problem) visit(node); });
  }
  try {
    parser.write(text).close();
  } catch (error) {
    // A deliberate refusal raised from a saxes handler must keep its own code.
    throw isFailure(error) ? error : failure('invalid');
  }
  if (problem) throw failure('invalid');
  return parser;
}

async function verifyOoxmlFile(file, ext, limit) {
  const spec = OOXML[ext];
  if (!spec) throw failure('unsupported');
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw failure('invalid');
    if (info.size < 4) throw failure('binary');
    if (info.size > limit) throw failure('too_large');
    const head = await readSlice(handle, 0, 4);
    if (head.length < 4 || head.readUInt32LE(0) !== ZIP_LOCAL) throw failure('binary');
  } finally {
    await handle.close();
  }
  const zip = await openZipFile(file);
  const names = new Set();
  const seen = new Set();
  const parts = new Map();
  let total = 0;
  let count = 0;
  try {
    for (;;) {
      const entry = await nextEntry(zip);
      if (!entry) break;
      if (++count > MAX_ENTRIES) throw failure('too_large');
      const name = entry.fileName;
      checkZipName(name);
      if (entry.fileNameRaw && Buffer.from(entry.fileNameRaw).includes(0x5c)) throw failure('invalid');
      if (name.endsWith('/')) continue;
      const lowered = name.toLowerCase();
      if (seen.has(name) || seen.has(lowered)) throw failure('invalid');
      seen.add(name);
      seen.add(lowered);
      names.add(name);
      if (FORBIDDEN_PART.test(name)) throw failure('unsupported');
      const size = entry.uncompressedSize;
      if (!Number.isSafeInteger(size) || size < 0) throw failure('invalid');
      if (size > MAX_ENTRY_BYTES) throw failure('too_large');
      total += size;
      if (total > MAX_TOTAL_BYTES) throw failure('too_large');
      const compressed = entry.compressedSize;
      if (size >= MiB && compressed >= 0 && compressed < Math.floor(size / 200)) throw failure('too_large');

      if (name === '[Content_Types].xml') {
        if (size > MiB) throw failure('too_large');
        parts.set(name, await readEntry(zip, entry, MiB, true));
      } else if (lowered.endsWith('.rels')) {
        if (size > 2 * MiB) throw failure('too_large');
        parts.set(name, await readEntry(zip, entry, 2 * MiB, true));
      } else if (name === spec.main) {
        parts.set(name, await readEntry(zip, entry, MAX_ENTRY_BYTES, true));
      } else if (lowered.endsWith('.bin')) {
        // Macro/embedded payloads inside OOXML are OLE compound files.
        if (size > MiB) throw failure('unsupported');
        const head = await readEntry(zip, entry, MiB, true);
        if (head.length >= 8 && head.subarray(0, 8).equals(OLE_SIGNATURE)) throw failure('unsupported');
      }
    }
  } finally {
    await closeZip(zip);
  }

  const types = parts.get('[Content_Types].xml');
  if (!types) throw failure('invalid');
  if (!names.has(spec.main)) throw failure('invalid');

  let mainListed = false;
  scanXml(types, node => {
    const local = node.local ?? node.name;
    if (local === 'Override') {
      const part = attribute(node, 'PartName');
      const type = attribute(node, 'ContentType');
      if (typeof type === 'string' && /macro|activex|oleobject|binary\.main|external/iu.test(type)) throw failure('unsupported');
      if (part === '/' + spec.main) {
        if (type !== spec.type) throw failure('invalid');
        mainListed = true;
      }
    } else if (local === 'Default') {
      const type = attribute(node, 'ContentType');
      if (typeof type === 'string' && /macro|activex|oleobject|external/iu.test(type)) throw failure('unsupported');
    }
  });
  if (!mainListed) throw failure('invalid');

  for (const [name, buffer] of parts) {
    if (!name.toLowerCase().endsWith('.rels')) continue;
    let root = null;
    scanXml(buffer, node => {
      const local = node.local ?? node.name;
      if (root === null) { root = local; return; }
      if (local !== 'Relationship') return;
      // Conservative: any external relationship is refused, including hyperlinks.
      const target = attribute(node, 'TargetMode');
      if (typeof target === 'string' && target.toLowerCase() === 'external') throw failure('unsupported');
    });
    if (root !== 'Relationships') throw failure('invalid');
  }

  const main = parts.get(spec.main);
  if (!main) throw failure('invalid');
  if (main.length <= MAX_XML_PARSE) {
    let root = null;
    scanXml(main, node => { if (root === null) root = node.local ?? node.name; });
    if (root !== spec.root) throw failure('invalid');
  }
}

function attribute(node, name) {
  const attrs = node.attributes ?? {};
  const item = attrs[name] ?? attrs[name.toLowerCase()] ?? attrs[Object.keys(attrs).find(key => key.toLowerCase() === name.toLowerCase()) ?? ''];
  if (!item) return null;
  return typeof item === 'object' ? item.value : item;
}
