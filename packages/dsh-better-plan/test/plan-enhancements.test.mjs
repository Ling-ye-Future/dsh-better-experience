import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as JsxRuntime from 'react/jsx-runtime';
import * as ReactDom from 'react-dom';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { Config, apply as applyHost } from '../index.js';
import {
  PLAN_GUIDANCE_SECTION,
  applyPlanGuidance,
  buildPlanGuidance,
  isPlanModeActive,
} from '../src/plan-guidance.js';
import { fileSession, parsePlanAddress, planLink } from '../src/plan-data.js';
import { annotationCodeRange, annotationLimits, wholeAnnotationAnchor, matchPlanReview, normalizePlanRange, readPlanSelection, selectionPopupPosition } from '../src/plan-annotations.js';
import { extractLanguageFromClassName, hasMermaidFence, hasUiPreviewFence, isMermaidLanguage } from '../src/mermaid-blocks.js';
import {
  MAX_UI_PREVIEW_ITEMS, MAX_UI_PREVIEW_SOURCE, isUiPreviewLanguage, parseUiPreviewSpec, shouldRenderUiPreviewFence, uiPreviewCanvasRows, uiPreviewKey,
} from '../src/ui-preview-spec.js';
import { buildPreviewLabels, translatePreviewLabel } from '../src/ui-preview-labels.js';
import { sanitizeSvg } from '../src/mermaid-sanitize.js';
import { acceptFrameMessage, disposeMermaidFrame, renderMermaidDiagram, resetMermaidFrameForTests, setMermaidFrameRendererForTests } from '../src/mermaid-frame.js';

const require = createRequire(import.meta.url);
const enLocale = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'));
const zhLocale = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'));

async function loadBundledModule(relativePath, { externals, onAsync, EventSource } = {}) {
  const code = await readFile(new URL(relativePath, import.meta.url), 'utf8');
  let registered;
  const asyncRequests = [];
  const window = {
    __ModuleLoader__: {
      load(entry) {
        registered = entry;
      },
    },
  };
  const customRequire = (name) => {
    if (externals && Object.hasOwn(externals, name)) return externals[name];
    throw new Error(`Unexpected external import: ${name}`);
  };
  const syncChunks = new Map();
  if (relativePath === '../lib/client.js') {
    for (const chunkFile of ['./client.panel.js', './client.markdown.js']) {
      const chunkCode = await readFile(new URL(`../lib/${chunkFile.slice(2)}`, import.meta.url), 'utf8');
      let chunkReg;
      const prevLoader = window.__ModuleLoader__;
      window.__ModuleLoader__ = { load(e) { chunkReg = e; } };
      try {
        runInNewContext(chunkCode, {
          window,
          EventSource,
          globalThis,
          URL,
          setTimeout,
          clearTimeout,
          console,
        });
      } finally {
        window.__ModuleLoader__ = prevLoader;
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
  customRequire.async = Object.assign((spec) => {
    const sync = materializeSync(spec);
    if (sync !== undefined) return Promise.resolve(sync);
    asyncRequests.push(spec);
    if (onAsync) return onAsync(spec);
    return Promise.reject(new Error(`Unexpected async chunk load: ${spec}`));
  }, { getSync: materializeSync });
  runInNewContext(code, {
    window,
    EventSource,
    globalThis: globalThis,
    URL,
    setTimeout,
    clearTimeout,
    console,
  });
  assert.ok(registered, `Bundle ${relativePath} should register via __ModuleLoader__.load`);
  const mod = registered.factory(customRequire);
  return { mod, registered, asyncRequests };
}

function createMockMount({ lang = 'en', sessions, tabOverrides = {} } = {}) {
  const slots = new Map();
  const dictionaries = new Map();
  let registeredTab;
  const disposers = [];
  const localeMap = lang === 'zh' ? zhLocale.ui : enLocale.ui;

  const betterSidebar = {
    version: '0.32.1',
    fileIcon: (name) => `icon:${name}`,
    openFileCalls: [],
    openFile(scope, path, title, opts) {
      this.openFileCalls.push({ scope, path, title, opts });
    },
  };

  const scope = {
    betterSidebar,
    sessions,
    uiSession: {},
    get(key) {
      return key === 'sessions' ? sessions : undefined;
    },
    locale: {
      register(ns, map) {
        dictionaries.set(ns, map);
        return () => dictionaries.delete(ns);
      },
      bind(ns) {
        return (key) => dictionaries.get(ns)?.[lang]?.[key] ?? localeMap[key] ?? key;
      },
    },
    slots: {
      inject(slotName, factory) {
        const entry = factory();
        // The Chat fence slot is a hoc list: several keyed layers can coexist,
        // so each is also addressable by "slot#key" like the host dispatches it.
        slots.set(slotName, entry);
        if (entry?.meta?.key) slots.set(slotName + '#' + entry.meta.key, entry);
        return () => {
          slots.delete(slotName);
          if (entry?.meta?.key) slots.delete(slotName + '#' + entry.meta.key);
        };
      },
      register(meta, Component) {
        return { meta, Component };
      },
    },
    sidebarRightTabs: {
      get: (kind) => (kind === 'plan' ? { id: '@deepseek-ai/dsh-client-ui-plan' } : undefined),
      subscribe: () => () => {},
      register(def) {
        registeredTab = def;
        return () => { registeredTab = undefined; };
      },
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };

  return {
    scope,
    slots,
    dictionaries,
    getRegisteredTab: () => registeredTab,
    betterSidebar,
    render({ markdown, title = 'Plan', address = 'dsh-resource://plan/session-1/call-1', seatSessionId = 'session-1', params } = {}) {
      const bodyEntry = slots.get('sidebar.right.pane.tab');
      const titleEntry = slots.get('sidebar.right.pane.tab.title');
      assert.ok(bodyEntry && titleEntry, 'Body and title slots must be registered');
      const t = scope.locale.bind('betterPlan');
      const hooks = {
        useTabInfo: () => ({
          tab: {
            title,
            navigation: { address, params },
            ...tabOverrides,
          },
        }),
        useResource: (reqAddr) => (
          reqAddr
            ? { status: 'live', value: { title, markdown } }
            : { status: 'idle' }
        ),
      };
      const bodyProps = {
        ...hooks,
        t,
        ...bodyEntry.meta.inject(seatSessionId),
      };
      const titleProps = {
        ...hooks,
        t,
        ...titleEntry.meta.inject(seatSessionId),
      };
      return {
        bodyHtml: renderToStaticMarkup(React.createElement(bodyEntry.Component, bodyProps)),
        titleHtml: renderToStaticMarkup(React.createElement(titleEntry.Component, titleProps)),
      };
    },
  };
}

test('planLink resolves workspace-contained file:// URLs, absolute paths, and line ranges safely', () => {
  const winCwd = 'D:\\work\\repo';
  const posixCwd = '/srv/projects/repo';

  assert.deepEqual(
    planLink('file:///d:/work/repo/src/auth.ts#L12-L34', { cwd: winCwd }),
    { kind: 'file', path: 'src/auth.ts', line: 12, lineEnd: 34 },
  );
  assert.deepEqual(
    planLink('file://localhost/D:/work/repo/README.md#L5', { cwd: winCwd }),
    { kind: 'file', path: 'README.md', line: 5 },
  );
  assert.deepEqual(
    planLink('D:/work/repo/src/index.js#L1-L9', { cwd: winCwd }),
    { kind: 'file', path: 'src/index.js', line: 1, lineEnd: 9 },
  );
  assert.deepEqual(
    planLink('/srv/projects/repo/cmd/main.go#L40-L88', { cwd: posixCwd }),
    { kind: 'file', path: 'cmd/main.go', line: 40, lineEnd: 88 },
  );
  assert.deepEqual(
    planLink('src/app.ts#L7-L15'),
    { kind: 'file', path: 'src/app.ts', line: 7, lineEnd: 15 },
  );
  assert.deepEqual(
    planLink('././src/app.ts#L3'),
    { kind: 'file', path: 'src/app.ts', line: 3 },
  );
  assert.deepEqual(
    planLink('src/./app.ts#L3'),
    { kind: 'file', path: 'src/app.ts', line: 3 },
  );
  assert.equal(planLink('./'), undefined);
  assert.equal(planLink('src/'), undefined);

  // Security rejections: reversed lines, outside cwd, prefix spoofing, remote host, smuggling, devices.
  assert.equal(planLink('src/app.ts#L15-L7'), undefined);
  assert.equal(planLink('src/app.ts#L0-L7'), undefined);
  assert.equal(planLink('file:///d:/work/other/secret.ts', { cwd: winCwd }), undefined);
  assert.equal(planLink('file:///d:/work/repo2/secret.ts', { cwd: winCwd }), undefined);
  assert.equal(planLink('file:///d:/work/repo', { cwd: winCwd }), undefined);
  assert.equal(planLink('file:///d:/work/repo/../other/a.ts', { cwd: winCwd }), undefined);
  assert.equal(planLink('file://attacker/d:/work/repo/a.ts', { cwd: winCwd }), undefined);
  assert.equal(planLink('file:///d:/work/repo/a%2Fb.ts', { cwd: winCwd }), undefined);
  assert.equal(planLink('file:///d:/work/repo/CON.txt', { cwd: winCwd }), undefined);
  assert.equal(planLink('/srv/projects/other/main.go', { cwd: posixCwd }), undefined);
  assert.equal(planLink('file:///d:/work/repo/src/auth.ts'), undefined);
});

test('host plugin injects tiered Antigravity structure guidance only while Plan Mode is active', () => {
  const defaultConfig = Config();
  assert.equal(defaultConfig.planGuidance.get(), true);
  assert.equal(defaultConfig.customGuidance.get(), '');

  // Inactive when plan:policy is absent or blank.
  assert.equal(isPlanModeActive({ sections: [{ name: 'core:identity', text: 'hi' }] }), false);
  assert.equal(isPlanModeActive({ sections: [{ name: 'plan:policy', text: '   \n ' }] }), false);

  const nonPlanAssembly = { sections: [{ name: 'core:identity', text: 'hello' }] };
  assert.equal(applyPlanGuidance(nonPlanAssembly, { enabled: true }), false);
  assert.equal(nonPlanAssembly.sections.length, 1);

  // Active host hook with volatile toggle + custom guidance.
  let enabled = true;
  let custom = 'Always list rollback commands.';
  let listener;
  let disposed = false;

  const ctx = {
    inject(deps, cb) {
      if (!deps.includes('systemPrompt')) return;
      cb({
        on(event, fn) {
          assert.equal(event, 'system-prompt/assemble');
          listener = fn;
          return () => { disposed = true; };
        },
        effect(factory) {
          return factory();
        },
      });
    },
  };

  applyHost(ctx, {
    planGuidance: { get: () => enabled },
    customGuidance: { get: () => custom },
  });
  assert.ok(listener, 'Host plugin should subscribe to system-prompt/assemble');

  const planAssembly = {
    sections: [
      { name: 'core:identity', text: 'DSH' },
      { name: 'plan:policy', text: 'Plan mode policy rules' },
      { name: 'tools:list', text: 'Tools' },
    ],
  };

  let nextCalled = false;
  listener(planAssembly, {}, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(planAssembly.sections.length, 4);
  assert.equal(planAssembly.sections[2].name, PLAN_GUIDANCE_SECTION);
  assert.match(planAssembly.sections[2].text, /L0/);
  assert.match(planAssembly.sections[2].text, /L1\/L2/);
  assert.match(planAssembly.sections[2].text, /Goal Description/);
  assert.match(planAssembly.sections[2].text, /\[NEW\]/);
  assert.match(planAssembly.sections[2].text, /Verification Plan/);
  assert.match(planAssembly.sections[2].text, /Always list rollback commands\./);

  // Idempotent on repeated pass.
  listener(planAssembly, {}, () => {});
  assert.equal(planAssembly.sections.length, 4);

  // Disabled via volatile config toggle does not inject on fresh assemblies.
  enabled = false;
  const disabledAssembly = { sections: [{ name: 'plan:policy', text: 'Plan mode active' }] };
  listener(disabledAssembly, {}, () => {});
  assert.equal(disabledAssembly.sections.length, 1);

  // Build output truncation check.
  const built = buildPlanGuidance('   ');
  assert.equal(built.includes('Project-specific'), false);
  assert.equal(disposed, false);
});

test('client renders badges, highlighting, pending formula source, and workspace cwd links', async () => {
  const { mod, asyncRequests } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
  });

  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          'session-1': { cwd: 'D:\\work\\repo' },
        },
      }),
    },
  };

  const mounted = createMockMount({ lang: 'en', sessions });
  mod.apply({
    inject: (_deps, fn) => fn(mounted.scope),
  });

  const md = [
    '# [NEW] Implement Planner Renderer',
    '',
    '[MODIFY] Update [handler](file:///d:/work/repo/src/handler.ts#L10-L24), [upper](FILE:///d:/work/repo/src/upper.ts#L2), and [docs](D:/work/repo/README.md#L3).',
    '',
    '[DELETE] Keep inline literal `[DELETE]` unbadged, block [escape](file:///d:/outside/secret.ts).',
    '',
    'Inline formula $E = mc^2$ and CJK $\\text{延迟} < 10\\text{ms}$.',
    '',
    '$$',
    '\\sum_{i=1}^{n} x_i = S_n',
    '$$',
    '',
    '```ts',
    'export function greet(name: string) {',
    '  return `hi ${name}`;',
    '}',
    '```',
    '',
    '```',
    'plain block',
    '```',
  ].join('\n');

  const { bodyHtml, titleHtml } = mounted.render({ markdown: md, title: 'Demo Plan' });

  // Title preserves Better Sidebar fileIcon integration.
  assert.match(titleHtml, /Demo Plan/);

  // Server rendering shows pending source without requesting either chunk.
  assert.deepEqual(asyncRequests, []);

  // Action badges render cleanly while inline code literal stays plain code.
  assert.match(bodyHtml, /<span class="dbp-action-badge" data-action="new">NEW<\/span>/);
  assert.match(bodyHtml, /<span class="dbp-action-badge" data-action="modify">MODIFY<\/span>/);
  assert.match(bodyHtml, /<span class="dbp-action-badge" data-action="delete">DELETE<\/span>/);
  assert.match(bodyHtml, /<code>\[DELETE\]<\/code>/);

  // Syntax highlighting + code header UI.
  assert.match(bodyHtml, /class="dbp-code-block"/);
  assert.match(bodyHtml, /<span class="dbp-code-lang">ts<\/span>/);
  assert.match(bodyHtml, /class="hljs-keyword"/);
  assert.match(bodyHtml, />Wrap<\/button>/);
  assert.match(bodyHtml, />Copy<\/button>/);
  assert.match(bodyHtml, /<span class="dbp-code-lang">Code<\/span>/);

  assert.match(bodyHtml, /<code class="language-math math-inline">E = mc\^2<\/code>/);
  assert.match(bodyHtml, /<code class="language-math math-display">/);
  assert.doesNotMatch(bodyHtml, /class="katex"|data:font\/woff2;base64,/);

  // Workspace-contained file:// & absolute links become buttons, escapes become inert spans.
  assert.match(bodyHtml, /<button type="button" class="dbp-file-link" title="src\/handler\.ts#L10-L24">handler<\/button>/);
  assert.match(bodyHtml, /<button type="button" class="dbp-file-link" title="src\/upper\.ts#L2">upper<\/button>/);
  assert.match(bodyHtml, /<button type="button" class="dbp-file-link" title="README\.md#L3">docs<\/button>/);
  assert.match(bodyHtml, /<span>escape<\/span>/);

  // Subagent & temporary plan-review tabs never use session cwd even if sessions store has cwd.
  const reviewRender = mounted.render({
    address: 'dsh-resource://plan-review/session-1/req-1',
    params: { planReview: { title: 'Review', markdown: '[handler](file:///d:/work/repo/src/handler.ts#L1)' } },
  });
  assert.match(reviewRender.bodyHtml, /<span>handler<\/span>/);

  const subagentRender = mounted.render({
    address: 'dsh-resource://plan/subagent/session-1/child-1/one-shot/call-2',
    markdown: '[handler](file:///d:/work/repo/src/handler.ts#L1)',
  });
  assert.match(subagentRender.bodyHtml, /<span>handler<\/span>/);
});

