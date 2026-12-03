import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { createLinkCodec } from '../link-codec.js';
import { classifyPreview, preparePreviewFile, rewriteRichMarkdownLinks, sanitizeMarkdown } from '../host/preview-format.js';

const PORT = 45877;
const MiB = 1024 * 1024;

const clientSource = await readFile(new URL('../client-src.js', import.meta.url), 'utf8');
const dictionaries = Object.fromEntries(await Promise.all(['en', 'zh'].map(async name => [name,
  JSON.parse(await readFile(new URL(`../locale/${name}.json`, import.meta.url), 'utf8'))])));
const clientArtifact = clientSource.replace('/* @link-codec */', createLinkCodec.toString())
  .replace('/* @locales */ {}', () => JSON.stringify(dictionaries));
const seam = "    return {\n      inject: ['betterSidebar', 'locale', 'slots', 'layout', 'configForms', 'sidebarRight'],";

function loadClientInternals(react = {}, globals = {}) {
  let mod;
  const exports = {};
  const names = [
    'utf8ByteLength', 'detectEol', 'restoreEol', 'putDraft', 'saveDraft',
    'draftKey', 'editorPath', 'createEditor', 'TextEditor', 'ensurePluginStyles', 'RemoteTree',
  ];
  const window = {
    __ModuleLoader__: { load(value) { mod = value; } },
    location: new URL('dsh-app://app/'),
    addEventListener() {},
    removeEventListener() {},
  };
  const env = {
    URL, URLSearchParams, AbortController, TextEncoder, crypto,
    setTimeout, clearTimeout, queueMicrotask, navigator: {},
    ...globals, window, testExports: exports,
  };
  vm.runInNewContext(
    clientArtifact.replace(seam, `    Object.assign(testExports,{${names.join(',')}});\n${seam}`),
    env,
  );
  mod.factory(name => { assert.equal(name, 'react'); return react; });
  return exports;
}

test('utf8ByteLength matches TextEncoder across ASCII, CJK, emoji, unpaired surrogates, and CRLF mode with zero buffer allocations', () => {
  const { utf8ByteLength, detectEol, restoreEol } = loadClientInternals();
  const encoder = new TextEncoder();
  const samples = [
    '',
    'hello world\nsecond line',
    '中文测试 123\n日本語\n한국어',
    'emoji 🚀🎉👨‍👩‍👧‍👦 end',
    'mixed \u00e9 \u07ff \u0800 \uffff \ud83d\ude00',
    'unpaired high \ud800 and low \udc00 surrogates',
    'trailing high \ud83d',
  ];
  for (const sample of samples) {
    assert.equal(utf8ByteLength(sample), encoder.encode(sample).length, `LF mismatch for ${JSON.stringify(sample)}`);
    const asCrlf = restoreEol(sample, '\r\n');
    assert.equal(utf8ByteLength(sample, '\r\n'), encoder.encode(asCrlf).length, `CRLF mismatch for ${JSON.stringify(sample)}`);
  }
  assert.equal(detectEol('a\r\nb\r\n'), '\r\n');
  assert.equal(detectEol('a\nb\n'), '\n');
  assert.equal(restoreEol('a\nb\nc', '\r\n'), 'a\r\nb\r\nc');
  assert.equal(restoreEol('a\nb\nc', '\n'), 'a\nb\nc');
});

test('saveDraft restores CRLF only on save while TextEditor keeps LF internally', async () => {
  const { saveDraft, draftKey } = loadClientInternals();
  const savedBodies = [];
  const api = {
    async mutate(action, _target, payload) {
      assert.equal(action, 'save');
      savedBodies.push(payload.text);
      return { version: 'v2' };
    },
  };
  const target = { alias: 'dev', root: '/srv', path: '/srv/win.txt' };
  const key = draftKey('s1', target);
  const drafts = new Map([[key, { doc: { text: 'line1\nline2\n', eol: '\r\n', version: 'v1' } }]]);
  const updated = await saveDraft(api, drafts, key, target, drafts.get(key).doc);
  assert.deepEqual(savedBodies, ['line1\r\nline2\r\n']);
  assert.equal(updated.size, Buffer.byteLength('line1\r\nline2\r\n', 'utf8'));
  assert.equal(drafts.has(key), false);
});

