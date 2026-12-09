import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInThisContext } from 'node:vm';
import React from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import * as ReactDom from 'react-dom';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

const enLocale = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'));

async function loadViewBundle({ onAsync } = {}) {
  const code = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  let registered;
  const asyncRequests = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) { registered = entry; },
    },
  };
  try {
    runInThisContext(code);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
  const externals = {
    react: React,
    'react/jsx-runtime': JsxRuntime,
    'react-dom': ReactDom,
  };
  const customRequire = (name) => {
    if (Object.hasOwn(externals, name)) return externals[name];
    throw new Error(`Unexpected external import: ${name}`);
  };
  const syncChunks = new Map();
  for (const chunkFile of ['./client.panel.js', './client.markdown.js']) {
    const chunkCode = await readFile(new URL(`../lib/${chunkFile.slice(2)}`, import.meta.url), 'utf8');
    let chunkReg;
    const prevW = globalThis.window;
    globalThis.window = { __ModuleLoader__: { load(e) { chunkReg = e; } } };
    try { runInThisContext(chunkCode); } finally {
      if (prevW === undefined) delete globalThis.window;
      else globalThis.window = prevW;
    }
    syncChunks.set(chunkFile, chunkReg);
  }
  const materialized = new Map();
  const materializeSync = (spec) => {
    if (materialized.has(spec)) return materialized.get(spec);
    const reg = syncChunks.get(spec);
    if (!reg) return undefined;
    const mod = reg.factory(customRequire);
    materialized.set(spec, mod);
    return mod;
  };
  customRequire.async = Object.assign((spec) => {
    const sync = materializeSync(spec);
    if (sync !== undefined) return Promise.resolve(sync);
    asyncRequests.push(spec);
    if (onAsync) return onAsync(spec);
    return Promise.reject(new Error(`Unexpected chunk: ${spec}`));
  }, { getSync: materializeSync });
  assert.ok(registered);
  return { mod: registered.factory(customRequire), asyncRequests };
}

