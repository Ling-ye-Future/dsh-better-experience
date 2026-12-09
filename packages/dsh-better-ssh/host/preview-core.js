import { randomUUID } from 'node:crypto';
import { chmod, lstat, open, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
    const { verifyOoxmlFile } = await import('./preview-ooxml.js');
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
        const { sanitizeMarkdown } = await import('./preview-md.js');
        output = Buffer.from(sanitizeMarkdown(decodeText(bytes), linkPort), 'utf8');
      }
      break;
    case 'html':
      const { sanitizeHtml } = await import('./preview-html.js');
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
export function matchFenceStart(markdown, index, length) {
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

export function isFenceClose(markdown, start, end, markerChar, markerLen) {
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

export function skipFencedBlock(markdown, fence, length) {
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