test('Mermaid blocks stay lazy-loaded in client.js and render cleanly via client.mermaid.js chunk', async () => {
  const { mod: clientMod, asyncRequests } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
  });
  const mounted = createMockMount({ lang: 'zh' });
  clientMod.apply({ inject: (_deps, fn) => fn(mounted.scope) });

  const mermaidMd = [
    '```mermaid',
    'graph TD',
    '  Start --> Done',
    '```',
  ].join('\n');

  // Server rendering leaves the pending card without fetching the chunk.
  const pending = mounted.render({ markdown: mermaidMd });
  assert.match(pending.bodyHtml, /class="dbp-mermaid-card"/);
  assert.match(pending.bodyHtml, /正在渲染图表/);
  assert.match(pending.bodyHtml, /Start --&gt; Done/);
  assert.equal(asyncRequests.length, 0);

  // Verify real lazy chunk `lib/client.mermaid.js` registers cleanly with chunk metadata & ReactDOM external.
  const { mod: mermaidMod, registered } = await loadBundledModule('../lib/client.mermaid.js', {
    externals: { react: React, 'react/jsx-runtime': JsxRuntime, 'react-dom': ReactDom },
  });
  assert.equal(registered.id, '@local/dsh-better-plan');
  assert.equal(registered.chunk, 'client.mermaid.js');
  assert.equal(typeof mermaidMod.MermaidBlock, 'function');
  assert.match(mermaidMod.mermaidCss, /\.dbp-mermaid-modal/);

  // Verify inlined Mermaid iframe HTML inside client.mermaid.js contains no unescaped </script> breakouts.
  const mermaidBundleSource = await readFile(new URL('../lib/client.mermaid.js', import.meta.url), 'utf8');
  assert.match(mermaidBundleSource, /mermaid-frame-ready/);
  assert.doesNotMatch(mermaidBundleSource, /<script>[\s\S]*<\/script>[\s\S]*<\/script><\/body>/);

  // Verify helpers for Mermaid detection, frame message validation, and SVG sanitization.
  assert.equal(isMermaidLanguage('mermaid'), true);
  assert.equal(isMermaidLanguage('MERMAIDJS'), true);
  assert.equal(isMermaidLanguage('mmd'), true);
  assert.equal(isMermaidLanguage('typescript'), false);
  assert.equal(extractLanguageFromClassName('hljs language-mermaid'), 'mermaid');
  assert.equal(hasMermaidFence('```mmd\nA-->B\n```'), true);
  assert.equal(hasMermaidFence('```ts\nconst mermaid = 1;\n```'), false);

  const fakeWin = { postMessage() {} };
  assert.deepEqual(
    acceptFrameMessage({ source: fakeWin, origin: 'null', data: { type: 'mermaid-result', id: 1, svg: '<svg/>' } }, fakeWin),
    { kind: 'result', id: 1, svg: '<svg/>' },
  );
  assert.equal(
    acceptFrameMessage({ source: fakeWin, origin: 'https://evil.example', data: { type: 'mermaid-result', id: 1, svg: '<svg/>' } }, fakeWin),
    null,
  );

  // Test renderMermaidDiagram seam + clean up.
  setMermaidFrameRendererForTests((code, theme) => `<svg data-theme="${theme}"><text>${code}</text></svg>`);
  try {
    const out = await renderMermaidDiagram('A-->B', 'dark');
    assert.match(out, /data-theme="dark"/);
  } finally {
    resetMermaidFrameForTests();
  }

  // Verify concurrent frame failure recovery and no permanent lockup after transient failures.
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Blob: globalThis.Blob,
    URL: globalThis.URL,
    html: globalThis.__MERMAID_FRAME_HTML__,
  };
  const listeners = new Set();
  let frameSeq = 0;
  let forceTimeoutOnce = true;
  const dispatchMessage = (event) => {
    for (const fn of [...listeners]) fn(event);
  };
  globalThis.__MERMAID_FRAME_HTML__ = '<html></html>';
  globalThis.Blob = class MockBlob {};
  globalThis.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} };
  globalThis.window = {
    setTimeout(fn, delay) {
      if (delay >= 30_000 && forceTimeoutOnce) {
        forceTimeoutOnce = false;
        return setTimeout(fn, 0);
      }
      return setTimeout(fn, delay);
    },
    clearTimeout,
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
  };
  globalThis.document = {
    body: {
      appendChild(iframe) {
        const mySeq = ++frameSeq;
        const win = {
          postMessage(msg) {
            // Keep mySeq 1 silent for the first request so its render timer fires while request 2 is also pending.
            if (mySeq === 1) return;
            queueMicrotask(() => {
              dispatchMessage({ source: win, origin: 'null', data: { type: 'mermaid-result', id: msg.id, svg: `<svg data-seq="${mySeq}">${msg.code}</svg>` } });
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
    const [r1, r2] = await Promise.all([
      renderMermaidDiagram('A-->B', 'default'),
      renderMermaidDiagram('C-->D', 'default'),
    ]);
    assert.match(r1, /<svg data-seq="2">A-->B<\/svg>/);
    assert.match(r2, /<svg data-seq="2">C-->D<\/svg>/);
    assert.equal(frameSeq, 2);

    // Exhaust retries for one call, then verify a later call still recovers cleanly.
    resetMermaidFrameForTests();
    const origAppend = globalThis.document.body.appendChild;
    let blockFrame = true;
    globalThis.document.body.appendChild = (iframe) => {
      if (!blockFrame) return origAppend(iframe);
      const win = {};
      iframe.contentWindow = win;
      queueMicrotask(() => {
        dispatchMessage({ source: win, origin: 'null', data: { type: 'mermaid-frame-ready' } });
        iframe.contentWindow = null;
      });
    };
    await assert.rejects(() => renderMermaidDiagram('X-->Y', 'default'), /mermaid frame unavailable/);
    blockFrame = false;
    const recovered = await renderMermaidDiagram('E-->F', 'default');
    assert.match(recovered, /<svg[^>]*>E-->F<\/svg>/);
  } finally {
    resetMermaidFrameForTests();
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.Blob = prevGlobals.Blob;
    globalThis.URL = prevGlobals.URL;
    globalThis.__MERMAID_FRAME_HTML__ = prevGlobals.html;
  }
});

test('sanitizeSvg fails closed without XML DOM and strips active content with XML DOM', () => {
  // Without DOMParser/XMLSerializer (bare SSR), sanitizeSvg fails closed.
  assert.equal(sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg"><text>Safe</text></svg>'), '');

  const buildMockDom = () => {
    class MockEl {
      constructor(localName, attributes = {}, children = [], textContent = '') {
        this.localName = localName;
        this._attrs = new Map(Object.entries(attributes));
        this.children = children;
        this.textContent = textContent;
        this.parent = null;
        for (const child of children) child.parent = this;
      }
      get attributes() {
        return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
      }
      removeAttribute(name) { this._attrs.delete(name); }
      setAttribute(name, value) { this._attrs.set(name, String(value)); }
      remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter(c => c !== this);
      }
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
      parseFromString(input) {
        if (!input.includes('<svg')) {
          const root = new MockEl('div');
          return { documentElement: root, querySelector: () => null, querySelectorAll: () => root.walk() };
        }
        const styleEl = new MockEl('style', {}, [], '/*c*/@\\69mport "https://evil.test/x.css"; .a { background: u\\72l(https://evil.test/p.png); marker-end: url(#arrow); } #id\\:1 { fill: red; }');
        const scriptEl = new MockEl('script', {}, [], 'alert(1)');
        const foreignEl = new MockEl('foreignObject', { width: '10' }, [new MockEl('div', {}, [], 'xss')]);
        const imageEl = new MockEl('image', { href: 'https://evil.test/i.png' });
        const setEl = new MockEl('set', { attributeName: 'href', to: 'javascript:alert(3)' });
        const pathEl = new MockEl('path', { d: 'M0 0L10 10', style: 'background:url(http://evil.test/1)' });
        const linkEl = new MockEl('a', { href: 'javascript:alert(2)', 'xlink:href': 'https://evil.test/' }, [pathEl]);
        const rectEl = new MockEl('rect', { width: '10', onclick: 'steal()' });
        const textEl = new MockEl('text', {}, [], 'Safe');
        const gEl = new MockEl('g', {}, [rectEl, textEl]);
        const root = new MockEl('svg', { xmlns: 'http://www.w3.org/2000/svg', onload: 'alert(1)' }, [styleEl, scriptEl, foreignEl, imageEl, setEl, linkEl, gEl]);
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
    return () => {
      globalThis.DOMParser = prevParser;
      globalThis.XMLSerializer = prevSerializer;
    };
  };

  const restore = buildMockDom();
  try {
    const cleaned = sanitizeSvg('<svg><rect/></svg>');
    assert.ok(cleaned.startsWith('<svg'));
    assert.doesNotMatch(cleaned, /<script|foreignObject|<image\b|<set\b|onload=|onclick=|javascript:|evil\.test|@import|@\\69mport/i);
    assert.match(cleaned, /url\(#arrow\)/);
    assert.match(cleaned, /#id\\:1/);
    assert.match(cleaned, /<text>Safe<\/text>/);
    assert.equal(sanitizeSvg('<div>not svg</div>'), '');
  } finally {
    restore();
  }
});

test('distribution files, manifest, and third-party notices match offline bundle contract', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.ok(pkg.peerDependencies?.['@deepseek-ai/schemastery']);
  assert.equal(pkg.exports['./client/math'], './lib/client.math.js');
  for (const requiredFile of ['index.js', 'lib/index.js', 'lib/client.js', 'lib/client.math.js', 'lib/client.mermaid.js', 'lib/THIRD-PARTY-NOTICES.txt']) {
    assert.ok(pkg.files.includes(requiredFile), `package.json files missing ${requiredFile}`);
  }
  const notices = await readFile(new URL('../lib/THIRD-PARTY-NOTICES.txt', import.meta.url), 'utf8');
  for (const dep of ['react-markdown', 'mdast-util-gfm', 'mdast-util-math', 'rehype-katex', 'katex', 'lowlight', 'highlight.js', 'mermaid']) {
    assert.ok(notices.includes(dep + '@'), `THIRD-PARTY-NOTICES.txt missing ${dep}`);
  }
  assert.match(notices, /KaTeX [\d.]+ fonts \(OFL-1\.1\)/);
  assert.equal(parsePlanAddress('dsh-resource://plan/s1/c1')?.kind, 'plan');
  assert.equal(fileSession(parsePlanAddress('dsh-resource://plan/s1/c1'), 's1'), 's1');
});

function createFakeDomHarness() {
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
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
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
      this.childNodes.splice(idx < 0 ? this.childNodes.length : idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    compareDocumentPosition(other) {
      if (this === other) return 0;
      if (other.contains?.(this)) return 10;
      if (this.contains(other)) return 20;
      let root = this;
      while (root.parentNode) root = root.parentNode;
      const order = [];
      const walk = (n) => { order.push(n); for (const c of n.childNodes) walk(c); };
      walk(root);
      const a = order.indexOf(this);
      const b = order.indexOf(other);
      if (a < 0 || b < 0) return 1;
      return a < b ? 4 : 2;
    }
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
    constructor(text, doc) { super(3, doc); this.nodeValue = String(text); }
    get length() { return this.nodeValue.length; }
    get textContent() { return this.nodeValue; }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, doc) {
      super(1, doc);
      this.tagName = tagName.toUpperCase();
      this.nodeName = this.tagName;
      this.localName = tagName.toLowerCase();
      this.attributesMap = new Map();
      this.style = {};
      this.dataset = {};
      this.tabIndex = 0;
      this.clientLeft = 0;
      this.clientTop = 0;
    }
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
    get textContent() { return this.childNodes.map(c => c.nodeType === 3 ? c.nodeValue : (c.textContent ?? '')).join(''); }
    get children() { return this.childNodes.filter(c => c.nodeType === 1); }
    get options() { return this.querySelectorAll('option'); }
    get clientWidth() { return this.className.includes('dbp-preview') ? 380 : 0; }
    get clientHeight() { return this.className.includes('dbp-preview') ? 600 : 0; }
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
      if (rest.includes(':not(:empty)')) {
        if (this.textContent === '') return false;
        rest = rest.replace(':not(:empty)', '');
      }
      const classes = rest.match(/\.[a-z0-9_-]+/gi) ?? [];
      rest = rest.replace(/\.[a-z0-9_-]+/gi, '');
      if (rest !== '') return false;
      const own = this.className.split(/\s+/);
      return classes.every(c => own.includes(c.slice(1)));
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const parts = raw.trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0 || !this.matchesSimple(parts[parts.length - 1])) return false;
        let cur = this.parentElement;
        for (let i = parts.length - 2; i >= 0; i--) {
          while (cur && !cur.matchesSimple(parts[i])) cur = cur.parentElement;
          if (!cur) return false;
          cur = cur.parentElement;
        }
        return true;
      });
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) { if (cur.matches(selector)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) { if (c.matches(selector)) out.push(c); walk(c); }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getBoundingClientRect() {
      if (this._rect) return this._rect;
      if (this.className.includes('dbp-preview')) return { left: 0, top: 0, right: 380, bottom: 600, width: 380, height: 600 };
      if (this.className.includes('dbp-annotations')) return { left: 0, top: 0, right: 380, bottom: 72, width: 380, height: 72 };
      if (this.className.includes('dbp-annotation-at-selection')) return { left: 0, top: 0, right: 120, bottom: 28, width: 120, height: 28 };
      return { left: 16, top: 120, right: 240, bottom: 140, width: 224, height: 20 };
    }
    focus() { this.ownerDocument.activeElement = this; }
    click() { this.dispatchEvent(Object.assign(new Event('click', { bubbles: true }), { button: 0 })); }
  }

  class FakeDoc extends EventTarget {
    constructor() {
      super();
      this.nodeType = 9;
      this._selection = null;
      this.defaultView = new EventTarget();
      this.defaultView.innerWidth = 400;
      this.defaultView.innerHeight = 600;
      this.defaultView.document = this;
      this.defaultView.Node = FakeNode;
      this.defaultView.Element = FakeElement;
      this.defaultView.HTMLElement = FakeElement;
      this.defaultView.HTMLIFrameElement = class HTMLIFrameElement extends FakeElement {};
      this.body = new FakeElement('body', this);
      this.body.parentNode = this;
      this.childNodes = [this.body];
    }
    createElement(tag) { return new FakeElement(tag, this); }
    createTextNode(t) { return new FakeText(t, this); }
    createRange() { return makeRange(this.body, 0, this.body, 0); }
    createElementNS(_ns, tag) { return new FakeElement(tag, this); }
    getSelection() { return this._selection; }
  }

  function makeRange(startContainer, startOffset, endContainer, endOffset, { rects = [{ left: 20, top: 140, right: 190, bottom: 160, width: 170, height: 20 }], intersects } = {}) {
    const build = (sN, sO, eN, eO) => ({
      startContainer: sN, startOffset: sO, endContainer: eN, endOffset: eO,
      get collapsed() { return this.startContainer === this.endContainer && this.startOffset === this.endOffset; },
      setStart(n, o) { this.startContainer = n; this.startOffset = o; },
      setStartBefore(n) { this.startContainer = n.parentNode; this.startOffset = n.parentNode.childNodes.indexOf(n); },
      setEnd(n, o) { this.endContainer = n; this.endOffset = o; },
      setEndAfter(n) { this.endContainer = n.parentNode; this.endOffset = n.parentNode.childNodes.indexOf(n) + 1; },
      cloneRange() { return build(this.startContainer, this.startOffset, this.endContainer, this.endOffset); },
      toString() {
        const s = this.startContainer, so = this.startOffset, e = this.endContainer, eo = this.endOffset;
        if (s === e) {
          if (s.nodeType === 3) return s.nodeValue.slice(so, eo);
          return s.childNodes.slice(so, eo).map(c => c.nodeType === 3 ? c.nodeValue : c.textContent).join('');
        }
        let out = '';
        let root = s;
        while (root.parentNode) root = root.parentNode;
        let started = false;
        const walk = (node) => {
          if (node === s) {
            started = true;
            if (node.nodeType === 3) { out += node.nodeValue.slice(so); return false; }
          }
          if (node === e) {
            if (node.nodeType === 3 && started) out += node.nodeValue.slice(0, eo);
            return true;
          }
          if (node.nodeType === 3 && started) out += node.nodeValue;
          for (let i = (node === s ? so : 0); i < node.childNodes.length; i++) {
            if (node === e && i >= eo) return true;
            if (walk(node.childNodes[i])) return true;
          }
          return false;
        };
        walk(root);
        return out;
      },
      intersectsNode(node) {
        if (intersects) return intersects(node, this);
        const startRel = this.startContainer.compareDocumentPosition(node);
        const endRel = this.endContainer.compareDocumentPosition(node);
        const nodeContainsStart = node.contains(this.startContainer);
        const nodeContainsEnd = node.contains(this.endContainer);
        if (nodeContainsStart || nodeContainsEnd) return !(this.endContainer === node && this.endOffset === 0);
        return Boolean(startRel & 4) && Boolean(endRel & 2);
      },
      getClientRects: () => rects,
      getBoundingClientRect: () => rects[0] ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    });
    return build(startContainer, startOffset, endContainer, endOffset);
  }

  return { FakeDoc, FakeElement, FakeText, makeRange };
}

async function withFakeBrowserGlobals(doc, fn) {
  const keys = ['window', 'document', 'Node', 'Element', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  const proto = doc.body.constructor.prototype;
  const nodeProto = Object.getPrototypeOf(proto);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.Node = nodeProto.constructor;
  globalThis.Element = proto.constructor;
  globalThis.HTMLElement = proto.constructor;
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete globalThis[k];
      else globalThis[k] = prev[k];
    }
  }
}

const mathSpec = './client.math.js';
const mermaidSpec = './client.mermaid.js';
const clientExternals = { react: React, 'react/jsx-runtime': JsxRuntime, 'react-dom': ReactDom };

async function loadPreviewChunks() {
  const [math, mermaid] = await Promise.all([
    loadBundledModule('../lib/client.math.js'),
    loadBundledModule('../lib/client.mermaid.js', { externals: { ...clientExternals, 'react-dom': ReactDom } }),
  ]);
  assert.equal(math.registered.id, '@local/dsh-better-plan');
  assert.equal(math.registered.chunk, 'client.math.js');
  assert.match(math.mod.mathCss, /data:font\/woff2;base64,/);
  assert.match(math.mod.mathCss, /\.dbp-preview\{counter-reset:katexEqnNo mmlEqnNo\}/);
  assert.doesNotMatch(math.mod.mathCss, /format\("woff"\)|format\("truetype"\)|(?:^|\})body\{/);
  return { [mathSpec]: math.mod, [mermaidSpec]: mermaid.mod };
}

async function withMountedPreview(onAsync, check) {
  const { mod, asyncRequests } = await loadBundledModule('../lib/client.js', { externals: clientExternals, onAsync });
  const mounted = createMockMount({ lang: 'zh' });
  mod.apply({ inject: (_deps, fn) => fn(mounted.scope) });
  const { meta, Component } = mounted.slots.get('sidebar.right.pane.tab');
  const { FakeDoc } = createFakeDomHarness();
  const doc = new FakeDoc();
  await withFakeBrowserGlobals(doc, async () => {
    const container = doc.body.appendChild(doc.createElement('div'));
    const root = createRoot(container);
    const render = (markdown, { call = 'call-1', visible = true } = {}) => act(async () => {
      root.render(React.createElement(Component, {
        ...meta.inject('session-1'),
        t: mounted.scope.locale.bind('betterPlan'),
        useTabInfo: () => ({ tab: { title: 'Plan', visible, navigation: { address: 'dsh-resource://plan/session-1/' + call } } }),
        useResource: () => ({ status: 'live', value: { title: 'Plan', markdown } }),
      }));
    });
    try {
      await check({ render, container, asyncRequests });
    } finally {
      await act(async () => root.unmount());
    }
    assert.equal(container.querySelectorAll('style').length, 0);
  });
}

test('Walkthrough opens its exact read-only plan and returns to the same report after a live update', async () => {
  let stream;
  class TrailStream extends EventTarget {
    constructor() { super(); stream = this; }
    emit(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    close() {}
  }
  const { mod } = await loadBundledModule('../lib/client.js', { externals: clientExternals, EventSource: TrailStream });
  const mounted = createMockMount();
  let tab;
  mounted.betterSidebar.registerTab = def => { tab = def; return () => {}; };
  mod.apply({ inject: (_deps, fn) => fn(mounted.scope) });
  const { FakeDoc } = createFakeDomHarness();
  const doc = new FakeDoc();
  const emit = payload => stream.emit({ sessionId: 'session-1', ...payload });
  const planCycles = [
    { cycleId: 'cycle-1', revisions: [{ rev: 2, callId: 'approved', title: 'Approved', markdown: '# Exact approved content' }] },
    { cycleId: 'cycle-2', revisions: [{ rev: 2, callId: 'other', title: 'Other', markdown: '# Unrelated current content' }] },
  ];
  const original = { id: 'one', turn: 1, title: 'First report', summaryMarkdown: '# First report body', planRef: { cycleId: 'cycle-1', rev: 2, callId: 'approved', title: 'Approved' } };
  emit({ type: 'plan/revision', planCycles });
  emit({ type: 'walkthrough/created', entry: original });
  await withFakeBrowserGlobals(doc, async () => {
    const container = doc.body.appendChild(doc.createElement('div'));
    const root = createRoot(container);
    const button = () => container.querySelector('.dbp-wt-meta button');
    const body = () => container.querySelector('.dbp-wt-body').textContent;
    try {
      await act(async () => root.render(React.createElement(tab.component, { scope: { sessionId: 'session-1' } })));
      assert.match(body(), /First report body/);
      assert.match(button().textContent, /Open linked plan/);
      await act(async () => button().click());
      assert.match(body(), /Exact approved content/);
      assert.doesNotMatch(body(), /Unrelated current content|First report body/);
      assert.equal(doc.activeElement, button());
      assert.equal(container.querySelector('.dbp-annotations'), null);
      await act(async () => emit({ type: 'walkthrough/created', entry: { id: 'two', turn: 2, title: 'Later report', summaryMarkdown: '# Later report body' } }));
      assert.match(body(), /Exact approved content/);
      await act(async () => button().click());
      assert.match(body(), /First report body/);
      assert.equal(doc.activeElement, button());
      await act(async () => emit({ type: 'plan/revision', planCycles: planCycles.slice(1) }));
      assert.equal(button(), null);
      assert.match(body(), /Plan version unavailable/);
      assert.doesNotMatch(body(), /Unrelated current content/);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

function countStyles(container, marker) {
  return container.querySelectorAll('style').filter(style => style.textContent.includes(marker)).length;
}

const fontMarker = 'data:font/woff2;base64,';
const mermaidStyleMarker = '.dbp-mermaid-modal';

test('mounted preview requests only the chunks indicated by parsed Markdown and injects each stylesheet once', async () => {
  const chunks = await loadPreviewChunks();
  const plain = 'Literal `$x$` and escaped \\$x\\$.\n\n~~~text\n$e = mc^2$\nmermaid\n~~~';
  const math = 'Inline $x + 1$ and $\\text{延迟} < 10\\text{ms}$.\n\n$$\ny^2\n$$\n\n~~~math\nz^3\n~~~';
  const mermaid = '~~~mermaidjs\ngraph TD\nA --> B\n~~~\n\n~~~mmd\ngraph TD\nC --> D\n~~~';
  for (const [markdown, expected] of [
    [plain, []],
    [math, [mathSpec]],
    [mermaid, [mermaidSpec]],
    [math + '\n\n' + mermaid, [mathSpec, mermaidSpec]],
  ]) {
    await withMountedPreview(spec => chunks[spec], async ({ render, container, asyncRequests }) => {
      await render(markdown);
      assert.deepEqual([...asyncRequests].sort(), expected);
      const usesMath = expected.includes(mathSpec);
      const usesMermaid = expected.includes(mermaidSpec);
      assert.equal(countStyles(container, fontMarker), Number(usesMath));
      assert.equal(countStyles(container, mermaidStyleMarker), Number(usesMermaid));
      assert.equal(container.querySelectorAll('.katex').length, usesMath ? 4 : 0);
      assert.equal(container.querySelectorAll('.katex-display').length, usesMath ? 2 : 0);
      const formulas = container.querySelectorAll('[data-dbp-annotation-kind="math"]');
      assert.equal(formulas.length, usesMath ? 4 : 0);
      if (usesMath) {
        assert.notEqual(formulas[0].dataset.dbpAnnotationOffsets, formulas[1].dataset.dbpAnnotationOffsets);
        assert.equal(formulas[0].dataset.dbpPlanLines, formulas[1].dataset.dbpPlanLines);
        assert.equal(wholeAnnotationAnchor(formulas[0], markdown).quote, '$x + 1$');
        assert.match(wholeAnnotationAnchor(formulas[2], markdown).quote, /^\$\$/);
        assert.match(wholeAnnotationAnchor(formulas[3], markdown).quote, /^~~~math/);
        assert.ok(formulas.every(formula => formula.querySelector('.katex')));
      }
      assert.equal(container.querySelector('.katex-error'), null);
      const diagrams = container.querySelectorAll('.dbp-mermaid-card');
      assert.equal(diagrams.length, usesMermaid ? 2 : 0);
      if (usesMermaid) {
        // Real Mermaid chunk, with frame execution unavailable in this DOM harness.
        assert.ok(diagrams.every(card => card.getAttribute('data-mermaid-block') === 'true'));
        assert.deepEqual(diagrams[0].querySelectorAll('button').map(button => button.textContent), ['图形', '源码', '复制']);
        assert.match(diagrams[0].textContent, /A --> B/);
        const source = wholeAnnotationAnchor(diagrams[0], markdown);
        await act(async () => diagrams[0].querySelectorAll('button')[1].click());
        assert.deepEqual(wholeAnnotationAnchor(diagrams[0], markdown), source);
      }
    });
  }
});

test('chunk failure leaves source, does not affect the other renderer, and retries on reopening', async () => {
  const chunks = await loadPreviewChunks();
  const markdown = 'Calculate $x+1$.\n\n~~~mermaid\ngraph TD\nA --> B\n~~~';
  const targets = container => container.querySelectorAll('[data-dbp-annotation-kind="math"],[data-dbp-annotation-kind="mermaid"]')
    .map(block => wholeAnnotationAnchor(block, markdown));
  let mathAttempts = 0;
  let resolveRetry;
  let resolveMermaid;
  const retry = new Promise(resolve => { resolveRetry = resolve; });
  const initialMermaid = new Promise(resolve => { resolveMermaid = resolve; });
  await withMountedPreview(spec => {
    if (spec === mermaidSpec) return initialMermaid;
    assert.equal(spec, mathSpec);
    return ++mathAttempts === 1 ? {} : retry;
  }, async ({ render, container, asyncRequests }) => {
    await render(markdown);
    assert.deepEqual([...asyncRequests].sort(), [mathSpec, mermaidSpec]);
    assert.equal(container.querySelector('code.math-inline')?.textContent, 'x+1');
    assert.equal(container.querySelector('.dbp-mermaid-card')?.getAttribute('data-mermaid-pending'), '');
    assert.equal(countStyles(container, mermaidStyleMarker), 0);
    const before = targets(container);
    assert.deepEqual(before.map(anchor => anchor.target.kind), ['math', 'mermaid']);
    await act(async () => resolveMermaid(chunks[mermaidSpec]));
    assert.deepEqual(targets(container), before);
    assert.equal(container.querySelector('code.math-inline')?.textContent, 'x+1');
    assert.equal(container.querySelector('.dbp-mermaid-card')?.getAttribute('data-mermaid-block'), 'true');
    assert.equal(mathAttempts, 1, 'do not retry failed chunk while standing on the preview');

    await render('Plain plan with no renderer'); // Change content at the same address.
    assert.equal(countStyles(container, mermaidStyleMarker), 0);
    await render(markdown, { call: 'call-2' });
    assert.equal(mathAttempts, 2);
    assert.equal(container.querySelector('code.math-inline')?.textContent, 'x+1');
    await render(markdown, { call: 'call-2', visible: false });
    await act(async () => resolveRetry(chunks[mathSpec]));
    assert.equal(countStyles(container, fontMarker), 0, 'late chunk must not change a hidden preview');
    assert.equal(container.querySelector('code.math-inline')?.textContent, 'x+1');
    await render('Other tab', { call: 'call-3' });
    assert.equal(container.querySelectorAll('style').length, 1, 'switching documents removes optional styles');
    await render(markdown, { call: 'call-2' });
    assert.equal(container.querySelectorAll('.katex').length, 1);
    assert.deepEqual(targets(container), before);
    assert.equal(countStyles(container, fontMarker), 1);
    assert.equal(countStyles(container, mermaidStyleMarker), 1);
    assert.deepEqual([...asyncRequests].sort(), [mathSpec, mathSpec, mermaidSpec]);
  });

  await withMountedPreview(spec => {
    if (spec === mermaidSpec) return Promise.reject(new Error('chunk unavailable'));
    return chunks[spec];
  }, async ({ render, container, asyncRequests }) => {
    await render(markdown);
    assert.deepEqual([...asyncRequests].sort(), [mathSpec, mermaidSpec]);
    assert.equal(countStyles(container, mermaidStyleMarker), 0);
    const card = container.querySelector('.dbp-mermaid-card');
    assert.equal(card?.getAttribute('data-mermaid-fallback'), '');
    assert.equal(targets(container).length, 2);
    assert.match(card.querySelector('code').textContent, /A --> B/);
    assert.equal(container.querySelectorAll('.katex').length, 1);
  });
});

test('normalizePlanRange, readPlanSelection, and selectionPopupPosition handle Chromium boundaries and clipped panes', () => {
  const { FakeDoc, makeRange } = createFakeDomHarness();
  const doc = new FakeDoc();
  const article = doc.createElement('article');
  const h1 = doc.createElement('h1');
  h1.textContent = 'Plan';
  const p0 = doc.createElement('p');
  p0.setAttribute('data-dbp-plan-lines', '2:2');
  const p0Text = doc.createTextNode('Clean paragraph.');
  p0.appendChild(p0Text);
  const nl0 = doc.createTextNode('\n');
  const h2 = doc.createElement('h2');
  const h2Text = doc.createTextNode('Section Two');
  h2.appendChild(h2Text);
  const p1 = doc.createElement('p');
  p1.setAttribute('data-dbp-plan-lines', '3:4');
  const p1Text = doc.createTextNode('First paragraph ');
  const katex = doc.createElement('span');
  katex.className = 'katex';
  const katexText = doc.createTextNode('x+1');
  katex.appendChild(katexText);
  p1.appendChild(p1Text);
  p1.appendChild(katex);
  const nl1 = doc.createTextNode('\n');
  const nl2 = doc.createTextNode('\n');
  const p2 = doc.createElement('p');
  p2.setAttribute('data-dbp-plan-lines', '8:8');
  const p2Text = doc.createTextNode('Second paragraph');
  p2.appendChild(p2Text);
  const pAfterClean = doc.createElement('p');
  pAfterClean.setAttribute('data-dbp-plan-lines', '9:9');
  const pAfterText = doc.createTextNode('Tail paragraph.');
  pAfterClean.appendChild(pAfterText);
  const pre = doc.createElement('pre');
  pre.textContent = 'const a = 1;';
  for (const child of [h1, p0, nl0, h2, p1, nl1, nl2, p2, pAfterClean, pre]) article.appendChild(child);

  const sel = range => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range });
  // Chromium triple-click / block-boundary endOffset === 0 ending at following heading, newline, or next block.
  for (const [endNode, endOffset] of [[h2, 0], [h2Text, 0], [nl0, 0]]) {
    assert.deepEqual(readPlanSelection(article, sel(makeRange(p0Text, 0, endNode, endOffset))),
      { anchor: { lineStart: 2, lineEnd: 2, quote: 'Clean paragraph.' } });
  }
  assert.deepEqual(readPlanSelection(article, sel(makeRange(p1Text, 0, katexText, 0))),
    { anchor: { lineStart: 3, lineEnd: 4, quote: 'First paragraph' } });
  // Selecting past p1 across embedded .katex to end at nl1 stays rejected.
  assert.equal(readPlanSelection(article, sel(makeRange(p1Text, 0, nl1, 0))).error, 'annotationSelectionInvalid');
  // Element boundary (article, index) and trailing startOffset === length both resolve cleanly.
  assert.deepEqual(readPlanSelection(article, sel(makeRange(nl2, 0, p2Text, 6))), { anchor: { lineStart: 8, lineEnd: 8, quote: 'Second' } });
  assert.deepEqual(readPlanSelection(article, sel(makeRange(p2Text, p2Text.length, pAfterText, 4))), { anchor: { lineStart: 9, lineEnd: 9, quote: 'Tail' } });
  assert.deepEqual(readPlanSelection(article, sel(makeRange(article, 7, article, 8))), { anchor: { lineStart: 8, lineEnd: 8, quote: 'Second paragraph' } });

  // Actual cross-block, heading, code-block, and formula intersections remain rejected.
  assert.equal(readPlanSelection(article, sel(makeRange(p1Text, 0, h2Text, 3))).error, 'annotationSelectionInvalid');
  assert.equal(readPlanSelection(article, sel(makeRange(p1Text, 0, p2Text, 2))).error, 'annotationSelectionInvalid');
  assert.equal(readPlanSelection(article, sel(makeRange(h1.firstChild, 0, h1.firstChild, 4))).error, 'annotationSelectionInvalid');
  assert.equal(readPlanSelection(article, sel(makeRange(pre.firstChild, 0, pre.firstChild, 5))).error, 'annotationSelectionInvalid');
  assert.equal(readPlanSelection(article, sel(makeRange(katexText, 0, katexText, 3))).error, 'annotationSelectionInvalid');
  for (const className of ['math-inline', 'katex-error']) {
    katex.className = className;
    assert.equal(readPlanSelection(article, sel(makeRange(katexText, 0, katexText, 3))).error, 'annotationSelectionInvalid');
  }
  assert.equal(typeof normalizePlanRange, 'function');

  // selectionPopupPosition clips scrolled multi-line selections and clamps viewport-filling boxes.
  const view = { left: 100, right: 390, top: 160, bottom: 520 };
  const btn = { width: 115, height: 30 };
  const multi = [
    { left: 120, right: 360, top: 120, bottom: 150, width: 240, height: 30 }, // scrolled under header
    { left: 120, right: 260, top: 180, bottom: 205, width: 140, height: 25 },
  ];
  assert.deepEqual(selectionPopupPosition(multi, view, btn), { left: 145, top: 211 });
  assert.deepEqual(selectionPopupPosition([{ left: 120, right: 350, top: 165, bottom: 515, width: 230, height: 350 }], view, btn), { left: 235, top: 484 });
  assert.equal(selectionPopupPosition([{ left: 120, right: 260, top: 110, bottom: 158, width: 140, height: 48 }], view, btn), undefined);
  assert.equal(selectionPopupPosition(multi, { ...view, right: 220 }, btn), undefined);
});

test('PlanBody binds the injected live session status and shows drag-stable floating prompts', async () => {
  const { mod } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
  });
  const markdown = ['# Plan title', '', 'Alpha paragraph.', '', '## Beta heading', '',
    '~~~js', 'const x = 1;', '  return x;', '~~~', '', 'Omega paragraph.', '',
    '> [!TIP]', '> A useful hint.', '', '| Header | Header |', '| --- | --- |', '| same | same |', '| x | |'].join('\n');
  const targetAddress = 'dsh-resource://plan/session-1/call%3A1';
  let cardState = { channel: 'waterfall', closed: false };
  const cardListeners = new Set();
  const pending = {
    kind: 'plan-review', key: 'req-key-1', sessionId: 'session-1',
    questions: [{ id: 'plan-review', detail: markdown, intent: { kind: 'plan-review', approve: 'Approve', callId: 'call:1' },
      options: [{ label: 'Approve' }, { label: 'Keep planning' }] }],
    subscribe: fn => { cardListeners.add(fn); return () => cardListeners.delete(fn); },
    snapshot: () => cardState,
    answer: async () => {},
  };
  let statusMap = new Map();
  const listeners = new Set();
  const sessionStatus = {
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    getSnapshot: () => statusMap,
  };
  const scope = {
    betterSidebar: { version: '0.32.1', fileIcon: () => 'file', openFile: () => {} },
    get uiSession() {
      // Cordis checks the exported service inject list, not the package manifest.
      if (!mod.inject.includes('uiSession')) throw new Error('cannot get property "uiSession" without inject');
      return { sessionStatus };
    },
    get: key => key === 'uiSession' ? { sessionStatus } : undefined,
    sidebarRightTabs: {
      get: k => k === 'plan' ? { id: '@deepseek-ai/dsh-client-ui-plan' } : undefined,
      subscribe: () => () => {},
      register: () => () => {},
    },
    locale: { register: () => () => {}, bind: () => key => key },
    effect: fn => fn(),
    inject: (_deps, fn) => fn(scope),
    slots: {
      slots: new Map(),
      inject: (_name, fn) => fn(),
      register(def, Comp) { this.slots.set(def.name, { def, Comp }); return () => this.slots.delete(def.name); },
    },
  };
  mod.apply(scope);
  const { def, Comp } = scope.slots.slots.get('sidebar.right.pane.tab');
  const injectedProps = def.inject('session-1');
  assert.equal(injectedProps.sessionStatus, sessionStatus);

  const { FakeDoc, makeRange } = createFakeDomHarness();
  const doc = new FakeDoc();
  await withFakeBrowserGlobals(doc, () => {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);
    const commonProps = {
      ...injectedProps,
      useTabInfo: () => ({ tab: { title: 'Plan', visible: true, navigation: { address: targetAddress } } }),
      useResource: () => ({ status: 'live', value: { title: 'Plan title', markdown } }),
      t: key => enLocale.ui[key] ?? key,
    };

    // The preview may already be mounted before its review is published.
    act(() => { root.render(React.createElement(Comp, commonProps)); });
    const initialArticle = container.querySelector('.dbp-document');
    assert.ok(initialArticle);
    assert.equal(container.querySelector('.dbp-annotations'), null);

    act(() => {
      statusMap = new Map([['session-1', { pendingInteraction: pending }]]);
      for (const listener of [...listeners]) listener();
    });
    assert.equal(container.querySelector('.dbp-document'), initialArticle);
    assert.ok(container.querySelector('.dbp-annotations'), 'Toolbar follows the published review without remounting the plan');

    const article = container.querySelector('.dbp-document');
    const paras = article.querySelectorAll('p');
    const h2 = article.querySelector('h2');
    const pre = article.querySelector('pre');
    const alphaText = paras[0].firstChild;
    article._rect = { left: 0, top: 80, right: 380, bottom: 550, width: 380, height: 470 };
    const named = (label) => container.querySelectorAll('button').find(button => button.textContent === label);
    const add = named(enLocale.ui.annotationAdd);
    const tip = article.querySelector('blockquote p[data-dbp-annotation-kind]');
    const hover = element => element.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', buttons: 0 }));
    act(() => hover(tip));
    const whole = container.querySelector('.dbp-annotation-whole');
    assert.equal(whole?.getAttribute('data-tone'), 'tip');
    assert.equal(whole.getAttribute('aria-label'), enLocale.ui.annotationWholeBlock);
    const plus = whole.querySelector('svg');
    assert.equal(plus.getAttribute('aria-hidden'), 'true');
    assert.equal(plus.getAttribute('viewBox'), '0 0 12 12');
    assert.equal(plus.querySelector('path').getAttribute('d'), 'M2 6h8M6 2v8');
    assert.equal(plus.querySelector('path').getAttribute('stroke'), 'currentColor');
    act(() => hover(whole));
    assert.equal(container.querySelector('.dbp-annotation-whole'), whole);
    act(() => whole.click());
    assert.equal(container.querySelector('.dbp-annotation-editor blockquote').textContent, wholeAnnotationAnchor(tip, markdown).quote);
    assert.equal(doc.activeElement, container.querySelector('textarea'));
    act(() => named(enLocale.ui.annotationCancel).click());
    act(() => hover(h2));
    assert.equal(container.querySelectorAll('.dbp-annotation-whole').length, 1);
    act(() => container.querySelector('.dbp-preview').dispatchEvent(new Event('scroll')));
    assert.equal(container.querySelector('.dbp-annotation-whole'), null);

    act(() => add.click());
    const chooser = container.querySelector('.dbp-annotation-chooser');
    assert.ok(chooser);
    assert.equal(doc.activeElement, chooser.querySelector('select'));
    const change = (select, option) => {
      select.value = option.getAttribute('value');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const allTargets = chooser.querySelector('select');
    const tableOption = allTargets.options.find(option => option.textContent.startsWith(enLocale.ui.table + ' ·'));
    assert.ok(tableOption);
    act(() => change(allTargets, tableOption));
    const tableTargets = chooser.querySelectorAll('select')[1];
    const cellOption = tableTargets.options.find(option => option.textContent.startsWith('Cell 2:2'));
    assert.ok(cellOption);
    assert.ok(tableTargets.options.some(option => option.textContent.startsWith('Cell 3:2')), 'explicit empty source cell');
    const cell = article.querySelectorAll('td')[1];
    const cellAnchor = wholeAnnotationAnchor(cell, markdown);
    assert.equal(cellAnchor.target.column, 2);
    act(() => change(tableTargets, cellOption));
    act(() => named(enLocale.ui.annotationNext).click());
    assert.equal(container.querySelector('.dbp-annotation-editor blockquote').textContent, cellAnchor.quote);
    act(() => named(enLocale.ui.annotationCancel).click());
    act(() => add.click());
    act(() => doc.activeElement.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true }), { key: 'Escape' })));
    assert.equal(container.querySelector('.dbp-annotation-chooser'), null);
    assert.equal(doc.activeElement, add);
    const activeDraft = injectedProps.getAnnotationDraft(pending);
    act(() => activeDraft.save(cellAnchor, 'check second cell'));
    assert.match(container.querySelector('.dbp-annotation-location').getAttribute('aria-label'), /Cell 2:2/);
    cell.setAttribute('tabindex', '0');
    act(() => container.querySelector('.dbp-annotation-location').click());
    assert.equal(cell.hasAttribute('data-dbp-annotation-located'), true);
    assert.equal(article.querySelectorAll('td')[0].hasAttribute('data-dbp-annotation-located'), false);
    assert.equal(cell.getAttribute('tabindex'), '0');
    act(() => activeDraft.remove(activeDraft.getSnapshot().entries[0]));

    // 2. Drag deferral: selectionchange during active drag does not pop quote/button until pointerup.
    act(() => {
      article.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true }), { button: 0 }));
      doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => makeRange(alphaText, 0, alphaText, 5) };
      doc.dispatchEvent(new Event('selectionchange'));
    });
    assert.equal(container.querySelector('.dbp-annotation-at-selection'), null);
    assert.equal(container.querySelector('.dbp-annotation-quote'), null);

    act(() => { doc.dispatchEvent(Object.assign(new Event('pointerup', { bubbles: true }), { button: 0 })); });
    const addBtn = container.querySelector('button.dbp-annotation-at-selection');
    assert.ok(addBtn, 'Add annotation button should appear beside valid selection after pointerup');
    assert.equal(addBtn.textContent, enLocale.ui.annotationAdd);
    assert.ok(addBtn.style.left?.endsWith('px') && addBtn.style.top?.endsWith('px'));
    assert.equal(container.querySelector('.dbp-annotation-quote blockquote')?.textContent, 'Alpha');

    // 3. Keyboard access preserves the captured excerpt after focus collapses selection.
    act(() => {
      doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Tab' }));
      doc._selection = { isCollapsed: true, rangeCount: 0 };
      doc.dispatchEvent(new Event('selectionchange'));
      add.focus();
      add.click();
    });
    assert.equal(container.querySelector('.dbp-annotation-editor blockquote').textContent, 'Alpha');
    assert.equal(container.querySelector('.dbp-annotation-chooser'), null);
    act(() => named(enLocale.ui.annotationCancel).click());
    const code = pre.querySelector('code');
    const codeStart = code.firstChild.firstChild;
    let codeEnd = code.lastChild;
    while (codeEnd.firstChild) codeEnd = codeEnd.firstChild;
    const selectionOf = range => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range });
    const codeExcerpt = readPlanSelection(article, selectionOf(makeRange(codeStart, 0, codeEnd, codeEnd.length))).anchor;
    assert.equal(codeExcerpt.quote, 'const x = 1;\n  return x;');
    assert.deepEqual(codeExcerpt.target.codeRange, { startOffset: 0, endOffset: codeExcerpt.quote.length });
    assert.equal(annotationCodeRange(pre.parentElement, codeExcerpt.target.codeRange).toString(), codeExcerpt.quote);
    assert.equal(readPlanSelection(article, selectionOf(makeRange(h2.firstChild, 0, h2.firstChild, 4))).anchor.quote, 'Beta');
    for (const badRange of [
      makeRange(alphaText, 0, paras[1].firstChild, 5),
      makeRange(article.querySelectorAll('td')[0].firstChild, 0, cell.firstChild, 2),
    ]) {
      act(() => {
        doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => badRange };
        doc.dispatchEvent(new Event('selectionchange'));
      });
      const hintEl = container.querySelector('.dbp-annotation-at-selection.dbp-annotation-at-selection-hint');
      assert.equal(container.querySelector('button.dbp-annotation-at-selection'), null);
      assert.ok(hintEl, 'Floating invalid-selection reason hint should render beside unsupported selection');
      assert.equal(hintEl.textContent, enLocale.ui.annotationSelectionInvalid);
      assert.ok(hintEl.style.left?.endsWith('px'));
    }

    act(() => add.click());
    assert.ok(container.querySelector('.dbp-annotation-chooser'), 'invalid selection opens the same target picker');
    act(() => named(enLocale.ui.annotationCancel).click());

    // 4. Over-length quote and count-limit selections render corresponding floating hints.
    const longRange = makeRange(alphaText, 0, alphaText, alphaText.length);
    longRange.toString = () => 'x'.repeat(annotationLimits.quote + 1);
    act(() => {
      doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => longRange };
      doc.dispatchEvent(new Event('selectionchange'));
    });
    assert.equal(container.querySelector('.dbp-annotation-at-selection-hint')?.textContent, enLocale.ui.annotationQuoteLimit);

    const draft = injectedProps.getAnnotationDraft(pending);
    act(() => {
      for (let i = 0; i < annotationLimits.count; i++) draft.save({ lineStart: 3, lineEnd: 3, quote: `q${i}` }, `note ${i}`);
      doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => makeRange(alphaText, 0, alphaText, 5) };
      doc.dispatchEvent(new Event('selectionchange'));
    });
    assert.equal(container.querySelector('.dbp-annotation-at-selection-hint')?.textContent, enLocale.ui.annotationCountLimit);

    // A settlement can close the card before the session registry withdraws it.
    act(() => {
      cardState = { channel: 'waterfall', closed: true };
      for (const listener of [...cardListeners]) listener();
    });
    assert.equal(container.querySelector('.dbp-annotations'), null);
    assert.equal(container.querySelector('.dbp-document'), initialArticle);
    act(() => { root.unmount(); });
    assert.equal(listeners.size, 0);
    assert.equal(cardListeners.size, 0);
  });
});