function createFakeDom() {
  class FakeNode extends EventTarget {
    constructor(nodeType, ownerDocument) {
      super();
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.childNodes = [];
      this.parentNode = null;
    }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    remove() { this.parentNode?.removeChild(this); }
    dispatchEvent(event) {
      const origin = this;
      Object.defineProperty(event, 'target', { value: origin, configurable: true });
      super.dispatchEvent(event);
      if (event.bubbles) {
        let cur = this.parentNode;
        while (cur && !event.cancelBubble) {
          Object.defineProperty(event, 'target', { value: origin, configurable: true });
          EventTarget.prototype.dispatchEvent.call(cur, event);
          cur = cur.parentNode;
        }
      }
      return !event.defaultPrevented;
    }
  }

  class FakeText extends FakeNode {
    constructor(text, doc) {
      super(3, doc);
      this.nodeValue = String(text);
    }
    get data() { return this.nodeValue; }
    set data(v) { this.nodeValue = String(v); }
    get length() { return this.nodeValue.length; }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, doc) {
      super(1, doc);
      this.localName = tagName.toLowerCase();
      this.tagName = tagName.toUpperCase();
      this.nodeName = this.tagName;
      this.attributesMap = new Map();
      this.dataset = {};
      this.style = {};
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.clientLeft = 0;
      this.clientTop = 0;
      this._rect = null;
      this._rectCalls = 0;
    }
    get clientWidth() { return this._rect?.width ?? 420; }
    get clientHeight() { return this._rect?.height ?? 600; }
    setAttribute(k, v) {
      this.attributesMap.set(k, String(v));
      if (k.startsWith('data-')) {
        this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
      }
    }
    getAttribute(k) { return this.attributesMap.get(k) ?? null; }
    hasAttribute(k) { return this.attributesMap.has(k); }
    removeAttribute(k) {
      this.attributesMap.delete(k);
      if (k.startsWith('data-')) {
        delete this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())];
      }
    }
    set className(v) { this.setAttribute('class', v); }
    get className() { return this.getAttribute('class') ?? ''; }
    set textContent(v) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = v ? [new FakeText(v, this.ownerDocument)] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
    get textContent() { return this.childNodes.map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(''); }
    get children() { return this.childNodes.filter(c => c.nodeType === 1); }
    matchesSimple(part) {
      let rest = part;
      const tagMatch = rest.match(/^[a-z0-9]+/i);
      if (tagMatch) {
        if (this.localName !== tagMatch[0].toLowerCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      for (const [raw, key, value] of rest.matchAll(/\[([a-z-]+)(?:="([^"]+)")?\]/g)) {
        if (value === undefined ? !this.hasAttribute(key) : this.getAttribute(key) !== value) return false;
        rest = rest.replace(raw, '');
      }
      const classes = rest.match(/\.[a-z0-9_-]+/gi) ?? [];
      rest = rest.replace(/\.[a-z0-9_-]+/gi, '');
      if (rest !== '') return false;
      const own = this.className.split(/\s+/);
      return classes.every(c => own.includes(c.slice(1)));
    }
    matches(selector) {
      return selector.split(',').some((raw) => {
        const parts = raw.trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0 || !this.matchesSimple(parts[parts.length - 1])) return false;
        let cur = this.parentElement;
        for (let i = parts.length - 2; i >= 0; i -= 1) {
          while (cur && !cur.matchesSimple(parts[i])) cur = cur.parentElement;
          if (!cur) return false;
          cur = cur.parentElement;
        }
        return true;
      });
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(selector)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getBoundingClientRect() {
      this._rectCalls += 1;
      if (this._rect) return this._rect;
      if (this.className.includes('dbv-preview')) return { left: 0, top: 0, right: 420, bottom: 600, width: 420, height: 600 };
      if (this.className.includes('dbv-annotations')) return { left: 0, top: 0, right: 420, bottom: 48, width: 420, height: 48 };
      return { left: 24, top: 120, right: 320, bottom: 140, width: 296, height: 20 };
    }
    focus() { this.ownerDocument.activeElement = this; }
    click() { this.dispatchEvent(Object.assign(new Event('click', { bubbles: true }), { button: 0 })); }
  }

  class FakeDoc extends EventTarget {
    constructor() {
      super();
      this.nodeType = 9;
      this.visibilityState = 'visible';
      this._selection = null;
      this.defaultView = new EventTarget();
      this.defaultView.innerWidth = 800;
      this.defaultView.innerHeight = 600;
      this.defaultView.document = this;
      this.defaultView.Node = FakeNode;
      this.defaultView.Element = FakeElement;
      this.defaultView.HTMLElement = FakeElement;
      this.defaultView.HTMLIFrameElement = class HTMLIFrameElement extends FakeElement {};
      this.head = new FakeElement('head', this);
      this.head.parentNode = this;
      this.body = new FakeElement('body', this);
      this.body.parentNode = this;
      this.activeElement = this.body;
      this.childNodes = [this.head, this.body];
    }
    createElement(tag) { return new FakeElement(tag, this); }
    createElementNS(_ns, tag) { return new FakeElement(tag, this); }
    createTextNode(t) { return new FakeText(t, this); }
    getSelection() { return this._selection; }
  }

  return new FakeDoc();
}

async function withFakeGlobals(doc, extra, fn) {
  const keys = [
    'window', 'document', 'Node', 'Element', 'HTMLElement',
    'IS_REACT_ACT_ENVIRONMENT', 'ResizeObserver', 'MutationObserver',
    'Blob', 'URL', 'requestAnimationFrame', 'cancelAnimationFrame',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  const proto = doc.body.constructor.prototype;
  const nodeProto = Object.getPrototypeOf(proto);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.Node = nodeProto.constructor;
  globalThis.Element = proto.constructor;
  globalThis.HTMLElement = proto.constructor;
  for (const [k, v] of Object.entries(extra ?? {})) {
    globalThis[k] = v;
    doc.defaultView[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete globalThis[k];
      else globalThis[k] = prev[k];
    }
  }
}

test('BetterDocViewer memoizes Markdown across visible toggles and async mermaid chunk load, and coalesces hover pointermove', async () => {
  const doc = createFakeDom();
  let resolveMermaid;
  const mermaidPromise = new Promise((r) => { resolveMermaid = r; });

  const { mod, asyncRequests } = await loadViewBundle({
    onAsync: (spec) => {
      if (spec === './client.mermaid.js') return mermaidPromise;
      return Promise.reject(new Error(`Unexpected chunk ${spec}`));
    },
  });

  const rafQueue = [];
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const cb of batch) cb();
  };

  const md = [
    '# Doc Title',
    '',
    'Stable paragraph in Better View.',
    '',
    '```mermaid',
    'graph TD; A-->B;',
    '```',
  ].join('\n');

  const t = k => enLocale.ui[k] ?? k;
  const sidebar = {
    version: '0.32.1',
    getSnapshot: () => ({ prefs: { pluginSettings: {} } }),
    subscribe: () => () => {},
    openFile: () => {},
  };

  await withFakeGlobals(doc, {
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => {},
  }, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);

    const renderDoc = (visible) => {
      act(() => {
        root.render(React.createElement(mod.BetterDocViewer, {
          betterSidebar: sidebar,
          scope: { sessionId: 's1', cwd: '/workspace/repo' },
          path: '/workspace/repo/docs/guide.md',
          content: md,
          toolbar: 'host',
          visible,
          t,
        }));
      });
    };

    renderDoc(true);
    const para = container.querySelector('.dbv-document p');
    assert.ok(para);
    para.__sentinel = 'kept';

    // Tab switches must not rebuild Markdown DOM.
    renderDoc(false);
    renderDoc(true);
    assert.equal(container.querySelector('.dbv-document p'), para);
    assert.equal(container.querySelector('.dbv-document p').__sentinel, 'kept');

    // Resolving mermaid chunk updates only the mermaid block, not surrounding Markdown.
    await act(async () => {
      resolveMermaid({
        mermaidCss: '.dbp-mermaid-card{}',
        MermaidBlock: ({ code }) => React.createElement('div', { 'data-mermaid-ready': 'yes' }, code),
        disposeMermaidFrame: () => {},
      });
      await mermaidPromise;
    });
    assert.equal(asyncRequests.filter(s => s === './client.mermaid.js').length, 1);
    assert.ok(container.querySelector('[data-mermaid-ready="yes"]'));
    assert.equal(container.querySelector('.dbv-document p'), para);

    // Coalesce pointermove via rAF & short-circuit repeated moves inside the same paragraph block.
    const article = container.querySelector('.dbv-document');
    article._rect = { left: 0, top: 80, right: 420, bottom: 560, width: 420, height: 480 };
    para._rectCalls = 0;

    act(() => {
      for (let i = 0; i < 4; i += 1) {
        para.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', buttons: 0 }));
      }
    });
    assert.equal(para._rectCalls, 0, 'pointermove must defer to rAF');
    assert.equal(rafQueue.length, 1, 'burst of pointermoves coalesces to 1 rAF');

    act(() => flushRaf());
    const afterFirst = para._rectCalls;
    assert.ok(afterFirst > 0);
    assert.ok(container.querySelector('.dbv-annotation-whole'));

    act(() => {
      para.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', buttons: 0 }));
      flushRaf();
      para.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', buttons: 0 }));
      flushRaf();
    });
    assert.equal(para._rectCalls, afterFirst, 'same-block hover skips getBoundingClientRect()');

    act(() => root.unmount());
  });
});

