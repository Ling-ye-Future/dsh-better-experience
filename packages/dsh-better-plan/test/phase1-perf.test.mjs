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

async function loadBundledModule(relativePath, { externals, onAsync, deferPanel = false } = {}) {
  const code = await readFile(new URL(relativePath, import.meta.url), 'utf8');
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
  const customRequire = (name) => {
    if (externals && Object.hasOwn(externals, name)) return externals[name];
    throw new Error(`Unexpected external import: ${name}`);
  };
  const syncChunks = new Map();
  if (relativePath === '../lib/client.js') {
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
  let panelReady = !deferPanel;
  let releasePanel;
  const panelPromise = deferPanel
    ? new Promise(resolve => { releasePanel = resolve; })
    : null;
  const resolvePanel = () => {
    if (panelReady) return;
    panelReady = true;
    releasePanel?.(materializeSync('./client.panel.js'));
  };
  customRequire.async = Object.assign((spec) => {
    if (spec === './client.panel.js' && !panelReady) {
      asyncRequests.push(spec);
      return panelPromise;
    }
    const sync = materializeSync(spec);
    if (sync !== undefined) return Promise.resolve(sync);
    asyncRequests.push(spec);
    if (onAsync) return onAsync(spec);
    return Promise.reject(new Error(`Unexpected async chunk load: ${spec}`));
  }, {
    getSync: (spec) => (spec === './client.panel.js' && !panelReady ? undefined : materializeSync(spec)),
  });
  assert.ok(registered, `Bundle ${relativePath} should register`);
  return { mod: registered.factory(customRequire), asyncRequests, resolvePanel };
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
    get nextSibling() {
      const list = this.parentNode?.childNodes ?? [];
      return list[list.indexOf(this) + 1] ?? null;
    }
    get previousSibling() {
      const list = this.parentNode?.childNodes ?? [];
      return list[list.indexOf(this) - 1] ?? null;
    }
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
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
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
    get offsetWidth() { return this._rect?.width ?? 640; }
    get clientWidth() { return this._rect?.width ?? 400; }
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
      if (this.className.includes('dbp-preview')) return { left: 0, top: 0, right: 380, bottom: 600, width: 380, height: 600 };
      if (this.className.includes('dbp-annotations')) return { left: 0, top: 0, right: 380, bottom: 72, width: 380, height: 72 };
      return { left: 16, top: 120, right: 240, bottom: 140, width: 224, height: 20 };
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
    'IS_REACT_ACT_ENVIRONMENT', 'ResizeObserver', 'IntersectionObserver',
    'requestAnimationFrame', 'cancelAnimationFrame',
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

const clientExternals = {
  react: React,
  'react/jsx-runtime': JsxRuntime,
  'react-dom': ReactDom,
};

test('ChatUiPreviewLayer and ChatFlowDiagramLayer do zero style or chunk work when inactive', async () => {
  const doc = createFakeDom();
  let headQueries = 0;
  let headAppends = 0;
  const origQuery = doc.head.querySelector.bind(doc.head);
  const origAppend = doc.head.appendChild.bind(doc.head);
  doc.head.querySelector = (...args) => { headQueries += 1; return origQuery(...args); };
  doc.head.appendChild = (...args) => { headAppends += 1; return origAppend(...args); };

  const slots = new Map();
  const { mod, asyncRequests } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
  });

  mod.apply({
    inject: (deps, cb) => {
      if (!deps.includes('slots')) return;
      cb({
        locale: { register: () => () => {} },
        effect: fn => fn(),
        slots: {
          inject: (_name, factory) => {
            const entry = factory();
            slots.set(entry.meta.key, entry.component);
            return () => {};
          },
          register: (meta, component) => ({ meta, component }),
        },
      });
    },
  });

  const UiLayer = slots.get('ui-preview');
  const FlowLayer = slots.get('flow-diagram');
  assert.ok(UiLayer && FlowLayer);
  const t = k => enLocale.ui[k] ?? k;

  await withFakeGlobals(doc, {}, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);

    // Non-matching languages and streaming fences must never touch document.head or request chunks.
    act(() => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(UiLayer, { lang: 'typescript', code: 'const x = 1;', streaming: false, t },
          React.createElement('pre', null, 'ts-child')),
        React.createElement(UiLayer, { lang: 'ui-preview', code: '{"version":1}', streaming: true, t },
          React.createElement('pre', null, 'streaming-ui')),
        React.createElement(FlowLayer, { lang: 'python', code: 'print(1)', streaming: false, t },
          React.createElement('pre', null, 'py-child')),
        React.createElement(FlowLayer, { lang: 'flow-diagram', code: '{}', streaming: true, t },
          React.createElement('pre', null, 'streaming-flow')),
      ));
    });

    assert.equal(headQueries, 0, 'inactive ChatUiPreviewLayer must not query document.head');
    assert.equal(headAppends, 0, 'inactive ChatUiPreviewLayer must not append styles to document.head');
    assert.deepEqual(asyncRequests, [], 'inactive ChatFlowDiagramLayer must not request flow chunk');

    // Active ui-preview installs its style once.
    act(() => {
      root.render(React.createElement(UiLayer, {
        lang: 'ui-preview',
        code: JSON.stringify({ version: 1, title: 'Card', rows: [[{ kind: 'metric', label: 'A', value: '1' }]] }),
        streaming: false,
        t,
      }, React.createElement('pre', null, 'fallback')));
    });
    assert.equal(headAppends, 1, 'active ChatUiPreviewLayer installs stylesheet once');
    act(() => root.unmount());
  });
});