test('sanitizeSvg blocks CSS hex-escape whitespace bypasses, image-set, quoted parens, and global selector leaks', () => {
  class MockEl {
    constructor(localName, attributes = {}, children = [], textContent = '') {
      this.localName = localName;
      this._attrs = new Map(Object.entries(attributes));
      this.children = children;
      this.textContent = textContent;
      this.parent = null;
      for (const child of children) child.parent = this;
    }
    get attributes() {
      return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    getAttribute(name) { return this._attrs.get(name) ?? null; }
    removeAttribute(name) { this._attrs.delete(name); }
    setAttribute(name, value) { this._attrs.set(name, String(value)); }
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);
    }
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
    parseFromString(cssPayload) {
      const styleEl = new MockEl('style', {}, [], cssPayload);
      const useInternal = new MockEl('use', { href: '#node-icon', 'xlink:href': '#node-icon' });
      const useExternal = new MockEl('use', { href: 'https://evil.test/sprite.svg#x' });
      const anchorFrag = new MockEl('a', { href: '#node-icon' }, [new MockEl('text', {}, [], 'Label')]);
      const rectInline = new MockEl('rect', {
        style: 'background: u\\72 l("https://evil.test/a(1).png"); mask-image: -webkit-image-set("https://evil.test/m.png" 1x); fill: url(#grad-1)',
      });
      const root = new MockEl('svg', { id: 'dbp-mmd-7', xmlns: 'http://www.w3.org/2000/svg' }, [
        styleEl, useInternal, useExternal, anchorFrag, rectInline,
      ]);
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
    const cssAttack = [
      '@\\69 mport "https://evil.test/space-escape.css";',
      '@\\69 mport"https://evil.test/no-space.css";',
      '@font-face { font-family: x; src: url("https://evil.test/f.woff2"); }',
      'body .dsh-approve { display: none !important; }',
      '.card { background: u\\72 l(https://evil.test/beacon.png); background-image: image-set("https://evil.test/set.png" 1x); filter: url("https://evil.test/f(1).svg#x"); marker-end: url("#arrow-end"); }',
      '#dbp-mmd-7 .node { stroke: #333; }',
    ].join('\n');

    const cleaned = sanitizeSvg(cssAttack);
    assert.doesNotMatch(cleaned, /evil\.test|image-set|@font-face|@\s*\\?69/i);
    assert.match(cleaned, /#dbp-mmd-7 \.dsh-approve/);
    assert.doesNotMatch(cleaned, /(?:^|[}\s])body\s+\.dsh-approve/);
    assert.match(cleaned, /url\("#arrow-end"\)/);
    assert.match(cleaned, /fill:\s*url\(#grad-1\)/);
    assert.match(cleaned, /<use href="#node-icon" xlink:href="#node-icon"><\/use>/);
    assert.match(cleaned, /<use><\/use>/);
    assert.match(cleaned, /<a><text>Label<\/text><\/a>/);
  } finally {
    globalThis.DOMParser = prevParser;
    globalThis.XMLSerializer = prevSerializer;
  }
});

test('planLink supports extensionless root files, POSIX special-char cwds, extended Windows paths, and WSL cwds', () => {
  assert.deepEqual(planLink('LICENSE'), { kind: 'file', path: 'LICENSE', line: undefined });
  assert.deepEqual(planLink('Makefile#L1-L5'), { kind: 'file', path: 'Makefile', line: 1, lineEnd: 5 });
  assert.deepEqual(planLink('Dockerfile#L12'), { kind: 'file', path: 'Dockerfile', line: 12 });
  assert.deepEqual(planLink('bin_runner#L8'), { kind: 'file', path: 'bin_runner', line: 8 });
  assert.equal(planLink('topic'), undefined);

  const posixSpecialCwd = '/home/dev/c#work/100%:run/repo';
  assert.deepEqual(
    planLink('file:///home/dev/c%23work/100%25:run/repo/src/main.rs#L9', { cwd: posixSpecialCwd }),
    { kind: 'file', path: 'src/main.rs', line: 9 },
  );
  assert.equal(planLink('file:///home/dev/c%23work/100%25:run/repo/CON.txt', { cwd: posixSpecialCwd }), undefined);

  assert.deepEqual(
    planLink('file:///d:/work/repo/src/a.ts#L2', { cwd: '\\\\?\\D:\\work\\repo' }),
    { kind: 'file', path: 'src/a.ts', line: 2 },
  );

  const wslCwd = '\\\\wsl.localhost\\Ubuntu\\home\\u\\repo';
  assert.deepEqual(
    planLink('file://wsl.localhost/Ubuntu/home/u/repo/src/lib.py#L4-L6', { cwd: wslCwd }),
    { kind: 'file', path: 'src/lib.py', line: 4, lineEnd: 6 },
  );
  assert.equal(planLink('file://attacker/Ubuntu/home/u/repo/src/lib.py', { cwd: wslCwd }), undefined);
  assert.equal(planLink('file://wsl.localhost/Ubuntu/Home/u/repo/src/lib.py', { cwd: wslCwd }), undefined);
});

test('readPlanSelection handles Chromium triple-clicks in loose and nested lists', () => {
  const { FakeDoc, makeRange } = createFakeDomHarness();
  const doc = new FakeDoc();
  const article = doc.createElement('article');
  const ul = doc.createElement('ul');
  article.appendChild(ul);

  // Loose list item with two paragraphs separated by inter-block "\n" text nodes.
  const looseLi = doc.createElement('li');
  looseLi.setAttribute('data-dbp-plan-lines', '1:4');
  looseLi.appendChild(doc.createTextNode('\n'));
  const lp1 = doc.createElement('p');
  lp1.setAttribute('data-dbp-plan-lines', '1:1');
  const lp1Text = doc.createTextNode('Loose paragraph one.');
  lp1.appendChild(lp1Text);
  looseLi.appendChild(lp1);
  looseLi.appendChild(doc.createTextNode('\n'));
  const lp2 = doc.createElement('p');
  lp2.setAttribute('data-dbp-plan-lines', '3:4');
  const lp2Text = doc.createTextNode('Loose paragraph two.');
  lp2.appendChild(lp2Text);
  looseLi.appendChild(lp2);
  looseLi.appendChild(doc.createTextNode('\n'));
  ul.appendChild(looseLi);

  // Nested list item with parent text and two sub-items.
  const parentLi = doc.createElement('li');
  parentLi.setAttribute('data-dbp-plan-lines', '6:8');
  const parentText = doc.createTextNode('Parent task');
  parentLi.appendChild(parentText);
  const subUl = doc.createElement('ul');
  subUl.appendChild(doc.createTextNode('\n'));
  const child1 = doc.createElement('li');
  child1.setAttribute('data-dbp-plan-lines', '7:7');
  const child1Text = doc.createTextNode('First subtask');
  child1.appendChild(child1Text);
  subUl.appendChild(child1);
  subUl.appendChild(doc.createTextNode('\n'));
  const child2 = doc.createElement('li');
  child2.setAttribute('data-dbp-plan-lines', '8:8');
  const child2Text = doc.createTextNode('Second subtask');
  child2.appendChild(child2Text);
  subUl.appendChild(child2);
  subUl.appendChild(doc.createTextNode('\n'));
  parentLi.appendChild(subUl);
  ul.appendChild(parentLi);

  const sel = range => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range });
  assert.deepEqual(
    readPlanSelection(article, sel(makeRange(lp1Text, 0, lp2Text, 0))),
    { anchor: { lineStart: 1, lineEnd: 1, quote: 'Loose paragraph one.' } },
  );
  assert.deepEqual(
    readPlanSelection(article, sel(makeRange(child1Text, 0, child2Text, 0))),
    { anchor: { lineStart: 7, lineEnd: 7, quote: 'First subtask' } },
  );
  assert.deepEqual(
    readPlanSelection(article, sel(makeRange(parentText, 0, child1Text, 0))),
    { anchor: { lineStart: 6, lineEnd: 8, quote: 'Parent task' } },
  );
});

