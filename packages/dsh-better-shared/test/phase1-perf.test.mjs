import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { sanitizeSvg } from '../src/mermaid-sanitize.js';
import {
  renderMermaidDiagram,
  resetMermaidFrameForTests,
} from '../src/mermaid-frame.js';
import { parse as parseMermaidCompact } from '../src/mermaid-gitgraph-parser.js';
import {
  ensureStyles,
  createRafCoalescer,
  shallowEqual,
  isDocumentVisible,
  subscribeDocumentVisibility,
} from '../src/client.js';

test('mermaid-sanitize scopes large stylesheets in linear time without dropping selectors', () => {
  const ruleCount = 2000;
  const rules = [];
  for (let i = 0; i < ruleCount; i += 1) {
    rules.push(`   \n\t  .node-${i}, #edge-${i} { fill: #fff; stroke-width: 1px; }`);
  }
  const bigCss = `@import "https://evil.invalid/x.css";\n${rules.join('\n')}\n@media screen {\n  .dark-node { color: red; }\n}`;

  class MockEl {
    constructor(localName, attributes = {}, children = [], textContent = '') {
      this.localName = localName;
      this._attrs = new Map(Object.entries(attributes));
      this.children = children;
      this.textContent = textContent;
    }
    get attributes() {
      return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    getAttribute(name) { return this._attrs.get(name) ?? null; }
    setAttribute(name, value) { this._attrs.set(name, String(value)); }
    removeAttribute(name) { this._attrs.delete(name); }
    remove() {}
    walk(out = []) {
      out.push(this);
      for (const child of this.children) child.walk(out);
      return out;
    }
    serialize() {
      const attrs = [...this._attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
      const inner = this.children.length ? this.children.map(c => c.serialize()).join('') : this.textContent;
      return `<${this.localName}${attrs}>${inner}</${this.localName}>`;
    }
  }

  const prevParser = globalThis.DOMParser;
  const prevSerializer = globalThis.XMLSerializer;
  globalThis.DOMParser = class {
    parseFromString() {
      const styleEl = new MockEl('style', {}, [], bigCss);
      const root = new MockEl('svg', { id: 'mmd-big', xmlns: 'http://www.w3.org/2000/svg' }, [styleEl]);
      return {
        documentElement: root,
        querySelector: () => null,
        querySelectorAll: () => root.walk(),
      };
    }
  };
  globalThis.XMLSerializer = class {
    serializeToString(el) { return el.serialize(); }
  };

  try {
    const start = performance.now();
    const cleaned = sanitizeSvg('<svg id="mmd-big"><style></style></svg>');
    const elapsedMs = performance.now() - start;
    assert.ok(cleaned.includes('#mmd-big .node-0, #mmd-big #edge-0'), 'first rule scoped');
    assert.ok(cleaned.includes(`#mmd-big .node-${ruleCount - 1}, #mmd-big #edge-${ruleCount - 1}`), 'last rule scoped');
    assert.ok(cleaned.includes('#mmd-big .dark-node'), 'nested @media rule scoped');
    assert.doesNotMatch(cleaned, /evil\.invalid|@import/i, 'blocked @import stripped');
    assert.ok(elapsedMs < 1500, `expected linear-time sanitization (<1500ms), got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    globalThis.DOMParser = prevParser;
    globalThis.XMLSerializer = prevSerializer;
  }
});

test('mermaid-frame immediately aborts in-flight renderInFrame and frees queue without resetting healthy frame', async () => {
  resetMermaidFrameForTests();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Blob: globalThis.Blob,
    URL: globalThis.URL,
    html: globalThis.__MERMAID_FRAME_HTML__,
  };

  const listeners = new Set();
  const dispatchMessage = (event) => {
    for (const fn of [...listeners]) fn(event);
  };
  let frameMountCount = 0;
  let firstRequestPosted;
  const posted = [];

  globalThis.__MERMAID_FRAME_HTML__ = '<!doctype html><html><body>mock</body></html>';
  globalThis.Blob = class MockBlob { constructor(parts) { this.parts = parts; } };
  globalThis.URL = { createObjectURL: () => 'blob:mock-mermaid', revokeObjectURL: () => {} };
  globalThis.window = {
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
    setTimeout,
    clearTimeout,
  };
  globalThis.document = {
    body: {
      appendChild(iframe) {
        frameMountCount += 1;
        const win = {
          postMessage(msg) {
            posted.push(msg);
            if (msg.code === 'SLOW') {
              firstRequestPosted?.();
              // Intentionally never reply to simulate a slow/hung diagram while caller aborts.
              return;
            }
            queueMicrotask(() => {
              dispatchMessage({
                source: win,
                origin: 'null',
                data: { type: 'mermaid-result', id: msg.id, svg: `<svg>${msg.code}</svg>` },
              });
            });
          },
        };
        iframe.contentWindow = win;
        queueMicrotask(() => {
          dispatchMessage({ source: win, origin: 'null', data: { type: 'mermaid-frame-ready' } });
        });
      },
    },
    createElement() {
      return { setAttribute() {}, remove() {}, style: {} };
    },
  };

  try {
    const controller = new AbortController();
    const waitPosted = new Promise((resolve) => { firstRequestPosted = resolve; });
    const start = performance.now();
    const p1 = renderMermaidDiagram('SLOW', 'default', { signal: controller.signal });
    const p2 = renderMermaidDiagram('FAST', 'default');

    await waitPosted;
    controller.abort();

    await assert.rejects(() => p1, (err) => err?.name === 'AbortError');
    const fastSvg = await p2;
    const elapsedMs = performance.now() - start;

    assert.equal(fastSvg, '<svg>FAST</svg>');
    assert.equal(frameMountCount, 1, 'aborted request should not tear down the healthy iframe');
    assert.ok(elapsedMs < 2000, `abort should free queue immediately (<2000ms), got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    resetMermaidFrameForTests();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.Blob = prev.Blob;
    globalThis.URL = prev.URL;
    globalThis.__MERMAID_FRAME_HTML__ = prev.html;
  }
});

test('flow-diagram.css pauses .dbf-edge.is-anim only under [data-anim-paused="true"] without touching backdrop-filter or prefers-reduced-motion', async () => {
  const css = await readFile(new URL('../src/flow-diagram.css', import.meta.url), 'utf8');
  assert.match(css, /\[data-anim-paused="true"\]\s+\.dbf-edge\.is-anim\s*\{[^}]*animation-play-state:\s*paused\s*;/);
  assert.match(css, /backdrop-filter:\s*blur\(2px\)/);
  assert.doesNotMatch(css, /prefers-reduced-motion/);
});

test('ensureStyles caches per document and skips DOM querySelector on repeated identical calls', () => {
  const prevDoc = globalThis.document;
  let queryCount = 0;
  let appendCount = 0;
  const styles = new Map();
  const head = {
    querySelector(sel) {
      queryCount += 1;
      const m = /data-plugin-css="([^"]+)"/.exec(sel);
      return m ? (styles.get(m[1]) ?? null) : null;
    },
    appendChild(el) {
      appendCount += 1;
      el.parentNode = head;
      el.isConnected = true;
      styles.set(el.attrs.get('data-plugin-css'), el);
      return el;
    },
  };
  globalThis.document = {
    head,
    createElement() {
      return {
        attrs: new Map(),
        textContent: '',
        parentNode: null,
        isConnected: false,
        setAttribute(k, v) { this.attrs.set(k, v); },
      };
    },
  };

  try {
    ensureStyles('test-style-id', '.a{color:red}');
    ensureStyles('test-style-id', '.a{color:red}');
    ensureStyles('test-style-id', '.a{color:red}');
    assert.equal(queryCount, 1, 'should only query DOM once for identical style');
    assert.equal(appendCount, 1, 'should append style element once');

    // Detaching element invalidates cache and re-injects cleanly.
    const el = styles.get('test-style-id');
    el.isConnected = false;
    el.parentNode = null;
    styles.delete('test-style-id');
    ensureStyles('test-style-id', '.a{color:red}');
    assert.equal(queryCount, 2);
    assert.equal(appendCount, 2);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('createRafCoalescer coalesces bursts and shallowEqual / visibility store behave cleanly', () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  const pending = [];
  globalThis.requestAnimationFrame = (cb) => {
    pending.push(cb);
    return pending.length;
  };
  globalThis.cancelAnimationFrame = () => {};

  try {
    const calls = [];
    const coalescer = createRafCoalescer((x) => calls.push(x));
    coalescer.schedule(1);
    coalescer.schedule(2);
    coalescer.schedule(3);
    assert.equal(pending.length, 1);
    pending[0]();
    assert.deepEqual(calls, [3]);
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }

  assert.equal(shallowEqual({ a: 1, b: 'x' }, { a: 1, b: 'x' }), true);
  assert.equal(shallowEqual({ a: 1 }, { a: 2 }), false);

  const prevDoc = globalThis.document;
  let added = 0;
  let removed = 0;
  let handler = null;
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener(ev, fn) { if (ev === 'visibilitychange') { added += 1; handler = fn; } },
    removeEventListener(ev) { if (ev === 'visibilitychange') { removed += 1; handler = null; } },
  };
  try {
    let seen = 0;
    const u1 = subscribeDocumentVisibility(() => { seen += 1; });
    const u2 = subscribeDocumentVisibility(() => { seen += 1; });
    assert.equal(added, 1, 'multiple subscribers share one document listener');
    assert.equal(isDocumentVisible(), true);
    globalThis.document.visibilityState = 'hidden';
    handler();
    assert.equal(isDocumentVisible(), false);
    assert.equal(seen, 2);
    u1();
    assert.equal(removed, 0);
    u2();
    assert.equal(removed, 1, 'listener detaches when last subscriber unsubscribes');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('mermaid-gitgraph-parser parses full gitGraph syntax and rejects pruned diagram types', async () => {
  const ast = await parseMermaidCompact('gitGraph', [
    '---',
    'title: ignored frontmatter',
    '---',
    '%%{init: {"theme": "dark"}}%%',
    'gitGraph TB:',
    '  title Release Flow',
    '  accTitle: Git history',
    '  accDescr: Main and feature branches',
    '  commit id: "c1" msg: "init %% not a comment" tag: "v1.0" type: NORMAL',
    '  branch feature/ui order: 2',
    '  checkout feature/ui',
    '  commit id: "c2" type: HIGHLIGHT tag: "beta" tag: "rc1"',
    '  switch main',
    '  merge feature/ui id: "m1" tag: "v1.1" type: REVERSE',
    '  cherry-pick id: "c2" parent: "c1" tag: "backport"',
  ].join('\n'));

  assert.equal(ast.$type, 'GitGraph');
  assert.equal(ast.dir, 'TB');
  assert.equal(ast.title, 'Release Flow');
  assert.equal(ast.accTitle, 'Git history');
  assert.equal(ast.accDescr, 'Main and feature branches');
  assert.deepEqual(ast.statements, [
    { $type: 'Commit', id: 'c1', message: 'init %% not a comment', type: 'NORMAL', tags: ['v1.0'] },
    { $type: 'Branch', name: 'feature/ui', order: 2 },
    { $type: 'Checkout', branch: 'feature/ui' },
    { $type: 'Commit', id: 'c2', type: 'HIGHLIGHT', tags: ['beta', 'rc1'] },
    { $type: 'Checkout', branch: 'main' },
    { $type: 'Merge', branch: 'feature/ui', id: 'm1', type: 'REVERSE', tags: ['v1.1'] },
    { $type: 'CherryPicking', id: 'c2', parent: 'c1', tags: ['backport'] },
  ]);

  await assert.rejects(
    () => parseMermaidCompact('pie', 'pie\n  "A": 10'),
    /compact Mermaid core bundle/,
  );
});