test('PlanDocument memoizes Markdown across visible toggles and async mermaid/flow chunk resolution', async () => {
  const doc = createFakeDom();
  let resolveFlow;
  const flowPromise = new Promise((r) => { resolveFlow = r; });

  const { mod, asyncRequests } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
    onAsync: (spec) => {
      if (spec === './client.flow.js') return flowPromise;
      return Promise.reject(new Error(`Unexpected chunk ${spec}`));
    },
  });

  let BodyComponent;
  let injectedProps;
  const betterSidebar = {
    version: '0.32.1',
    fileIcon: () => 'icon',
    openFile: () => {},
  };
  const scope = {
    betterSidebar,
    uiSession: { sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} } },
    locale: { register: () => () => {}, bind: () => (k => enLocale.ui[k] ?? k) },
    effect: fn => fn(),
    sidebarRightTabs: {
      get: () => ({ id: '@deepseek-ai/dsh-client-ui-plan' }),
      subscribe: () => () => {},
      register: () => () => {},
    },
    slots: {
      inject: (_name, factory) => factory(),
      register: (meta, comp) => {
        if (meta.name === 'sidebar.right.pane.tab') {
          BodyComponent = comp;
          injectedProps = meta.inject('s1');
        }
        return () => {};
      },
    },
  };
  mod.apply({ inject: (_deps, fn) => fn(scope) });

  const md = [
    '# Plan Title',
    '',
    'Stable paragraph text that must not re-parse.',
    '',
    '```flow-diagram',
    '{"title":"Demo","columns":[{"id":"c1","title":"Col","nodes":[{"id":"n1","title":"Node"}]}],"edges":[]}',
    '```',
  ].join('\n');

  let tabVisible = true;
  const t = k => enLocale.ui[k] ?? k;
  const makeProps = () => ({
    ...injectedProps,
    t,
    useTabInfo: () => ({ tab: { visible: tabVisible, title: 'Plan', navigation: { address: 'dsh-resource://plan/s1/c1' } } }),
    useResource: () => ({ status: 'live', value: { title: 'Plan', markdown: md } }),
  });

  await withFakeGlobals(doc, {}, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);

    act(() => { root.render(React.createElement(BodyComponent, makeProps())); });
    const initialParagraph = container.querySelector('.dbp-document p');
    assert.ok(initialParagraph);
    // Mark DOM node identity to detect if <Markdown> unmounts/rebuilds or stays memoized.
    initialParagraph.__sentinel = 'kept';

    // Toggle visible false -> true (tab switch): paragraph DOM node remains untouched.
    tabVisible = false;
    act(() => { root.render(React.createElement(BodyComponent, makeProps())); });
    tabVisible = true;
    act(() => { root.render(React.createElement(BodyComponent, makeProps())); });
    assert.equal(container.querySelector('.dbp-document p'), initialParagraph);
    assert.equal(container.querySelector('.dbp-document p').__sentinel, 'kept');

    // Resolve flow chunk: only the flow block updates; <Markdown> does NOT re-parse!
    let renderedFlowCount = 0;
    await act(async () => {
      resolveFlow({
        flowDiagramCss: '.dbf-card{}',
        FlowDiagramBlock: ({ code }) => {
          renderedFlowCount += 1;
          return React.createElement('div', { 'data-loaded-flow': 'yes' }, code.slice(0, 10));
        },
      });
      await flowPromise;
    });

    assert.equal(asyncRequests.filter(s => s === './client.flow.js').length, 1);
    assert.equal(renderedFlowCount, 1);
    assert.ok(container.querySelector('[data-loaded-flow="yes"]'));
    assert.equal(container.querySelector('.dbp-document p'), initialParagraph);
    act(() => root.unmount());
  });
});