test('host middleware handles downstream plan:policy and matchPlanReview handles disambiguated multi-option reviews', async () => {
  let listener;
  applyHost({
    inject(_deps, cb) {
      cb({
        on(_event, fn) { listener = fn; return () => {}; },
        effect: fn => fn(),
      });
    },
  }, {});

  // Sync downstream registration of plan:policy (with an earlier blank placeholder).
  const syncAssembly = { sections: [{ name: 'plan:policy', text: '   ' }, { name: 'core:id', text: 'DSH' }] };
  listener(syncAssembly, {}, () => {
    syncAssembly.sections.push({ name: 'plan:policy', text: 'Active downstream policy' });
    return 'sync-ok';
  });
  assert.equal(syncAssembly.sections[2].name, 'plan:policy');
  assert.equal(syncAssembly.sections[3].name, PLAN_GUIDANCE_SECTION);

  // Async downstream registration of plan:policy.
  const asyncAssembly = { sections: [{ name: 'core:id', text: 'DSH' }] };
  const asyncResult = await listener(asyncAssembly, {}, async () => {
    await Promise.resolve();
    asyncAssembly.sections.push({ name: 'plan:policy', text: 'Async policy' });
    return 'async-ok';
  });
  assert.equal(asyncResult, 'async-ok');
  assert.equal(asyncAssembly.sections[1].name, 'plan:policy');
  assert.equal(asyncAssembly.sections[2].name, PLAN_GUIDANCE_SECTION);

  // Multi-option review disambiguated via intent.revise vs ambiguous failure.
  const target = parsePlanAddress('dsh-resource://plan/s1/c1');
  const makeMultiPending = (intentExtra) => ({
    kind: 'plan-review', key: 'k1', sessionId: 's1',
    questions: [{
      id: 'q1', detail: '# Plan',
      intent: { kind: 'plan-review', approve: 'Approve', callId: 'c1', ...intentExtra },
      options: [{ label: 'Approve' }, { label: 'Approve & auto-edit' }, { label: 'Keep planning' }],
    }],
    subscribe: () => () => {}, snapshot: () => ({ channel: 'waterfall', closed: false }), answer: async () => {},
  });
  assert.equal(matchPlanReview(makeMultiPending({}), target, 's1', '# Plan'), undefined);
  assert.equal(matchPlanReview(makeMultiPending({ revise: 'Keep planning' }), target, 's1', '# Plan')?.label, 'Keep planning');
});