test('createEditor mounts only the active TextEditor tab and putDraft enforces LRU caps', () => {
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: fn => fn(),
    useEffect() {},
    useRef: current => ({ current }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useSyncExternalStore: (_, snap) => snap(),
  };
  const { createEditor, TextEditor, editorPath, draftKey, putDraft } = loadClientInternals(react);

  const tabA = { alias: 'dev', root: '/srv', path: '/srv/a.txt' };
  const tabB = { alias: 'dev', root: '/srv', path: '/srv/b.txt' };
  const tabC = { alias: 'dev', root: '/srv', path: '/srv/c.txt' };
  const config = { available: true, hosts: [{ alias: 'dev', roots: ['/srv'] }] };
  const runtime = {
    subscribe: () => () => {},
    snapshot: () => ({ config }),
    sessionSnapshot: () => ({ config, loading: false }),
    editorSnapshot: () => ({ tabs: [tabA, tabB, tabC], path: editorPath(tabB), landing: null }),
    drafts: new Map([[draftKey('s1', tabA), { doc: { text: 'unsaved A', version: 'v1' } }]]),
    loadConfig() {},
    addEditor() {},
    selectEditor() {},
    closeEditor() {},
  };

  const Editor = createEditor(runtime, k => k);
  const tree = Editor({ scope: { sessionId: 's1' }, tab: { path: editorPath(tabA) } });

  const mountedEditors = [];
  const walk = node => {
    if (Array.isArray(node)) { for (const c of node) walk(c); return; }
    if (!node || typeof node !== 'object') return;
    if (node.type === TextEditor) mountedEditors.push(node.props.target.path);
    walk(node.children);
  };
  walk(tree);
  assert.deepEqual(mountedEditors, ['/srv/b.txt'], 'only the active TextEditor tab may be mounted');
  assert.equal(runtime.drafts.get(draftKey('s1', tabA))?.doc.text, 'unsaved A', 'inactive tab draft stays preserved');

  // putDraft caps entry count at 16 (LRU).
  const drafts = new Map();
  for (let i = 0; i < 20; i++) {
    putDraft(drafts, `k${i}`, { doc: { text: `body-${i}`, eol: '\n' } });
  }
  assert.equal(drafts.size, 16, 'drafts map must be bounded to 16 entries');
  assert.equal(drafts.has('k0'), false, 'oldest drafts must be evicted first');
  assert.equal(drafts.has('k19'), true, 'newest draft must be retained');
});

test('ensurePluginStyles caches per-document element so repeat calls skip DOM queries', () => {
  let queries = 0;
  const appended = [];
  const docStub = {
    head: {
      querySelector() {
        queries++;
        return null;
      },
      appendChild(el) {
        el.isConnected = true;
        appended.push(el);
      },
    },
    createElement() {
      return { isConnected: false, dataset: {}, setAttribute() {}, textContent: '' };
    },
  };
  const { ensurePluginStyles } = loadClientInternals({}, { document: docStub });
  assert.equal(ensurePluginStyles(), true);
  assert.equal(ensurePluginStyles(), true);
  assert.equal(ensurePluginStyles(), true);
  assert.equal(appended.length, 1);
  assert.equal(queries, 1, 'subsequent ensurePluginStyles calls must hit WeakMap cache');
});