test('FlowZoomModal wheel zoom preserves ResizeObserver, hoverTip isolates caption, and offscreen/hidden pauses animation', async () => {
  const doc = createFakeDom();
  let roCreates = 0;
  let roDisconnects = 0;
  let ioCallback = null;

  class MockRO {
    constructor(cb) { this.cb = cb; roCreates += 1; }
    observe() {}
    disconnect() { roDisconnects += 1; }
  }
  class MockIO {
    constructor(cb) { ioCallback = cb; }
    observe() {}
    disconnect() {}
  }

  const { mod } = await loadBundledModule('../lib/client.flow.js', { externals: clientExternals });
  const { FlowDiagramBlock } = mod;

  const flowSpec = JSON.stringify({
    title: 'Pipeline',
    views: [
      { id: 'all', label: 'All', desc: 'Default view' },
      { id: 'fast', label: 'Fast', desc: 'Fast path' },
    ],
    columns: [
      { id: 'c1', title: 'In', nodes: [{ id: 'a', title: 'Alpha', tip: 'Alpha tip', paths: ['fast'] }] },
      { id: 'c2', title: 'Out', nodes: [{ id: 'b', title: 'Beta', tip: 'Beta tip', paths: ['fast'] }] },
    ],
    edges: [{ from: 'a', to: 'b', paths: ['fast'] }],
  });

  await withFakeGlobals(doc, {
    ResizeObserver: MockRO,
    IntersectionObserver: MockIO,
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  }, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(React.createElement(FlowDiagramBlock, {
        code: flowSpec,
        labels: { flowDiagram: 'Flow', mermaidZoom: 'Zoom', mermaidClose: 'Close', mermaidDiagram: 'Diagram', mermaidSource: 'Source', copy: 'Copy', copied: 'Copied' },
      }));
    });

    const stage = container.querySelector('.dbf-stage');
    assert.ok(stage);
    assert.equal(stage.getAttribute('data-anim-paused'), null);

    // Document hidden pauses animation via data-anim-paused="true".
    act(() => {
      doc.visibilityState = 'hidden';
      doc.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(stage.getAttribute('data-anim-paused'), 'true');

    // Document visible resumes animation.
    act(() => {
      doc.visibilityState = 'visible';
      doc.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(stage.getAttribute('data-anim-paused'), null);

    // IntersectionObserver offscreen pauses animation.
    assert.ok(ioCallback);
    act(() => {
      ioCallback([{ isIntersecting: false, intersectionRatio: 0 }]);
    });
    assert.equal(stage.getAttribute('data-anim-paused'), 'true');
    act(() => {
      ioCallback([{ isIntersecting: true, intersectionRatio: 1 }]);
    });
    assert.equal(stage.getAttribute('data-anim-paused'), null);

    // Open FlowZoomModal and dispatch wheel zoom events: ResizeObserver must NOT tear down on zoom!
    const zoomBtn = container.querySelectorAll('button').find(b => b.textContent === 'Zoom');
    assert.ok(zoomBtn);
    act(() => zoomBtn.click());
    const modalViewport = doc.body.querySelector('.dbf-modal-viewport');
    assert.ok(modalViewport);
    const createsAfterModalOpen = roCreates;
    const disconnectsAfterModalOpen = roDisconnects;

    act(() => {
      modalViewport.dispatchEvent(Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -120, clientX: 200, clientY: 200 }));
      modalViewport.dispatchEvent(Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -120, clientX: 200, clientY: 200 }));
      modalViewport.dispatchEvent(Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: 120, clientX: 200, clientY: 200 }));
    });
    assert.equal(roCreates, createsAfterModalOpen, 'wheel zoom must not recreate ResizeObserver');
    assert.equal(roDisconnects, disconnectsAfterModalOpen, 'wheel zoom must not tear down ResizeObserver');

    // Hovering a node updates only the bottom caption text cleanly.
    const alphaNode = container.querySelector('[data-node-id="a"]');
    assert.ok(alphaNode);
    act(() => {
      alphaNode.dispatchEvent(new Event('mouseover', { bubbles: true }));
    });
    assert.equal(container.querySelector('.dbf-caption')?.textContent, 'Alpha tip');

    act(() => root.unmount());
  });
});