test('Mermaid frame disposes listeners cleanly, aborts queued stale renders, and isolates hung diagram retries', async () => {
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Blob: globalThis.Blob,
    URL: globalThis.URL,
    html: globalThis.__MERMAID_FRAME_HTML__,
  };
  const listeners = new Set();
  const appendedFrames = [];
  const dispatchMessage = (event) => {
    for (const fn of [...listeners]) fn(event);
  };
  globalThis.__MERMAID_FRAME_HTML__ = '<html></html>';
  globalThis.Blob = class MockBlob {};
  globalThis.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} };
  globalThis.window = {
    setTimeout(fn, delay) {
      if (delay >= 30_000) return setTimeout(fn, 5);
      return setTimeout(fn, delay);
    },
    clearTimeout,
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
  };
  const postedCodes = [];
  globalThis.document = {
    body: {
      appendChild(iframe) {
        appendedFrames.push(iframe);
        const win = {
          postMessage(msg) {
            postedCodes.push(msg.code);
            if (msg.code === 'HANG') return;
            queueMicrotask(() => {
              dispatchMessage({ source: win, origin: 'null', data: { type: 'mermaid-result', id: msg.id, svg: `<svg>${msg.code}</svg>` } });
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
      return {
        removed: false,
        setAttribute() {},
        remove() { this.removed = true; },
        style: {},
      };
    },
  };

  try {
    const abortCtrl = new AbortController();
    const p1 = renderMermaidDiagram('HANG', 'default');
    const pAborted = renderMermaidDiagram('STALE', 'dark', { signal: abortCtrl.signal });
    const p2 = renderMermaidDiagram('GOOD-->OK', 'default');
    abortCtrl.abort();

    const results = await Promise.allSettled([p1, pAborted, p2]);
    assert.equal(results[0].status, 'rejected');
    assert.match(results[0].reason.message, /mermaid frame unavailable/);
    assert.equal(results[1].status, 'rejected');
    assert.equal(results[1].reason.name, 'AbortError');
    assert.ok(!postedCodes.includes('STALE'), 'aborted queued render must not be sent to iframe');
    assert.equal(results[2].status, 'fulfilled');
    assert.equal(results[2].value, '<svg>GOOD-->OK</svg>');

    assert.equal(listeners.size, 1);
    disposeMermaidFrame();
    assert.equal(listeners.size, 0, 'disposeMermaidFrame must detach window message listener');
    assert.ok(appendedFrames.every(f => f.removed));
  } finally {
    resetMermaidFrameForTests();
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.Blob = prevGlobals.Blob;
    globalThis.URL = prevGlobals.URL;
    globalThis.__MERMAID_FRAME_HTML__ = prevGlobals.html;
  }
});

test('preview preserves :first-child order, guards file-link drag selection, clears click-collapsed excerpts, and scrolls section anchors in-container', async () => {
  const chunks = await loadPreviewChunks();
  const { mod } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
    onAsync: spec => chunks[spec],
  });
  const markdown = [
    '# Plan Title',
    '',
    'Jump to [验证计划](#验证计划) or inspect [Makefile](Makefile#L1-L5).',
    '',
    'Inline formula $x + 1$.',
    '',
    '## 验证计划',
    '',
    'Verify everything works.',
  ].join('\n');

  const cardState = { channel: 'waterfall', closed: false };
  const pending = {
    kind: 'plan-review', key: 'req-ux-1', sessionId: 'session-1',
    questions: [{
      id: 'plan-review', detail: markdown,
      intent: { kind: 'plan-review', approve: 'Approve', callId: 'call-1' },
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    }],
    subscribe: () => () => {},
    snapshot: () => cardState,
    answer: async () => {},
  };
  const sessionStatus = {
    subscribe: () => () => {},
    getSnapshot: () => new Map([['session-1', { pendingInteraction: pending }]]),
  };
  const mounted = createMockMount({ lang: 'zh' });
  mounted.scope.uiSession = { sessionStatus };
  mod.apply({ inject: (_deps, fn) => fn(mounted.scope) });
  const { meta, Component } = mounted.slots.get('sidebar.right.pane.tab');

  const { FakeDoc, makeRange } = createFakeDomHarness();
  const doc = new FakeDoc();
  await withFakeBrowserGlobals(doc, async () => {
    const container = doc.body.appendChild(doc.createElement('div'));
    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Component, {
        ...meta.inject('session-1'),
        t: mounted.scope.locale.bind('betterPlan'),
        useTabInfo: () => ({ tab: { title: 'Plan', visible: true, navigation: { address: 'dsh-resource://plan/session-1/call-1' } } }),
        useResource: () => ({ status: 'live', value: { title: 'Plan', markdown } }),
      }));
    });

    // 1. Optional math <style> is outside <article.dbp-document>, keeping <h1> as :first-child.
    const article = container.querySelector('.dbp-document');
    assert.equal(countStyles(container, fontMarker), 1);
    assert.equal(article.children[0]?.localName, 'h1');

    // 2. Section anchor link (#验证计划) scrolls .dbp-preview cleanly with preventDefault() and avoids sticky header.
    const preview = container.querySelector('.dbp-preview');
    preview.scrollTop = 0;
    const sectionHeading = article.querySelector('h2');
    assert.ok(sectionHeading?.getAttribute('id')?.startsWith('dbp-'));
    sectionHeading._rect = { left: 16, top: 320, right: 240, bottom: 344, width: 224, height: 24 };
    const jumpAnchor = article.querySelector('a');
    assert.equal(jumpAnchor?.getAttribute('href'), '#' + sectionHeading.getAttribute('id'));
    const clickEv = Object.assign(new Event('click', { bubbles: true, cancelable: true }), { button: 0 });
    act(() => { jumpAnchor.dispatchEvent(clickEv); });
    assert.equal(clickEv.defaultPrevented, true);
    assert.equal(preview.scrollTop, 320 - 72 - 8);

    // 3. Drag-selecting text inside PlanFileLink does NOT open the file; collapsed click DOES open the file.
    const fileBtn = article.querySelector('button.dbp-file-link');
    assert.ok(fileBtn);
    const btnText = fileBtn.firstChild;
    doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => makeRange(btnText, 0, btnText, 4) };
    act(() => { fileBtn.click(); });
    assert.equal(mounted.betterSidebar.openFileCalls.length, 0);

    doc._selection = { isCollapsed: true, rangeCount: 0 };
    act(() => { fileBtn.click(); });
    assert.equal(mounted.betterSidebar.openFileCalls.length, 1);
    assert.equal(mounted.betterSidebar.openFileCalls[0].path, 'Makefile');

    // 4. Clicking inside already-selected paragraph text collapses selection on mouseup -> clears sticky toolbar quote.
    const verifyPara = article.querySelectorAll('p')[2];
    const verifyText = verifyPara.firstChild;
    act(() => {
      article.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true }), { button: 0 }));
      doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => makeRange(verifyText, 0, verifyText, 6) };
      doc.dispatchEvent(new Event('selectionchange'));
      doc.dispatchEvent(Object.assign(new Event('pointerup', { bubbles: true }), { button: 0 }));
    });
    assert.equal(container.querySelector('.dbp-annotation-quote blockquote')?.textContent, 'Verify');

    // Simulate click inside selected text: pointerdown -> pointerup (still uncollapsed) -> mouseup collapses -> selectionchange.
    act(() => {
      article.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true }), { button: 0 }));
      doc.dispatchEvent(Object.assign(new Event('pointerup', { bubbles: true }), { button: 0 }));
      doc._selection = { isCollapsed: true, rangeCount: 1, getRangeAt: () => makeRange(verifyText, 2, verifyText, 2) };
      doc.dispatchEvent(new Event('selectionchange'));
    });
    assert.equal(container.querySelector('.dbp-annotation-quote'), null);

    await act(async () => root.unmount());
  });
});