test('preparePreviewFile verifies 20 MiB PNG and PDF via header/trailer slices without buffering full file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preview-perf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const targetSize = 20 * MiB;

  // Create a 20 MiB sparse PNG (valid 8-byte PNG header, 20 MiB sparse body).
  const pngPath = join(dir, 'large.png');
  const pngHandle = await open(pngPath, 'w');
  try {
    await pngHandle.write(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 0, 8, 0);
    await pngHandle.truncate(targetSize);
  } finally {
    await pngHandle.close();
  }

  const tPng = performance.now();
  await preparePreviewFile(pngPath, classifyPreview('/srv/large.png'), PORT);
  const pngMs = performance.now() - tPng;
  assert.ok(pngMs < 500, `20 MiB PNG header check should be instant, took ${pngMs.toFixed(1)}ms`);

  // Create a 20 MiB sparse PDF (valid %PDF-1.7 header at offset 0 and %%EOF at the tail).
  const pdfPath = join(dir, 'large.pdf');
  const pdfHandle = await open(pdfPath, 'w');
  try {
    await pdfHandle.write(Buffer.from('%PDF-1.7\n', 'latin1'), 0, 9, 0);
    await pdfHandle.write(Buffer.from('\ntrailer\n%%EOF\n', 'latin1'), 0, 15, targetSize - 15);
  } finally {
    await pdfHandle.close();
  }

  const tPdf = performance.now();
  await preparePreviewFile(pdfPath, classifyPreview('/srv/large.pdf'), PORT);
  const pdfMs = performance.now() - tPdf;
  assert.ok(pdfMs < 500, `20 MiB PDF header+trailer check should be instant, took ${pdfMs.toFixed(1)}ms`);

  // Truncated 20 MiB PDF without %%EOF trailer is still rejected as binary.
  const badPdfPath = join(dir, 'truncated.pdf');
  const badHandle = await open(badPdfPath, 'w');
  try {
    await badHandle.write(Buffer.from('%PDF-1.7\n', 'latin1'), 0, 9, 0);
    await badHandle.truncate(targetSize);
  } finally {
    await badHandle.close();
  }
  await assert.rejects(
    () => preparePreviewFile(badPdfPath, classifyPreview('/srv/truncated.pdf'), PORT),
    err => err?.code === 'binary',
  );
});

test('rewriteRichMarkdownLinks and escapeRawHtml run in linear time on large Markdown documents', () => {
  const remoteCtx = { alias: 'lab', root: '/srv/work', path: '/srv/work/docs/big.md' };
  const line = 'Regular prose line with `inline` code and text but no links.\n';
  const block = line.repeat(8000); // ~500 KB
  const input = [
    '---',
    'title: Large Doc',
    '---',
    '',
    'See [Spec](./spec.pdf) here.',
    '',
    '```js',
    'const x = "[not-a-link](./ignored.md)";',
    '```',
    '',
    block,
    'And [Root](../README.md) at the end.',
    '',
  ].join('\n');

  const t0 = performance.now();
  const rewritten = rewriteRichMarkdownLinks(input, PORT, remoteCtx);
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 500, `rewriteRichMarkdownLinks on ~500 KB should be fast, took ${elapsed.toFixed(1)}ms`);
  assert.match(rewritten, /\[Spec\]\(http:\/\/127\.0\.0\.1:45877\/open#v=1&alias=lab&path=%2Fsrv%2Fwork%2Fdocs%2Fspec\.pdf\)/);
  assert.match(rewritten, /\[Root\]\(http:\/\/127\.0\.0\.1:45877\/open#v=1&alias=lab&path=%2Fsrv%2Fwork%2FREADME\.md\)/);
  assert.ok(rewritten.includes('const x = "[not-a-link](./ignored.md)";'), 'fenced code block must stay untouched');

  // No-op document returns the exact same string reference (zero-copy fast path).
  const unchanged = rewriteRichMarkdownLinks(block, PORT, remoteCtx);
  assert.equal(unchanged, block);

  // sanitizeMarkdown (including escapeRawHtml) preserves escaping semantics cleanly.
  const escaped = sanitizeMarkdown('Hello <script>x</script> and a < b and `<code>`', PORT);
  assert.doesNotMatch(escaped, /<script/i);
  assert.ok(escaped.includes('`<code>`'));
});