test('PlanAnnotations coalesces pointermove via rAF, short-circuits same-block hover, and ignores empty external selectionchange', async () => {
  const doc = createFakeDom();
  const rafQueue = [];
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const cb of batch) cb();
  };

  const { mod } = await loadBundledModule('../lib/client.js', { externals: clientExternals });
  let BodyComponent;
  let injectedProps;
  const md = '# Title\n\nAlpha paragraph text.\n\nBeta paragraph text.';
  const cardSnapshot = { closed: false, channel: 'waterfall' };
  const pending = {
    key: 'p1',
    kind: 'plan-review',
    sessionId: 's1',
    questions: [{
      id: 'q1',
      detail: md,
      options: [{ label: 'Approve' }, { label: 'Revise' }],
      intent: { kind: 'plan-review', callId: 'c1', approve: 'Approve', revise: 'Revise' },
    }],
    snapshot: () => cardSnapshot,
    subscribe: () => () => {},
    answer: () => {},
  };
  const statusMap = new Map([['s1', { pendingInteraction: pending }]]);
  const scope = {
    betterSidebar: { version: '0.32.1', fileIcon: () => 'icon', openFile: () => {} },
    uiSession: {
      sessionStatus: {
        getSnapshot: () => statusMap,
        subscribe: () => () => {},
      },
    },
    locale: { register: () => () => {}, bind: () => (k => enLocale.ui[k] ?? k) },
    effect: fn => fn(),
    sidebarRightTabs: {
      get: () => ({ id: '@deepseek-ai/dsh-client-ui-plan' }),
      subscribe: () => () => {},
      register: () => () => {},
    },
    slots: {
      inject: (_name, factory) => factory(),
      register: (meta, comp) => {
        if (meta.name === 'sidebar.right.pane.tab') {
          BodyComponent = comp;
          injectedProps = meta.inject('s1');
        }
        return () => {};
      },
    },
  };
  mod.apply({ inject: (_deps, fn) => fn(scope) });

  const t = k => enLocale.ui[k] ?? k;
  const props = {
    ...injectedProps,
    t,
    useTabInfo: () => ({ tab: { visible: true, title: 'Plan', navigation: { address: 'dsh-resource://plan/s1/c1' } } }),
    useResource: () => ({ status: 'live', value: { title: 'Plan', markdown: md } }),
  };

  await withFakeGlobals(doc, {
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => {},
  }, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);
    act(() => { root.render(React.createElement(BodyComponent, props)); });

    const article = container.querySelector('.dbp-document');
    article._rect = { left: 0, top: 80, right: 380, bottom: 550, width: 380, height: 470 };
    const firstPara = article.querySelectorAll('p')[0];
    firstPara._rectCalls = 0;

    // Fire 5 pointermove events in the same block before the animation frame fires.
    act(() => {
      for (let i = 0; i < 5; i += 1) {
        firstPara.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', buttons: 0 }));
      }
    });
    assert.equal(firstPara._rectCalls, 0, 'pointermove must wait for rAF coalescer');
    assert.equal(rafQueue.length, 1, 'multiple pointermoves coalesce into 1 rAF');

    act(() => flushRaf());
    const callsAfterFirstHover = firstPara._rectCalls;
    assert.ok(callsAfterFirstHover > 0);
    assert.ok(container.querySelector('.dbp-annotation-whole'));

    // Subsequent pointermoves inside the SAME block short-circuit without calling getBoundingClientRect().
    act(() => {
      firstPara.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', buttons: 0 }));
      flushRaf();
      firstPara.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', buttons: 0 }));
      flushRaf();
    });
    assert.equal(firstPara._rectCalls, callsAfterFirstHover, 'same-block hover must skip getBoundingClientRect()');

    // External selectionchange outside article when already empty does not crash or create selection UI.
    const outside = doc.createElement('div');
    outside.textContent = 'outside';
    doc.body.appendChild(outside);
    doc._selection = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: outside.firstChild, startOffset: 0, endContainer: outside.firstChild, endOffset: 5 }),
    };
    act(() => {
      doc.dispatchEvent(new Event('selectionchange'));
      doc.dispatchEvent(new Event('selectionchange'));
    });
    assert.equal(container.querySelector('.dbp-annotation-at-selection'), null);

    act(() => root.unmount());
  });
});