test('BetterHtmlViewer uses singleton dark observer, unmounts inline iframe in zoom modal, and keys augmentedHtml on scope primitives', async () => {
  const doc = createFakeDom();
  let moCreates = 0;
  let blobCreates = 0;
  let blobRevokes = 0;

  class MockMO {
    constructor(cb) { this.cb = cb; moCreates += 1; }
    observe() {}
    disconnect() {}
  }
  class MockBlob {
    constructor(parts) { this.parts = parts; }
  }
  const mockUrl = {
    createObjectURL() { blobCreates += 1; return `blob:html-${blobCreates}`; },
    revokeObjectURL() { blobRevokes += 1; },
  };

  const { mod } = await loadViewBundle();
  const t = k => enLocale.ui[k] ?? k;
  const html = '<!doctype html><html><head></head><body><div class="card">Hello</div></body></html>';

  // Bridge script batches parent style writes after the read pass.
  const augmented = mod.buildAugmentedHtmlDocument(html, { dark: false, channelId: 'ch1' });
  assert.match(augmented, /pendingParWrites/);
  const readIdx = augmented.indexOf('docEl.scrollHeight');
  const writeIdx = augmented.indexOf("par.style.maxWidth=vw+'px'");
  assert.ok(readIdx > 0 && writeIdx > readIdx, 'DOM style writes must run after DOM measurement reads');

  await withFakeGlobals(doc, {
    MutationObserver: MockMO,
    Blob: MockBlob,
    URL: mockUrl,
  }, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);

    // Mount TWO BetterHtmlViewer instances: singleton useHostDarkTheme should create only 1 MutationObserver!
    act(() => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(mod.BetterHtmlViewer, {
          scope: { sessionId: 's1', cwd: '/workspace/repo' },
          path: '/workspace/repo/demo.html',
          content: html,
          toolbar: 'host',
          t,
        }),
        React.createElement(mod.BetterHtmlViewer, {
          scope: { sessionId: 's1', cwd: '/workspace/repo' },
          path: '/workspace/repo/demo2.html',
          content: html,
          toolbar: 'host',
          t,
        }),
      ));
    });
    assert.equal(moCreates, 1, 'singleton useHostDarkTheme must share 1 MutationObserver across viewers');

    // Re-render single viewer and verify new scope object with identical cwd/sessionId does NOT recreate Blob URL.
    act(() => {
      root.render(React.createElement(mod.BetterHtmlViewer, {
        scope: { sessionId: 's1', cwd: '/workspace/repo' },
        path: '/workspace/repo/demo.html',
        content: html,
        toolbar: 'host',
        t,
      }));
    });
    const blobsBefore = blobCreates;
    act(() => {
      root.render(React.createElement(mod.BetterHtmlViewer, {
        scope: { sessionId: 's1', cwd: '/workspace/repo', extraProp: 42 },
        path: '/workspace/repo/demo.html',
        content: html,
        toolbar: 'host',
        t,
      }));
    });
    assert.equal(blobCreates, blobsBefore, 'identical scope cwd/sessionId must not rebuild augmentedHtml blob');
    assert.equal(doc.body.querySelectorAll('iframe').length, 1);

    // Opening zoom modal unmounts inline stage so strictly 1 iframe runs at a time.
    const zoomBtn = container.querySelectorAll('button').find(b => b.textContent === enLocale.ui.mermaidZoom);
    assert.ok(zoomBtn);
    act(() => zoomBtn.click());
    assert.equal(doc.body.querySelectorAll('iframe').length, 1, 'inline iframe must unmount while zoom modal is open');
    assert.ok(doc.body.querySelector('.dbv-html-modal iframe'), 'modal iframe should be mounted');

    // Closing zoom modal restores inline iframe.
    const closeBtn = doc.body.querySelector('.dbv-html-modal button');
    assert.ok(closeBtn);
    act(() => closeBtn.click());
    assert.equal(doc.body.querySelectorAll('iframe').length, 1);
    assert.equal(doc.body.querySelector('.dbv-html-modal'), null);
    assert.ok(blobRevokes > 0);

    act(() => root.unmount());
  });
});