test('Better Plan supports flow-diagram guidance, lazy client.flow.js rendering, safe node file jumps, and block annotations', async () => {
  const guidanceText = buildPlanGuidance();
  assert.match(guidanceText, /```flow-diagram/);
  assert.match(guidanceText, /```mermaid/);

  const { hasFlowDiagramFence, isFlowDiagramLanguage } = await import('../src/mermaid-blocks.js');
  assert.equal(isFlowDiagramLanguage('flow-diagram'), true);
  assert.equal(isFlowDiagramLanguage('agy-flow'), true);
  assert.equal(isFlowDiagramLanguage('mermaid'), false);
  assert.equal(hasFlowDiagramFence('Plan:\n```flow-diagram\n{}\n```'), true);

  const externals = {
    react: React,
    'react/jsx-runtime': JsxRuntime,
    'react-dom': ReactDom,
  };
  const { mod: flowChunk } = await loadBundledModule('../lib/client.flow.js', { externals });
  assert.equal(typeof flowChunk.FlowDiagramBlock, 'function');
  assert.equal(typeof flowChunk.flowDiagramCss, 'string');

  const { mod: clientMod, asyncRequests } = await loadBundledModule('../lib/client.js', {
    externals,
    onAsync: async (spec) => {
      if (spec === './client.flow.js') return flowChunk;
      throw new Error(`Unexpected chunk: ${spec}`);
    },
  });

  const fixtureRepoDir = path.join(os.tmpdir(), 'dsh-plan-flow-repo').replace(/\\/g, '/');
  const outsideSecretFile = path.join(os.tmpdir(), 'dsh-plan-outside-secret.ts').replace(/\\/g, '/');
  const mounted = createMockMount({
    lang: 'zh',
    sessions: {
      list: {
        getSnapshot: () => ({ byId: { 'session-1': { cwd: fixtureRepoDir } } }),
        subscribe: () => () => {},
      },
    },
  });
  clientMod.apply({
    inject(_deps, cb) {
      cb(mounted.scope);
    },
  });

  const planMd = [
    '# 架构迁移计划',
    '',
    '```flow-diagram',
    JSON.stringify({
      title: '鉴权拓扑',
      views: [
        { id: 'all', label: '全景', badge: '2 列' },
        { id: 'hot', label: '热路径' },
      ],
      columns: [
        {
          id: 'c1',
          title: '入口',
          nodes: [
            { id: 'gate', title: '网关路由', file: 'src/router.ts#L10-L22', paths: ['hot'] },
            { id: 'bad', title: '越界路径', file: outsideSecretFile },
          ],
        },
        {
          id: 'c2',
          title: '核心',
          nodes: [{ id: 'core', title: '业务执行', paths: ['hot'] }],
        },
      ],
      edges: [{ from: 'gate', to: 'core', tone: 'success', paths: ['hot'] }],
    }),
    '```',
  ].join('\n');

  const { Component, meta } = mounted.slots.get('sidebar.right.pane.tab');
  const { FakeDoc } = createFakeDomHarness();
  const doc = new FakeDoc();
  await withFakeBrowserGlobals(doc, async () => {
    const container = doc.body.appendChild(doc.createElement('div'));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(React.createElement(Component, {
          ...meta.inject('session-1'),
          t: mounted.scope.locale.bind('betterPlan'),
          useTabInfo: () => ({ tab: { title: 'Plan', visible: true, navigation: { address: 'dsh-resource://plan/session-1/call-1' } } }),
          useResource: () => ({ status: 'live', value: { title: 'Plan', markdown: planMd } }),
        }));
      });
      await act(async () => {
        await Promise.resolve();
      });

      assert.deepEqual(asyncRequests, ['./client.flow.js']);
      const card = container.querySelector('.dbf-card');
      assert.ok(card, 'Expected rendered .dbf-card after lazy chunk load');
      assert.equal(card.getAttribute('data-dbp-annotation-kind'), 'flow-diagram');

      // Only safe workspace-contained node file renders a jump button; outside path is blocked!
      const fileButtons = container.querySelectorAll('button.dbf-node-file');
      assert.equal(fileButtons.length, 1);
      assert.match(fileButtons[0].textContent, /router\.ts#L10-L22/);
      act(() => { fileButtons[0].click(); });
      assert.equal(mounted.betterSidebar.openFileCalls.length, 1);
      const call = mounted.betterSidebar.openFileCalls[0];
      assert.equal(call.scope?.sessionId, 'session-1');
      assert.equal(call.path, 'src/router.ts');
      assert.equal(call.title, undefined);
      assert.equal(call.opts?.line, 10);
      assert.equal(call.opts?.lineEnd, 22);

      // Whole-block annotation anchor resolves cleanly for flow-diagram
      const anchor = wholeAnnotationAnchor(card, planMd);
      assert.equal(anchor?.target?.kind, 'flow-diagram');
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test('ui-preview specs keep one declarative contract, bounded inputs, and a stated version', () => {
  assert.equal(isUiPreviewLanguage('ui-preview'), true);
  assert.equal(isUiPreviewLanguage('UI-Preview'), true);
  assert.equal(isUiPreviewLanguage('flow-diagram'), false);
  assert.equal(hasUiPreviewFence('Plan:\n```ui-preview\n{}\n```'), true);
  assert.equal(hasUiPreviewFence('Plan:\n```flow-diagram\n{}\n```'), false);

  const spec = {
    id: 'checkpoints', version: 'v2', title: '主会话检查点', layout: 'grid', maxRows: 3,
    note: '已定位 · 定时巡检第 1 次',
    items: [
      { label: '发送记录 · 定时巡检', value: '3', badge: '静默注入', tone: 'warning', selected: true },
      { label: '定位到会话', tone: 'info' },
    ],
  };
  const parsed = parseUiPreviewSpec(JSON.stringify(spec));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.spec.id, 'checkpoints');
  assert.equal(parsed.spec.version, 'v2');
  assert.equal(parsed.spec.layout, 'grid');
  assert.equal(parsed.spec.items[0].tone, 'warning');
  assert.equal(parsed.spec.items[0].selected, true);
  assert.equal(uiPreviewKey(parsed.spec), 'checkpoints@v2');
  // A bounded canvas: never taller than the declared maximum, never shorter than the content.
  assert.equal(uiPreviewCanvasRows(parsed.spec), 2);
  assert.equal(uiPreviewCanvasRows({ ...parsed.spec, items: new Array(6).fill({ label: 'x' }) }), 3);

  // Every rejection degrades locally with a stated reason instead of throwing.
  assert.equal(parseUiPreviewSpec('').ok, false);
  assert.equal(parseUiPreviewSpec('{').ok, false);
  assert.equal(parseUiPreviewSpec('[]').ok, false);
  assert.match(parseUiPreviewSpec('{"version":"v1","items":[{"label":"a"}]}').error, /"id"/);
  assert.match(parseUiPreviewSpec('{"id":"a","items":[{"label":"a"}]}').error, /"version"/);
  assert.match(parseUiPreviewSpec('{"id":"a","version":"v1","items":[]}').error, /items/);
  assert.match(parseUiPreviewSpec(JSON.stringify({ id: 'a', version: 'v1', items: [{ value: '1' }] })).error, /"label"/);
  assert.equal(
    parseUiPreviewSpec(JSON.stringify({ id: 'a', version: 'v1', items: new Array(MAX_UI_PREVIEW_ITEMS + 1).fill({ label: 'x' }) })).ok,
    false,
  );
  assert.equal(parseUiPreviewSpec('x'.repeat(MAX_UI_PREVIEW_SOURCE + 1)).ok, false);
  assert.equal(parseUiPreviewSpec(JSON.stringify({ id: 'has space', version: 'v1', items: [{ label: 'a' }] })).ok, false);
  // Reject invalid identities rather than truncating two drafts to the same key.
  for (const identity of [{ id: 'x'.repeat(65), version: 'v1' }, { id: 'a', version: 'x'.repeat(25) }, { id: 1, version: 2 }]) {
    assert.equal(parseUiPreviewSpec(JSON.stringify({ ...identity, items: [{ label: 'a' }] })).ok, false);
  }

  // Unknown enum values fall back instead of failing the whole block.
  const lenient = parseUiPreviewSpec(JSON.stringify({
    id: 'a', version: 'v9', layout: 'nonsense', maxRows: 99, items: [{ label: 'a', tone: 'danger' }],
  }));
  assert.equal(lenient.ok, true);
  assert.equal(lenient.spec.layout, 'rows');
  assert.equal(lenient.spec.maxRows, 4);
  assert.equal(lenient.spec.items[0].tone, 'error');
});

test('plan and Chat render the same declarative preview, and Chat keeps streaming output quiet', async () => {
  const labels = buildPreviewLabels(key => key);
  assert.equal(labels.preview, 'Preview');
  assert.equal(translatePreviewLabel(key => (key === 'uiPreview' ? '界面预览' : key), 'preview'), '界面预览');
  assert.equal(typeof buildPreviewLabels(undefined).preview, 'string');
  // Both dictionaries define every key the preview surfaces read.
  for (const dict of [enLocale.ui, zhLocale.ui]) {
    for (const key of ['uiPreview', 'uiPreviewError', 'uiPreviewVersion', 'uiPreviewZoom']) {
      assert.equal(typeof dict[key], 'string', key);
    }
  }

  const body = JSON.stringify({
    id: 'checkpoints', version: 'v2', title: '主会话检查点',
    items: [
      { label: '发送记录 · 定时巡检', badge: '静默注入', tone: 'warning', selected: true },
      { label: '定位到会话' },
    ],
  });

  // One client bundle drives both surfaces, exactly like the shipped composition.
  const { mod } = await loadBundledModule('../lib/client.js', { externals: clientExternals });
  const mounted = createMockMount({ lang: 'zh' });
  mod.apply({ inject: (_deps, apply) => apply(mounted.scope) });

  // The plan renders the block inside the reviewed document.
  const { bodyHtml } = mounted.render({
    markdown: ['# 计划', '', '```ui-preview', body, '```'].join('\n'),
  });
  assert.match(bodyHtml, /data-ui-preview-block/);
  assert.match(bodyHtml, /data-preview-id="checkpoints"/);
  assert.match(bodyHtml, /data-preview-version="v2"/);
  assert.match(bodyHtml, /主会话检查点/);
  assert.match(bodyHtml, /data-ui-preview-canvas/);
  assert.match(bodyHtml, /data-selected/);
  assert.match(bodyHtml, /放大预览/);
  // The canvas is bounded by the shared row budget, not by document length.
  assert.match(bodyHtml, /data-rows="2"/);
  // Plan annotations keep working: the block carries the existing code-block
  // anchor, so the shipped whole-block and locate paths apply unchanged.
  assert.match(bodyHtml, /data-dbp-plan-lines="\d+:\d+"/);
  assert.match(bodyHtml, /data-dbp-annotation-kind="code"/);

  // Chat renders the very same contract through the host fence layer. The slot
  // is a keyed hoc list, so the layer is addressed by its dispatch key.
  const fence = mounted.slots.get('conversation.chat.markdown.fence#ui-preview');
  assert.ok(fence, 'Client bundle must register the Chat ui-preview fence layer');
  const chatBody = renderToStaticMarkup(React.createElement(fence.Component, {
    lang: 'ui-preview', code: body, streaming: false, children: null, t: key => key,
  }));
  assert.match(chatBody, /data-preview-id="checkpoints"/);
  assert.match(chatBody, /data-preview-version="v2"/);
  assert.match(chatBody, /data-rows="2"/);
  assert.equal(fence.meta.name, 'conversation.chat.markdown.fence');
  assert.equal(fence.meta.key, 'ui-preview');

  // While a fence streams, the host's plain code block stays: no error flash.
  const streaming = renderToStaticMarkup(React.createElement(fence.Component, {
    lang: 'ui-preview', code: '{"id":"a","versi', streaming: true, children: React.createElement('code', null, 'partial'), t: key => key,
  }));
  assert.equal(streaming, '<code>partial</code>');
  assert.equal(shouldRenderUiPreviewFence({ lang: 'ui-preview', code: body, streaming: true }), false);
  assert.equal(shouldRenderUiPreviewFence({ lang: 'ui-preview', code: body, streaming: false }), true);
  assert.equal(shouldRenderUiPreviewFence({ lang: 'flow-diagram', code: body, streaming: false }), false);
  assert.equal(shouldRenderUiPreviewFence({ lang: 'ui-preview', code: '   ', streaming: false }), false);

  // Other languages keep the host renderer untouched.
  const other = renderToStaticMarkup(React.createElement(fence.Component, {
    lang: 'ts', code: 'const a = 1', streaming: false, children: React.createElement('code', null, 'const a = 1'), t: key => key,
  }));
  assert.equal(other, '<code>const a = 1</code>');

  // Chat's flow-diagram layer loads the same shared renderer as the plan.
  const flowLayer = mounted.slots.get('conversation.chat.markdown.fence#flow-diagram');
  assert.ok(flowLayer, 'Client bundle must register the Chat flow-diagram fence layer');
  assert.equal(flowLayer.meta.key, 'flow-diagram');
  assert.equal(flowLayer.meta.id, '@local/dsh-better-plan/chat-fence/flow-diagram');

  // An unusable spec degrades to a stated error plus its source, never a crash.
  const bad = renderToStaticMarkup(React.createElement(fence.Component, {
    lang: 'ui-preview', code: '{"id":"a"}', streaming: false, children: null, t: key => key,
  }));
  assert.match(bad, /data-invalid/);
  // An untranslating binder falls back to the English copy instead of the raw key.
  assert.match(bad, /Could not read this preview\./);
  assert.match(bad, /requires a &quot;version&quot;/);
  assert.match(bad, /\{&quot;id&quot;:&quot;a&quot;\}/);
});

test('Chat renders the shared flow-diagram card with the same lazy chunk as the plan', async () => {
  const { mod: flowChunk } = await loadBundledModule('../lib/client.flow.js', { externals: clientExternals });
  const requested = [];
  const { mod } = await loadBundledModule('../lib/client.js', {
    externals: clientExternals,
    onAsync: async spec => {
      requested.push(spec);
      if (spec === './client.flow.js') return flowChunk;
      throw new Error('Unexpected chunk: ' + spec);
    },
  });
  const mounted = createMockMount({ lang: 'zh' });
  mod.apply({ inject: (_deps, apply) => apply(mounted.scope) });
  const layer = mounted.slots.get('conversation.chat.markdown.fence#flow-diagram');
  const code = JSON.stringify({
    title: '鉴权拓扑',
    columns: [
      { id: 'c1', title: '入口', nodes: [{ id: 'gate', title: '网关路由' }] },
      { id: 'c2', title: '核心', nodes: [{ id: 'core', title: '业务执行' }] },
    ],
    edges: [{ from: 'gate', to: 'core' }],
  });
  const t = key => mounted.scope.locale.bind('betterPlan')(key);
  const { FakeDoc } = createFakeDomHarness();
  const doc = new FakeDoc();
  await withFakeBrowserGlobals(doc, async () => {
    const container = doc.body.appendChild(doc.createElement('div'));
    const root = createRoot(container);
    try {
      // Streaming: the host's plain block stays and no chunk is requested.
      await act(async () => {
        root.render(React.createElement(layer.Component, {
          lang: 'flow-diagram', code: '{"title":"鉴', streaming: true, children: React.createElement('code', null, 'partial'), t,
        }));
      });
      assert.equal(container.querySelector('code')?.textContent, 'partial');
      assert.deepEqual(requested, []);

      await act(async () => {
        root.render(React.createElement(layer.Component, {
          lang: 'flow-diagram', code, streaming: false, children: null, t,
        }));
      });
      await act(async () => { await Promise.resolve(); });
      assert.deepEqual(requested, ['./client.flow.js'], 'The shared flow chunk loads once, on demand');
      // Same renderer, same card, as the plan document.
      assert.ok(container.querySelector('.dbf-card'), 'Expected the shared flow-diagram card');
      assert.ok(container.querySelector('.dbp-chat-flow'), 'Chat has an isolated scope for the shared toolbar styles');
      assert.match(container.textContent, /鉴权拓扑/);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test('the preview zoom dialog opens from the card, scales, and closes on Escape', async () => {
  const { mod } = await loadBundledModule('../lib/client.js', { externals: clientExternals });
  const mounted = createMockMount({ lang: 'zh' });
  mod.apply({ inject: (_deps, apply) => apply(mounted.scope) });
  const fence = mounted.slots.get('conversation.chat.markdown.fence#ui-preview');
  const body = JSON.stringify({
    id: 'checkpoints', version: 'v2', title: '主会话检查点',
    items: [{ label: '发送记录 · 定时巡检', badge: '静默注入', selected: true }, { label: '定位到会话' }],
  });
  const { FakeDoc } = createFakeDomHarness();
  const doc = new FakeDoc();
  await withFakeBrowserGlobals(doc, async () => {
    const container = doc.body.appendChild(doc.createElement('div'));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(React.createElement(fence.Component, {
          lang: 'ui-preview', code: body, streaming: false, children: null,
          t: key => mounted.scope.locale.bind('betterPlan')(key),
        }));
      });
      assert.equal(doc.body.querySelectorAll('.dbu-zoom-backdrop').length, 0);
      const open = container.querySelector('.dbu-actions .dbu-btn');
      assert.equal(open.textContent, '放大预览');
      await act(async () => { open.click(); });
      await act(async () => { open.click(); });
      const dialog = doc.body.querySelector('.dbu-zoom-backdrop');
      assert.ok(dialog, 'Zoom opens a modal dialog outside the card');
      assert.equal(dialog.getAttribute('role'), 'dialog');
      assert.equal(dialog.getAttribute('aria-modal'), 'true');
      const readout = () => doc.body.querySelector('.dbu-zoom-readout').textContent;
      assert.equal(readout(), '100%');
      // Actions read left to right: zoom out, zoom in, reset, close.
      const zoomButtons = doc.body.querySelectorAll('.dbu-zoom-actions .dbu-btn');
      assert.equal(zoomButtons.length, 4);
      await act(async () => { zoomButtons[1].click(); });
      assert.equal(readout(), '115%');
      await act(async () => { zoomButtons[0].click(); });
      assert.equal(readout(), '100%');
      await act(async () => { zoomButtons[1].click(); });
      await act(async () => { zoomButtons[2].click(); });
      assert.equal(readout(), '100%', 'Reset returns the canvas to its natural scale');
      // Escape closes the dialog from inside it; the card keeps its state.
      const backdrop = doc.body.querySelector('.dbu-zoom-backdrop');
      await act(async () => {
        const event = new Event('keydown', { bubbles: true });
        event.key = 'Escape';
        backdrop.dispatchEvent(event);
      });
      assert.equal(doc.body.querySelectorAll('.dbu-zoom-backdrop').length, 0, 'Escape dismisses the dialog');
      assert.ok(container.querySelector('[data-ui-preview-block]'), 'The card stays mounted after closing');
      // The close button dismisses it too.
      await act(async () => { open.click(); });
      assert.ok(doc.body.querySelector('.dbu-zoom-backdrop'));
      await act(async () => { doc.body.querySelectorAll('.dbu-zoom-actions .dbu-btn')[3].click(); });
      assert.equal(doc.body.querySelectorAll('.dbu-zoom-backdrop').length, 0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