test('Plan slots isolate failures, retry locally, and never copy the original exception', async context => {
  context.mock.method(console, 'error', () => {});
  const doc = createFakeDom();
  const { mod } = await loadBundledModule('../lib/client.js', { externals: clientExternals });
  const slots = new Map();
  const locale = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  const t = k => locale.ui[k] ?? k;
  const scope = {
    betterSidebar: { version: '0.32.1', fileIcon: () => null, openFile() {} },
    uiSession: { sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} } },
    locale: { register: () => () => {}, bind: () => t },
    effect: fn => fn(),
    sidebarRightTabs: {
      get: () => ({ id: '@deepseek-ai/dsh-client-ui-plan' }),
      subscribe: () => () => {},
      register: () => () => {},
    },
    slots: {
      inject: (_name, fn) => fn(),
      register(meta, component) { slots.set(meta.name, { component, inject: meta.inject }); return () => {}; },
    },
  };
  mod.apply({ inject: (_deps, fn) => fn(scope) });
  const body = slots.get('sidebar.right.pane.tab');
  const title = slots.get('sidebar.right.pane.tab.title');
  const failure = new Error('PRIVATE_PLAN_PATH should not be public');
  let checkpoint = 'c1';
  let brokenBody = true;
  let brokenTitle = true;
  const makeProps = (slot, shouldThrow) => ({
    ...slot.inject('s1'), t,
    useTabInfo: () => ({ tab: { visible: true, title: 'Plan', navigation: { address: 'dsh-resource://plan/s1/' + checkpoint } } }),
    useResource: () => {
      if (shouldThrow()) throw failure;
      return { status: 'live', value: { title: 'Restored title', markdown: 'Restored plan text' } };
    },
  });
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let rejectCopy = false;
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { async writeText(text) {
      if (rejectCopy) throw new Error('clipboard denied');
      copied.push(text);
    } } },
  });
  try {
    await withFakeGlobals(doc, {}, async () => {
      const container = doc.createElement('div');
      doc.body.appendChild(container);
      const root = createRoot(container);
      const draw = () => act(() => root.render(React.createElement(React.Fragment, null,
        React.createElement('div', { className: 'plan-title-host' }, React.createElement(title.component, makeProps(title, () => brokenTitle))),
        React.createElement('aside', { className: 'other-panel' }, 'Other panel stays live'),
        React.createElement(body.component, makeProps(body, () => brokenBody)),
      )));
      try {
        draw();
        const sibling = container.querySelector('.other-panel');
        assert.equal(container.querySelector('.plan-title-host').textContent, '实施计划');
        assert.ok(container.querySelector('.dsh-preview-fault'));
        assert.match(container.textContent, /预览未能正常显示/);
        assert.doesNotMatch(container.textContent, /PRIVATE_PLAN_PATH/);
        const copyButton = () => container.querySelector('.dsh-preview-fault-actions').querySelectorAll('button')[1];
        await act(async () => copyButton().click());
        assert.deepEqual(copied, ['PREVIEW_RENDER_FAILED · better-plan:body']);
        assert.equal(container.querySelector('.dsh-preview-fault-status').textContent, '已复制诊断。');
        rejectCopy = true;
        await act(async () => copyButton().click());
        assert.equal(container.querySelector('.dsh-preview-fault-status').textContent, '未能复制，请检查剪贴板权限。');
        act(() => container.querySelector('.dsh-preview-fault-retry').click());
        assert.ok(container.querySelector('.dsh-preview-fault'), 'recurring error stays isolated');
        brokenBody = false;
        act(() => container.querySelector('.dsh-preview-fault-retry').click());
        assert.match(container.querySelector('.dbp-document').textContent, /Restored plan text/);
        assert.equal(container.querySelector('.plan-title-host').textContent, '实施计划');
        assert.equal(container.querySelector('.other-panel'), sibling);
        checkpoint = 'c2';
        brokenTitle = false;
        draw();
        assert.match(container.querySelector('.plan-title-host').textContent, /Restored title/);
        assert.equal(container.querySelector('.dsh-preview-fault'), null);
        assert.equal(container.querySelector('.other-panel'), sibling);
      } finally {
        act(() => root.unmount());
      }
    });
  } finally {
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator);
    else delete globalThis.navigator;
  }
});