test('View isolates Markdown renders and HTML lifecycle failures without unmounting the adjacent pane', async context => {
  context.mock.method(console, 'error', () => {});
  const doc = createFakeDom();
  let markdownBroken = true;
  let htmlBroken = true;
  let htmlPath = '/workspace/repo/one.html';
  class MockObserver { observe() {} disconnect() {} }
  class MockBlob {
    constructor(parts) { this.parts = parts; }
  }
  const mockUrl = {
    createObjectURL(blob) {
      if (htmlBroken && blob.parts[0].includes('HTML_FAILURE_PROBE')) throw new Error('PRIVATE_HTML_PATH');
      return 'blob:fixture';
    },
    revokeObjectURL() {},
  };
  const { mod } = await loadViewBundle({
    onAsync: async spec => {
      assert.equal(spec, './client.mermaid.js');
      return { mermaidCss: '', MermaidBlock: () => {
        if (markdownBroken) throw new Error('PRIVATE_MARKDOWN_PATH');
        return React.createElement('span', { className: 'diagram-fixture' }, 'Diagram restored');
      } };
    },
  });
  const t = k => enLocale.ui[k] ?? k;
  const common = { scope: { sessionId: 's1', cwd: '/workspace/repo' }, toolbar: 'host', t };
  await withFakeGlobals(doc, { MutationObserver: MockObserver, Blob: MockBlob, URL: mockUrl }, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);
    const draw = () => act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement('div', { className: 'markdown-fixture' }, React.createElement(mod.BetterDocViewer, {
        ...common, path: '/workspace/repo/one.md', content: '~~~mermaid\ngraph TD; A-->B;\n~~~',
      })),
      React.createElement('div', { className: 'html-fixture' }, React.createElement(mod.BetterHtmlViewer, {
        ...common, path: htmlPath, content: '<html><body>HTML_FAILURE_PROBE</body></html>',
      })),
      React.createElement('aside', { className: 'other-fixture' }, 'An independent sidebar pane'),
    )));
    try {
      await draw();
      const md = container.querySelector('.markdown-fixture');
      const html = container.querySelector('.html-fixture');
      const sibling = container.querySelector('.other-fixture');
      assert.ok(md.querySelector('.dsh-preview-fault'));
      assert.ok(html.querySelector('.dsh-preview-fault'));
      assert.doesNotMatch(container.textContent, /PRIVATE_(HTML|MARKDOWN)_PATH/);
      markdownBroken = false;
      await act(async () => md.querySelector('.dsh-preview-fault-retry').click());
      assert.equal(md.querySelector('.dsh-preview-fault'), null);
      const diagram = md.querySelector('.diagram-fixture');
      assert.ok(diagram);
      assert.ok(html.querySelector('.dsh-preview-fault'));
      assert.equal(container.querySelector('.other-fixture'), sibling);
      htmlBroken = false;
      htmlPath = '/workspace/repo/two.html';
      await draw();
      assert.equal(html.querySelector('.dsh-preview-fault'), null);
      assert.ok(html.querySelector('iframe'));
      assert.equal(md.querySelector('.diagram-fixture'), diagram);
      assert.equal(container.querySelector('.other-fixture'), sibling);
    } finally {
      act(() => root.unmount());
    }
  });
});
