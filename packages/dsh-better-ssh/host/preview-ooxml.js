import { open } from 'node:fs/promises';
import * as saxesModule from 'saxes';
import yauzlModule from 'yauzl';
import { errorStatus, failure } from './policy.js';
const isFailure = error => typeof error?.code === 'string' && Object.hasOwn(errorStatus, error.code);
const MiB = 1024 * 1024;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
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

export async function verifyOoxmlFile(file, ext, limit) {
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