test('LazyPlanTitleSlot keeps identical Hook order across async first load and renders icon + title after panel resolves', async () => {
  const doc = createFakeDom();
  const { mod, asyncRequests, resolvePanel } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
    deferPanel: true,
  });
  const slots = new Map();
  const locale = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  const t = k => locale.ui[k] ?? k;
  const scope = {
    betterSidebar: {
      version: '0.32.1',
      fileIcon: (name, size) => React.createElement('span', { 'data-file-glyph': name, 'data-size': size }),
      openFile() {},
    },
    uiSession: { sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} } },
    locale: { register: () => () => {}, bind: () => t },
    effect: fn => fn(),
    sidebarRightTabs: {
      get: () => ({ id: '@deepseek-ai/dsh-client-ui-plan' }),
      subscribe: () => () => {},
      register: () => () => {},
    },
    slots: {
      inject: (_name, fn) => fn(),
      register(meta, component) { slots.set(meta.name, { component, inject: meta.inject }); return () => {}; },
    },
  };
  mod.apply({ inject: (_deps, fn) => fn(scope) });
  const titleSlot = slots.get('sidebar.right.pane.tab.title');
  assert.ok(titleSlot, 'title slot must be registered');

  // useTabInfo intentionally calls a real React Hook so conditional calls in LazyPlanTitleSlot would throw.
  const useStatefulTabInfo = () => {
    const [tab] = React.useState({
      visible: true,
      title: 'Pending Plan',
      navigation: { address: 'dsh-resource://plan/s1/call-first' },
    });
    return { tab };
  };
  const titleProps = {
    ...titleSlot.inject('s1'),
    t,
    useTabInfo: useStatefulTabInfo,
    useResource: () => ({
      status: 'live',
      value: { title: 'First Submitted Plan', markdown: '# First Submitted Plan\n\nBody' },
    }),
  };

  await withFakeGlobals(doc, {}, async () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(React.createElement(titleSlot.component, titleProps));
      });
      assert.deepEqual(asyncRequests, ['./client.panel.js']);
      assert.equal(container.textContent, 'Pending Plan');
      assert.equal(container.querySelector('.dbp-icon'), null);

      await act(async () => {
        resolvePanel();
        await Promise.resolve();
      });

      const icon = container.querySelector('.dbp-icon');
      assert.ok(icon, 'loaded PlanTitleSlot must render the document icon wrapper');
      assert.equal(
        icon.querySelector('[data-file-glyph]')?.getAttribute('data-file-glyph'),
        'implementation_plan.md',
        'loaded PlanTitleSlot must render the plan file icon',
      );
      assert.equal(container.textContent, 'First Submitted Plan');
    } finally {
      act(() => root.unmount());
    }
  });
});
