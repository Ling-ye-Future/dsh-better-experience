import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import ReactDOM from 'react-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { classifyDocument, splitCarouselSlides } from '../src/doc-classifier.js';
import { extractTocItems } from '../src/markdown-plugins.js';
import { resolveDocImageSrc, resolveDocLink } from '../src/workspace-media.js';
import { Config as HostConfig, apply as applyHost, inspectCompanionDirs } from '../src/host.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const __viewPanelCode = await readFile(path.join(pkgRoot, 'lib', 'client.panel.js'), 'utf8');
const __viewMdCode = await readFile(path.join(pkgRoot, 'lib', 'client.markdown.js'), 'utf8');
function wrapViewRequire(baseReq) {
  const prevAsync = baseReq.async;
  const cache = new Map();
  const loadSync = (spec) => {
    if (cache.has(spec)) return cache.get(spec);
    const code = spec === './client.panel.js' ? __viewPanelCode : spec === './client.markdown.js' ? __viewMdCode : null;
    if (!code) return undefined;
    let reg;
    const prevW = globalThis.window;
    const sb = {
      get window() { return globalThis.window ?? loaderWin; },
      get document() { return globalThis.document; },
      get navigator() { return globalThis.navigator; },
      get ResizeObserver() { return globalThis.ResizeObserver; },
      get MutationObserver() { return globalThis.MutationObserver; },
      get CustomEvent() { return globalThis.CustomEvent; },
      fetch: (...a) => globalThis.fetch?.(...a),
      setTimeout, clearTimeout, console, URL, URLSearchParams,
    };
    const loaderWin = { __ModuleLoader__: { load(e) { reg = e; } } };
    globalThis.window = loaderWin;
    try {
      vm.runInNewContext(code, sb);
    } finally {
      if (prevW === undefined) delete globalThis.window;
      else globalThis.window = prevW;
    }
    const mod = reg.factory(wrapped);
    cache.set(spec, mod);
    return mod;
  };
  const wrapped = (id) => baseReq(id);
  wrapped.async = Object.assign((spec) => {
    const s = loadSync(spec);
    if (s !== undefined) return Promise.resolve(s);
    if (typeof prevAsync === 'function') return prevAsync(spec);
    return Promise.reject(new Error('Unexpected chunk: ' + spec));
  }, { getSync: loadSync });
  return wrapped;
}


test('classifyDocument identifies Workflow, Skill, Rule, and Markdown with exact bodyLineOffset', () => {
  const workflowSrc = [
    '---',
    'name: deploy-app',
    'description: Deploy staging service safely',
    '---',
    '',
    '# Deploy Workflow',
    '// turbo-all',
    '1. Build artifacts',
    '// turbo',
    '2. Run smoke test',
  ].join('\n');

  const wf = classifyDocument('D:/repo/.agents/workflows/deploy-app.md', workflowSrc);
  assert.equal(wf.kind, 'workflow');
  assert.equal(wf.slashCommand, '/deploy-app');
  assert.equal(wf.turboAll, true);
  assert.equal(wf.turboSteps, 1);
  assert.equal(wf.stepCount, 2);
  assert.equal(wf.bodyLineOffset, 4);
  assert.equal(wf.body.startsWith('\n# Deploy Workflow'), true);

  const skillSrc = [
    '---',
    'name: db-debugger',
    'description: >-',
    '  Inspect slow SQL queries',
    '  and index plans.',
    '---',
    '# DB Debugger',
  ].join('\n');
  const sk = classifyDocument('.agents/skills/db-debugger/SKILL.md', skillSrc);
  assert.equal(sk.kind, 'skill');
  assert.equal(sk.slashCommand, '/db-debugger');
  assert.equal(sk.description, 'Inspect slow SQL queries and index plans.');
  assert.equal(sk.bodyLineOffset, 6);

  const ruleSrc = [
    '---',
    'trigger: glob',
    'globs: [src/**/*.ts, packages/**/*.tsx]',
    '---',
    '# TypeScript Rules',
  ].join('\n');
  const rule = classifyDocument('.agents/rules/ts-style.md', ruleSrc);
  assert.equal(rule.kind, 'rule');
  assert.equal(rule.trigger, 'glob');
  assert.deepEqual(rule.globs, ['src/**/*.ts', 'packages/**/*.tsx']);

  const rootRule = classifyDocument('AGENTS.md', '# Workspace Guidelines');
  assert.equal(rootRule.kind, 'rule');
  assert.equal(rootRule.trigger, 'always_on');
  assert.equal(rootRule.bodyLineOffset, 0);
});

test('splitCarouselSlides splits carousel content on <!-- slide --> comments', () => {
  const raw = [
    '### Before',
    '```js',
    'const a = 1;',
    '```',
    '<!-- slide: After Refactor -->',
    '### After',
    '```js',
    'const a = 2;',
    '```',
  ].join('\n');
  const slides = splitCarouselSlides(raw);
  assert.equal(slides.length, 2);
  assert.equal(slides[0].title, '');
  assert.match(slides[0].markdown, /const a = 1/);
  assert.equal(slides[1].title, 'After Refactor');
  assert.match(slides[1].markdown, /const a = 2/);
});

test('resolveDocLink and resolveDocImageSrc enforce strict workspace containment and line anchors', () => {
  const cwd = 'D:/workspace/project';
  const filePath = 'D:/workspace/project/.agents/skills/demo/SKILL.md';

  // Relative link from nested skill directory resolves cleanly within workspace
  const rel = resolveDocLink('./scripts/run.mjs#L12-L25', { cwd, filePath });
  assert.deepEqual(rel, {
    kind: 'file',
    path: '.agents/skills/demo/scripts/run.mjs',
    line: 12,
    lineEnd: 25,
  });

  // Upward relative link staying inside workspace succeeds
  const parentLink = resolveDocLink('../../../src/index.js#L5', { cwd, filePath });
  assert.deepEqual(parentLink, {
    kind: 'file',
    path: 'src/index.js',
    line: 5,
  });

  // Traversal outside workspace is strictly blocked!
  const escaped = resolveDocLink('../../../../../Windows/System32/drivers/etc/hosts', { cwd, filePath });
  assert.equal(escaped, undefined);

  // file:// URL inside workspace succeeds; outside workspace is blocked
  assert.deepEqual(
    resolveDocLink('file:///D:/workspace/project/README.md#L3', { cwd, filePath }),
    { kind: 'file', path: 'README.md', line: 3 },
  );
  assert.equal(
    resolveDocLink('file:///C:/secret/keys.txt', { cwd, filePath }),
    undefined,
  );

  // Image resolution for Desktop dsh-app:// vs Web http://
  const desktopImg = resolveDocImageSrc('./assets/arch.png', {
    filePath,
    scope: { sessionId: 's1', cwd },
    pageHref: 'dsh-app://app/index.html',
  });
  assert.match(desktopImg, /^dsh-app:\/\/app\/api\/file\?path=/);

  const webImg = resolveDocImageSrc('./assets/arch.png', {
    filePath,
    scope: { sessionId: 's1', cwd },
    pageHref: 'http://127.0.0.1:4399/',
    betterSidebar: { hostRouteUrl: p => `http://127.0.0.1:4399/${p}` },
  });
  assert.match(webImg, /sidebar\/file\?/);
});

test('inspectCompanionDirs lists skill companion subdirectories inside workspace only', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'better-view-test-'));
  try {
    const skillDir = path.join(tmpDir, '.agents', 'skills', 'my-skill');
    await mkdir(path.join(skillDir, 'scripts'), { recursive: true });
    await mkdir(path.join(skillDir, 'references'), { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '# Skill');
    await writeFile(path.join(skillDir, 'scripts', 'helper.mjs'), 'export {};');
    await writeFile(path.join(skillDir, 'references', 'api.md'), '# API');

    const companions = await inspectCompanionDirs(tmpDir, '.agents/skills/my-skill/SKILL.md');
    assert.deepEqual(companions, [
      { dir: 'scripts', count: 1, files: ['helper.mjs'] },
      { dir: 'references', count: 1, files: ['api.md'] },
    ]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('built client bundle registers Better Sidebar viewer, renders Antigravity alerts/badges/carousels, and delegates edit mode', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    console,
    URL,
    URLSearchParams,
  });
  assert.equal(captured.id, '@local/dsh-better-view');

  const exportsObj = captured.factory(wrapViewRequire((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return ReactDOM;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  }));

  const registeredById = new Map();
  const mockSidebar = {
    version: '0.33.0',
    fileIcon: () => null,
    openFile: () => {},
    getFileViewers: () => [{
      id: 'code',
      component: p => React.createElement('div', { 'data-delegated-code-editor': p.path }),
    }],
    registerFileViewer(desc) {
      registeredById.set(desc.id, desc);
      return () => {};
    },
  };

  const mockScope = {
    betterSidebar: mockSidebar,
    locale: {
      register: () => () => {},
      bind: () => key => key,
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockScope); },
  };

  exportsObj.apply(mockScope);
  const registeredViewer = registeredById.get('better-view:markdown');
  const registeredHtmlViewer = registeredById.get('better-view:html');
  assert.equal(registeredViewer.id, 'better-view:markdown');
  assert.equal(registeredViewer.priority, 20);
  assert.deepEqual([...registeredViewer.exts], ['md', 'markdown', 'mdx']);
  assert.equal(registeredHtmlViewer.id, 'better-view:html');
  assert.equal(registeredHtmlViewer.priority, 20);
  assert.deepEqual([...registeredHtmlViewer.exts], ['html', 'htm']);

  const sampleWorkflow = [
    '---',
    'name: ship-it',
    'description: Release workflow',
    '---',
    '',
    '# Release Guide',
    '',
    '> [!IMPORTANT]',
    '> Check tests before shipping.',
    '',
    '#### [MODIFY] package.json',
    '',
    '// turbo',
    '',
    '````carousel',
    'Slide One Content',
    '<!-- slide: Step Two -->',
    'Slide Two Content',
    '````',
    '',
    '## Verification',
  ].join('\n');

  const previewHtml = renderToStaticMarkup(registeredViewer.component({
    ctx: mockScope,
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    path: 'D:/repo/.agents/workflows/ship-it.md',
    title: 'ship-it.md',
    viewerId: 'better-view:markdown',
    content: sampleWorkflow,
    toolbar: 'host',
  }));

  assert.match(previewHtml, /data-doc-kind="workflow"/);
  assert.match(previewHtml, /\/ship-it/);
  assert.match(previewHtml, /data-tone="important"/);
  assert.match(previewHtml, /data-action="modify"/);
  assert.match(previewHtml, /data-turbo="step"/);
  assert.match(previewHtml, /aria-roledescription="carousel"/);
  assert.match(previewHtml, /Slide One Content/);
  assert.match(previewHtml, /class="dbv-toc-wrap"/);
  assert.doesNotMatch(previewHtml, /<aside class="dbv-toc"/);
  assert.match(previewHtml, /class="dbv-main" data-annotations="true"/);
  assert.equal(extractTocItems('# Release Guide\n## Verification', 'p-').length, 2);

  // Verify TOC remains accessible in a compact top bar when annotations toggle is disabled
  const mockSidebarNoAnnotations = {
    ...mockSidebar,
    getSnapshot: () => ({
      prefs: {
        pluginSettings: {
          'better-view:markdown': { enableAnnotations: false, defaultShowToc: true },
        },
      },
    }),
  };
  const tocOnlyHtml = renderToStaticMarkup(registeredViewer.component({
    ctx: mockScope,
    betterSidebar: mockSidebarNoAnnotations,
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    path: 'D:/repo/README.md',
    title: 'README.md',
    viewerId: 'better-view:markdown',
    content: '# Heading One\n\nParagraph text.\n\n## Heading Two\n\nMore text.',
    toolbar: 'host',
  }));
  assert.match(tocOnlyHtml, /dbv-toc-only-bar/);
  assert.match(tocOnlyHtml, /class="dbv-toc-popover"/);
  assert.match(tocOnlyHtml, /class="dbv-main" data-annotations="false"/);

  // Verify landing with `line` automatically delegates to Better Sidebar's `code` editor!
  const editHtml = renderToStaticMarkup(registeredViewer.component({
    ctx: mockScope,
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    path: 'D:/repo/README.md',
    title: 'README.md',
    viewerId: 'better-view:markdown',
    content: '# Hello',
    line: 3,
    toolbar: 'host',
  }));
  assert.match(editHtml, /data-delegated-code-editor="D:\/repo\/README\.md"/);

  // Stateful multi-render regression check for Preview <-> Edit hook order (#300/#310) & dirty auto-save
  const createFiber = () => ({ hooks: [], idx: 0, mounted: false, cleanups: [], mounts: [] });
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  let activeFiber = null;
  let rerenderNeeded = false;
  const nextSlot = (kind) => {
    const i = activeFiber.idx++;
    if (activeFiber.mounted) {
      assert.equal(i < activeFiber.hooks.length, true, 'Rendered more hooks than expected (#310)');
      assert.equal(activeFiber.hooks[i].kind, kind);
      return activeFiber.hooks[i];
    }
    const slot = { kind };
    activeFiber.hooks.push(slot);
    return slot;
  };
  const mockReact = {
    ...React,
    useState(init) {
      const s = nextSlot('state');
      if (!('val' in s)) s.val = typeof init === 'function' ? init() : init;
      s.set ??= (fn) => {
        const v = typeof fn === 'function' ? fn(s.val) : fn;
        if (!Object.is(v, s.val)) { s.val = v; rerenderNeeded = true; }
      };
      return [s.val, s.set];
    },
    useRef(init) { const s = nextSlot('ref'); s.ref ??= { current: init }; return s.ref; },
    useId() { const s = nextSlot('id'); s.id ??= `:r${activeFiber.idx}:`; return s.id; },
    useMemo(fn, deps) {
      const s = nextSlot('memo');
      if (!('val' in s) || !sameDeps(s.deps, deps)) { s.val = fn(); s.deps = deps; }
      return s.val;
    },
    useCallback(fn, deps) {
      const s = nextSlot('cb');
      if (!('fn' in s) || !sameDeps(s.deps, deps)) { s.fn = fn; s.deps = deps; }
      return s.fn;
    },
    useEffect(fn, deps) {
      const s = nextSlot('effect');
      if (!('deps' in s) || !sameDeps(s.deps, deps)) {
        if (s.cleanup) activeFiber.cleanups.push(() => { s.cleanup?.(); s.cleanup = undefined; });
        activeFiber.mounts.push(() => { s.cleanup = fn() || undefined; });
        s.deps = deps;
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const s = nextSlot('ses');
      const val = getSnapshot();
      s.val = val;
      mockReact.useEffect(() => subscribe(() => {
        const next = getSnapshot();
        if (!Object.is(next, s.val)) {
          s.val = next;
          rerenderNeeded = true;
        }
      }), [subscribe, getSnapshot]);
      return val;
    },
  };
  const statefulExports = wrapViewRequire((modName) => {
    if (modName === 'react') return mockReact;
    if (modName === 'react-dom') return ReactDOM;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  }).async.getSync('./client.panel.js');

  let emitCodeState;
  let saveCalls = 0;
  function StatefulCodeViewer(p) {
    mockReact.useState(true);
    emitCodeState = p.onToolbarState;
    mockReact.useEffect(() => {
      p.onToolbarState?.({ dirty: false, editable: true, saveState: 'idle' });
      p.onToolbarControls?.({ setMode: () => {}, save: () => { saveCalls += 1; } });
      return () => p.onToolbarControls?.(null);
    }, []);
    return React.createElement('div', { 'data-code-fiber': p.path });
  }

  const runMount = (initialProps, Component = statefulExports.BetterDocViewer) => {
    const rootFiber = createFiber();
    let codeFiber = createFiber();
    let curProps = initialProps;
    let lastSection = null;
    let hasCode = false;
    const renderOn = (fiber, fn) => {
      activeFiber = fiber;
      fiber.idx = 0;
      const out = fn();
      if (fiber.mounted) assert.equal(fiber.idx, fiber.hooks.length, 'Rendered fewer hooks than expected (#300)');
      fiber.mounted = true;
      activeFiber = null;
      return out;
    };
    const flush = (nextProps) => {
      if (nextProps) curProps = nextProps;
      do {
        rerenderNeeded = false;
        const tree = renderOn(rootFiber, () => Component(curProps));
        const kids = React.Children.toArray(tree.props.children);
        const codeEl = kids.find(el => el?.type === StatefulCodeViewer);
        lastSection = kids.find(el => el?.type === 'section' || (typeof el?.type === 'function' && el.type !== StatefulCodeViewer && !el.props?.styleId));
        hasCode = Boolean(codeEl);
        if (codeEl) renderOn(codeFiber, () => StatefulCodeViewer(codeEl.props));
        else if (codeFiber.mounted) {
          for (const h of codeFiber.hooks) h.cleanup?.();
          codeFiber = createFiber();
        }
        for (const fn of [...codeFiber.cleanups.splice(0), ...rootFiber.cleanups.splice(0)]) fn();
        for (const fn of [...codeFiber.mounts.splice(0), ...rootFiber.mounts.splice(0)]) fn();
      } while (rerenderNeeded);
    };
    flush();
    return {
      flush,
      isPreviewHidden: () => !lastSection || Boolean(lastSection?.props?.hidden),
      isPreviewMounted: () => Boolean(lastSection),
      isCodeMounted: () => hasCode,
    };
  };

  let toolbarState = null;
  let toolbarControls = null;
  let reloadCalls = 0;
  const statefulSidebar = {
    ...mockSidebar,
    getFileViewers: () => [{ id: 'code', component: StatefulCodeViewer }],
  };
  const baseViewerProps = {
    ctx: mockScope,
    betterSidebar: statefulSidebar,
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    path: 'D:/repo/README.md',
    title: 'README.md',
    viewerId: 'better-view:markdown',
    content: '# Heading One\n\n## Heading Two\n\nBody.',
    toolbar: 'host',
    onToolbarState: s => { toolbarState = s; },
    onToolbarControls: c => { toolbarControls = c; },
    onReload: () => { reloadCalls += 1; },
  };

  // 1. Preview -> Edit -> dirty save error -> dirty save success -> auto-reload & Preview
  const session = runMount(baseViewerProps);
  assert.equal(toolbarState.mode, 'preview');
  assert.equal(session.isPreviewHidden(), false);
  assert.equal(session.isCodeMounted(), false);

  toolbarControls.setMode('edit');
  session.flush();
  assert.equal(toolbarState.mode, 'edit');
  assert.equal(session.isPreviewHidden(), true);
  assert.equal(session.isCodeMounted(), true);

  emitCodeState({ dirty: true, saveState: 'idle' });
  toolbarControls.setMode('preview');
  session.flush();
  assert.equal(saveCalls, 1);
  assert.equal(toolbarState.mode, 'edit');

  // Save failure keeps editor open so unsaved draft is never lost
  emitCodeState({ dirty: true, saveState: 'error' });
  session.flush();
  assert.equal(toolbarState.mode, 'edit');
  assert.equal(reloadCalls, 0);

  // Retry preview switch -> async save completes -> reloads and returns to preview
  toolbarControls.setMode('preview');
  assert.equal(saveCalls, 2);
  emitCodeState({ dirty: true, saveState: 'saving' });
  emitCodeState({ dirty: false, saveState: 'idle' });
  session.flush();
  assert.equal(reloadCalls, 1);
  assert.equal(toolbarState.mode, 'preview');
  assert.equal(session.isPreviewHidden(), false);
  assert.equal(session.isCodeMounted(), false);

  // 2. Landing directly in edit mode via `line` -> Preview -> Edit (#310 regression guard)
  const lineSession = runMount({ ...baseViewerProps, line: 5 });
  assert.equal(toolbarState.mode, 'edit');
  assert.equal(lineSession.isCodeMounted(), true);
  toolbarControls.setMode('preview');
  lineSession.flush();
  assert.equal(toolbarState.mode, 'preview');
  assert.equal(lineSession.isPreviewHidden(), false);
  toolbarControls.setMode('edit');
  lineSession.flush();
  assert.equal(toolbarState.mode, 'edit');

  // 3. HTML workflow/diagram preview injects zero-specificity theme tokens, preserves DOCTYPE/SVG, and supports Preview <-> Edit
  const sampleHtml = [
    '<!DOCTYPE html>',
    '<html><head><script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script></head>',
    '<body class="bg-transparent text-[var(--foreground)]">',
    '  <img src="./assets/diagram.png" alt="local" />',
    '  <svg viewBox="0 0 920 380"><path d="M10 10 L200 10" stroke="var(--border)" fill="none" /></svg>',
    '</body></html>',
  ].join('\n');
  const augmented = exportsObj.buildAugmentedHtmlDocument(sampleHtml, {
    dark: true,
    channelId: 't1',
    filePath: 'D:/repo/docs/workflow.html',
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    betterSidebar: { hostRouteUrl: p => `http://127.0.0.1:4399/${p}` },
  });
  assert.equal(augmented.startsWith('<!DOCTYPE html>'), true);
  assert.match(augmented, /<style data-dbv-theme>:where\(:root\)/);
  assert.match(augmented, /--border:\s*#94a3b8/);
  assert.match(augmented, /--card-border:\s*#30363d/);
  assert.match(augmented, /--color-border-primary:\s*var\(--border\)/);
  assert.match(augmented, /sidebar\/file\?.*docs%2Fassets%2Fdiagram\.png/);
  assert.match(augmented, /stroke="var\(--border\)" fill="none"/);
  assert.match(augmented, /par\.style\.maxWidth=vw\+'px'/);
  assert.doesNotMatch(augmented, /MutationObserver/);
  assert.doesNotMatch(augmented, /querySelectorAll\([^)]*div/);

  const htmlPreviewMarkup = renderToStaticMarkup(registeredHtmlViewer.component({
    ctx: mockScope,
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    path: 'D:/repo/docs/workflow.html',
    title: 'workflow.html',
    viewerId: 'better-view:html',
    content: sampleHtml,
    toolbar: 'host',
  }));
  assert.match(htmlPreviewMarkup, /class="dbv-preview dbv-html-preview"/);
  assert.match(htmlPreviewMarkup, /sandbox="allow-scripts"/);

  const htmlSession = runMount({
    ...baseViewerProps,
    path: 'D:/repo/docs/workflow.html',
    title: 'workflow.html',
    viewerId: 'better-view:html',
    content: sampleHtml,
  }, statefulExports.BetterHtmlViewer);
  assert.equal(toolbarState.mode, 'preview');
  assert.equal(htmlSession.isPreviewHidden(), false);
  assert.equal(htmlSession.isPreviewMounted(), true);
  toolbarControls.setMode('edit');
  htmlSession.flush();
  assert.equal(toolbarState.mode, 'edit');
  assert.equal(htmlSession.isPreviewHidden(), true);
  assert.equal(htmlSession.isPreviewMounted(), false, 'HtmlPreviewSurface iframe must unmount in edit mode');
  assert.equal(htmlSession.isCodeMounted(), true);
  toolbarControls.setMode('preview');
  htmlSession.flush();
  assert.equal(toolbarState.mode, 'preview');
  assert.equal(htmlSession.isPreviewHidden(), false);
  assert.equal(htmlSession.isPreviewMounted(), true);
});

test('whole-block hover resolver covers all block kinds, elevates table/carousel children, and stays inside 40px gutter', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    console,
    URL,
    URLSearchParams,
  });
  const mod = captured.factory(wrapViewRequire((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return ReactDOM;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  }));

  for (const kind of ['paragraph', 'list-item', 'heading', 'code', 'table', 'mermaid', 'math', 'carousel']) {
    assert.equal(mod.HOVERABLE_KINDS.has(kind), true, `Expected ${kind} in HOVERABLE_KINDS`);
  }

  const makeNode = (kind, parent = null) => {
    const node = {
      dataset: kind ? { dbpAnnotationKind: kind } : {},
      parent,
      contains(other) {
        for (let cur = other; cur; cur = cur.parent) {
          if (cur === node) return true;
        }
        return false;
      },
      closest(selector) {
        const exactMatch = /^\[data-dbp-annotation-kind="([^"]+)"\]$/.exec(selector);
        for (let cur = node; cur; cur = cur.parent) {
          if (exactMatch) {
            if (cur.dataset?.dbpAnnotationKind === exactMatch[1]) return cur;
          } else if (selector === '[data-dbp-annotation-kind]') {
            if (cur.dataset?.dbpAnnotationKind) return cur;
          }
        }
        return null;
      },
      getBoundingClientRect: () => ({ left: 20, top: 80, right: 560, bottom: 140, width: 540, height: 60 }),
    };
    return node;
  };

  const article = makeNode(null);
  article.getBoundingClientRect = () => ({ left: 20, top: 60, right: 600, bottom: 500, width: 580, height: 440 });

  for (const kind of ['paragraph', 'list-item', 'heading', 'code', 'mermaid', 'math']) {
    const block = makeNode(kind, article);
    assert.equal(mod.resolveHoverAnnotationBlock(block, article), block, `Failed for ${kind}`);
  }

  // Table cell elevates to outer table
  const tableBlock = makeNode('table', article);
  const cellNode = makeNode('cell', tableBlock);
  assert.equal(mod.resolveHoverAnnotationBlock(cellNode, article), tableBlock);

  // Carousel inner paragraph elevates to outer carousel
  const carouselBlock = makeNode('carousel', article);
  const slideParagraph = makeNode('paragraph', carouselBlock);
  assert.equal(mod.resolveHoverAnnotationBlock(slideParagraph, article), carouselBlock);

  // Gutter geometry check: article right=600, block right=560 (40px gutter) -> left = 600 - 32 = 568 >= 560!
  const preview = {
    clientWidth: 620,
    clientHeight: 600,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 620, bottom: 600, width: 620, height: 600 }),
  };
  const panel = {
    clientLeft: 0,
    clientTop: 0,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 620, bottom: 40, width: 620, height: 40 }),
  };
  const codeBlock = makeNode('code', article);
  const pos = mod.computeWholeBlockHoverPosition(codeBlock, article, preview, panel, { innerWidth: 1024, innerHeight: 768 });
  assert.equal(pos?.x, 568);
  assert.equal(pos?.y, 80);

  // Without 40px gutter (block right === article right === 600), hover returns null rather than overlapping text!
  const unpaddedBlock = makeNode('paragraph', article);
  unpaddedBlock.getBoundingClientRect = () => ({ left: 20, top: 80, right: 600, bottom: 120, width: 580, height: 40 });
  assert.equal(mod.computeWholeBlockHoverPosition(unpaddedBlock, article, preview, panel, { innerWidth: 1024, innerHeight: 768 }), null);
});

test('lazy math and mermaid chunks load cleanly via __ModuleLoader__', async () => {
  for (const chunkName of ['client.math.js', 'client.mermaid.js']) {
    const code = await readFile(path.join(pkgRoot, 'lib', chunkName), 'utf8');
    let spec;
    vm.runInNewContext(code, {
      window: { __ModuleLoader__: { load(s) { spec = s; } } },
      console,
    });
    assert.equal(spec.id, '@local/dsh-better-view');
    assert.equal(spec.chunk, chunkName);
    const mod = spec.factory((modName) => {
      if (modName === 'react') return React;
      if (modName === 'react-dom') return ReactDOM;
      if (modName === 'react/jsx-runtime') {
        return {
          jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
          jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
          Fragment: React.Fragment,
        };
      }
      throw new Error(`Unexpected chunk require: ${modName}`);
    });
    if (chunkName === 'client.math.js') {
      assert.equal(typeof mod.rehypeKatex, 'function');
      assert.equal(typeof mod.mathCss, 'string');
      assert.match(mod.mathCss, /data:font\/woff2;base64,/);
      assert.match(mod.mathCss, /\.dbv-preview\{counter-reset:katexEqnNo mmlEqnNo\}/);
    } else {
      assert.equal(typeof mod.MermaidBlock, 'function');
      assert.equal(typeof mod.mermaidCss, 'string');
    }
  }
});

test('TOC heading IDs stay synchronized with rendered headings across 4-backtick carousel + inner fence + h5', async () => {
  const md = [
    '# Intro Overview',
    '',
    '````carousel',
    '### Slide Inner Heading',
    '```bash',
    '# shell comment inside inner 3-backtick fence',
    'echo ok',
    '```',
    '<!-- slide: Two -->',
    '## Slide Two Heading',
    '````',
    '',
    '##### Deep H5 Note',
    '',
    '## [MODIFY] Final Verification',
  ].join('\n');

  const toc = extractTocItems(md, 'dbv-sync-');
  // h1 (# Intro Overview) = seq 1; h5 (##### Deep H5 Note) increments seq to 2 without entering h1..h4 TOC;
  // h2 (## [MODIFY] Final Verification) = seq 3! Carousel fenced block is ignored as a code node in MDAST.
  assert.deepEqual(toc, [
    { id: 'dbv-sync-h-1', slug: 'intro-overview', depth: 1, text: 'Intro Overview' },
    { id: 'dbv-sync-h-3', slug: 'modify-final-verification', depth: 2, text: 'Final Verification' },
  ]);

  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    console,
    URL,
    URLSearchParams,
  });
  const mod = captured.factory(wrapViewRequire((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return ReactDOM;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  }));

  const html = renderToStaticMarkup(React.createElement(mod.BetterDocViewer, {
    betterSidebar: {
      version: '0.33.0',
      fileIcon: () => null,
      openFile: () => {},
      getSnapshot: () => ({ prefs: { pluginSettings: { 'better-view:markdown': { defaultShowToc: true } } } }),
    },
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    path: 'D:/repo/docs/guide.md',
    content: md,
    toolbar: 'host',
  }));

  // Extract actual rendered h1 and h2 ids in the main document and ensure TOC buttons target those exact ids!
  const h1Id = /<h1[^>]*\bid="([^"]+)"/.exec(html)?.[1];
  const h5Id = /<h5[^>]*\bid="([^"]+)"/.exec(html)?.[1];
  const h2Matches = [...html.matchAll(/<h2[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
  assert.ok(h1Id?.endsWith('-h-1'), `Expected h1 id ending with -h-1, got ${h1Id}`);
  assert.ok(h5Id?.endsWith('-h-2'), `Expected h5 id ending with -h-2, got ${h5Id}`);
  assert.equal(h2Matches.length, 1);
  assert.ok(h2Matches[0].endsWith('-h-3'), `Expected h2 id ending with -h-3, got ${h2Matches[0]}`);
  // Carousel accessibility checks: tabIndex=0 on .dbv-carousel and role="tab" + aria-selected on dots
  assert.match(html, /class="dbv-carousel"[^>]*tabindex="0"/);
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*class="dbv-carousel-dot"/);
});

test('host doc-meta endpoint wires all 4 volatile Config flags and BetterDocViewer reacts to hostConfig + betterSidebar updates', async () => {
  const defaults = HostConfig();
  assert.equal(defaults.enableAgentDocCards.get(), true);
  assert.equal(defaults.enableCarousel.get(), true);
  assert.equal(defaults.enableAnnotations.get(), true);
  assert.equal(defaults.defaultShowToc.get(), false);
  assert.equal(defaults.enableFlowDiagramCommand.get(), true);

  let registeredRoute;
  const liveFlags = {
    enableAgentDocCards: false,
    enableCarousel: false,
    enableAnnotations: false,
    defaultShowToc: true,
    enableFlowDiagramCommand: true,
  };
  applyHost({
    inject(deps, cb) {
      if (deps.includes('commands')) return;
      assert.deepEqual(deps, ['webServer', 'connection']);
      cb({
        connection: { admit: () => ({ peer: {} }) },
        webServer: {
          register(route) {
            registeredRoute = route;
            return () => {};
          },
        },
        effect: fn => fn(),
      });
    },
  }, {
    enableAgentDocCards: { get: () => liveFlags.enableAgentDocCards },
    enableCarousel: { get: () => liveFlags.enableCarousel },
    enableAnnotations: { get: () => liveFlags.enableAnnotations },
    defaultShowToc: { get: () => liveFlags.defaultShowToc },
  });
  assert.equal(registeredRoute?.path, '/better-view/api/doc-meta');

  const callRoute = async (method, bodyObj) => {
    let status = 0;
    let rawBody = '';
    const req = {
      method,
      async *[Symbol.asyncIterator]() {
        if (bodyObj !== undefined) yield Buffer.from(JSON.stringify(bodyObj), 'utf8');
      },
    };
    const res = {
      writeHead(code) { status = code; },
      end(str) { rawBody = str; },
    };
    await registeredRoute.handler(req, res);
    return { status, json: JSON.parse(rawBody) };
  };

  const getRes = await callRoute('GET');
  assert.equal(getRes.status, 200);
  assert.deepEqual(getRes.json.config, liveFlags);

  const postMarkdownRes = await callRoute('POST', { sessionId: 's1', path: 'D:/repo/README.md', cwd: 'D:/repo', kind: 'markdown' });
  assert.equal(postMarkdownRes.status, 200);
  assert.deepEqual(postMarkdownRes.json.config, liveFlags);
  assert.deepEqual(postMarkdownRes.json.companions, []);

  // Verify client BetterDocViewer applies all 4 host configs fetched from /better-view/api/doc-meta
  // AND updates reactively when betterSidebar store preferences change via useSyncExternalStore!
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  const vmSandbox = {
    get window() { return globalThis.window; },
    get document() { return globalThis.document; },
    get navigator() { return globalThis.navigator; },
    fetch: (...args) => globalThis.fetch(...args),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
  };
  globalThis.window = { __ModuleLoader__: { load(spec) { captured = spec; } } };
  vm.runInNewContext(clientCode, vmSandbox);
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react-dom/test-utils');

  const mod = captured.factory(wrapViewRequire((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return ReactDOM;
    if (modName === 'react/jsx-runtime') return JsxRuntime;
    throw new Error(`Unexpected module require: ${modName}`);
  }));

  // Minimal DOM with document.head to verify both reactive config wiring AND singleton <head> style injection!
  class MiniNode extends EventTarget {
    constructor(nodeType, doc) {
      super();
      this.nodeType = nodeType;
      this.ownerDocument = doc;
      this.childNodes = [];
      this.parentNode = null;
    }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }
    appendChild(c) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c);
      if (c.parentNode) c.parentNode.removeChild(c);
      const i = this.childNodes.indexOf(ref);
      c.parentNode = this;
      this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c);
      return c;
    }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
      return c;
    }
    contains(n) {
      for (let cur = n; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
  }
  class MiniText extends MiniNode {
    constructor(v, doc) { super(3, doc); this.nodeValue = String(v); }
    get textContent() { return this.nodeValue; }
  }
  class MiniEl extends MiniNode {
    constructor(tag, doc) {
      super(1, doc);
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.localName = tag.toLowerCase();
      this.attrs = new Map();
      this.style = {};
      this.dataset = {};
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k.startsWith('data-')) {
        this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
      }
    }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    set className(v) { this.setAttribute('class', v); }
    get className() { return this.getAttribute('class') ?? ''; }
    set textContent(v) {
      this.childNodes = v ? [new MiniText(v, this.ownerDocument)] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
    get textContent() { return this.childNodes.map(c => c.textContent ?? '').join(''); }
    querySelectorAll(sel) {
      const out = [];
      const matchEl = (el) => {
        const attrM = /^style\[data-plugin-css="([^"]+)"\]$/.exec(sel);
        if (attrM) return el.localName === 'style' && el.getAttribute('data-plugin-css') === attrM[1];
        if (sel === 'style') return el.localName === 'style';
        if (sel.startsWith('.')) return el.className.split(/\s+/).includes(sel.slice(1));
        return el.localName === sel.toLowerCase();
      };
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) { if (matchEl(c)) out.push(c); walk(c); }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 600, bottom: 500, width: 600, height: 500 }; }
    focus() {}
  }
  class MiniDoc extends EventTarget {
    constructor() {
      super();
      this.nodeType = 9;
      this.defaultView = new EventTarget();
      this.defaultView.document = this;
      this.defaultView.Node = MiniNode;
      this.defaultView.Element = MiniEl;
      this.defaultView.HTMLElement = MiniEl;
      this.defaultView.HTMLIFrameElement = class HTMLIFrameElement extends MiniEl {};
      this.head = new MiniEl('head', this);
      this.body = new MiniEl('body', this);
      this.head.parentNode = this;
      this.body.parentNode = this;
      this.childNodes = [this.head, this.body];
    }
    createElement(tag) { return new MiniEl(tag, this); }
    createElementNS(_ns, tag) { return new MiniEl(tag, this); }
    createTextNode(t) { return new MiniText(t, this); }
    getSelection() { return null; }
  }

  const doc = new MiniDoc();
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;

  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ ok: true, config: liveFlags, companions: [] }) };
  };

  let sidebarSettings = {};
  const sidebarListeners = new Set();
  const reactiveSidebar = {
    version: '0.33.0',
    fileIcon: () => null,
    openFile: () => {},
    hostRouteUrl: p => `http://127.0.0.1:4399/${p}`,
    subscribe(fn) { sidebarListeners.add(fn); return () => sidebarListeners.delete(fn); },
    getSnapshot: () => ({ prefs: { pluginSettings: { 'better-view:markdown': sidebarSettings } } }),
  };

  const ruleWithCarousel = [
    '---',
    'trigger: always_on',
    '---',
    '# Workspace Rule',
    '',
    '````carousel',
    'Slide A',
    '<!-- slide -->',
    'Slide B',
    '````',
    '',
    '## Enforcement',
  ].join('\n');

  try {
    const tab1 = doc.body.appendChild(doc.createElement('div'));
    const tab2 = doc.body.appendChild(doc.createElement('div'));
    const root1 = createRoot(tab1);
    const root2 = createRoot(tab2);

    await act(async () => {
      root1.render(React.createElement(mod.BetterDocViewer, {
        betterSidebar: reactiveSidebar,
        scope: { sessionId: 's1', cwd: 'D:/repo' },
        path: 'D:/repo/AGENTS.md',
        content: ruleWithCarousel,
        toolbar: 'host',
      }));
      root2.render(React.createElement(mod.BetterDocViewer, {
        betterSidebar: reactiveSidebar,
        scope: { sessionId: 's1', cwd: 'D:/repo' },
        path: 'D:/repo/README.md',
        content: '# Doc Two\n\n## Section Two',
        toolbar: 'host',
      }));
    });

    // Both rule and markdown documents fetch host config from /better-view/api/doc-meta
    assert.equal(fetchCalls.length, 2);
    assert.deepEqual(fetchCalls.map(c => c.body.kind).sort(), ['markdown', 'rule']);

    // Singleton <head> injection: only 1 style[data-plugin-css="dsh-better-view"] in <head>, 0 <style> inside tabs!
    assert.equal(doc.head.querySelectorAll('style[data-plugin-css="dsh-better-view"]').length, 1);
    assert.equal(tab1.querySelectorAll('style').length, 0);
    assert.equal(tab2.querySelectorAll('style').length, 0);

    // Verify all 4 hostConfig flags applied on tab1:
    // enableAgentDocCards=false -> no .dbv-meta-card
    // enableCarousel=false -> carousel falls back to .dbp-code-block (no .dbv-carousel)
    // enableAnnotations=false -> .dbv-toc-only-bar instead of DocAnnotationsBar
    // defaultShowToc=true -> .dbv-toc-popover is open
    assert.equal(tab1.querySelector('.dbv-meta-card'), null);
    assert.equal(tab1.querySelector('.dbv-carousel'), null);
    assert.ok(tab1.querySelector('.dbp-code-block'));
    assert.ok(tab1.querySelector('.dbv-toc-only-bar'));
    assert.ok(tab1.querySelector('.dbv-toc-popover'));

    // Now flip betterSidebar preferences live and notify subscribers -> useSyncExternalStore updates immediately!
    await act(async () => {
      sidebarSettings = { enableAgentDocCards: true, enableCarousel: true, enableAnnotations: true, defaultShowToc: false };
      for (const fn of [...sidebarListeners]) fn();
    });
    assert.ok(tab1.querySelector('.dbv-meta-card'));
    assert.ok(tab1.querySelector('.dbv-carousel'));
    assert.equal(tab1.querySelector('.dbv-toc-only-bar'), null);
    assert.equal(tab1.querySelector('.dbv-toc-popover'), null);

    await act(async () => {
      root1.unmount();
      root2.unmount();
    });
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test('CSS scope isolation prevents plan.css and better-view.css from colliding across .dbp-preview and .dbv-preview', async () => {
  const viewCss = await readFile(path.join(pkgRoot, 'src', 'better-view.css'), 'utf8');
  const planCss = await readFile(path.join(pkgRoot, '..', 'dsh-better-plan', 'src', 'plan.css'), 'utf8');

  // better-view.css must never define .dbp-preview, unscoped .dbp-document, or .dbp-annotation-*
  assert.doesNotMatch(viewCss, /\.dbp-preview\b/);
  assert.doesNotMatch(viewCss, /\.dbp-document\b/);
  assert.doesNotMatch(viewCss, /\.dbp-annotations?\b/);
  assert.doesNotMatch(viewCss, /\.dbp-annotation-/);
  assert.match(viewCss, /\.dbv-preview\b/);
  assert.match(viewCss, /\.dbv-preview\s+\.dbv-document\b/);
  assert.match(viewCss, /:focus-visible/);

  // Minimalist Restrained Palette checks: no rainbow workflow/skill/rule card borders, no action-badge per-action hues
  assert.doesNotMatch(viewCss, /\.dbv-meta-card\[data-doc-kind=/);
  assert.doesNotMatch(viewCss, /\.dbp-action-badge\[data-action=/);
  assert.doesNotMatch(planCss, /\.dbp-action-badge\[data-action=/);

  // plan.css scopes all .dbp-document and .dbp-annotation-* rules under .dbp-preview
  assert.match(planCss, /\.dbp-preview\s+\.dbp-document\b/);
  assert.doesNotMatch(planCss, /(?:^|\})\s*\.dbp-document\s*\{/);
  assert.doesNotMatch(planCss, /(?:^|\})\s*\.dbp-annotation-at-selection\s*\{/);
});

test('flow-diagram router computes obstacle-avoiding bezier, rail-right, and non-overlapping corridor-bottom routes', async () => {
  const { computeFlowLayoutRoutes, parseFlowDiagramSpec } = await import('@local/dsh-better-shared/flow-diagram-router');

  assert.equal(parseFlowDiagramSpec('').ok, false);
  assert.equal(parseFlowDiagramSpec('{bad json').ok, false);
  assert.equal(parseFlowDiagramSpec(JSON.stringify({
    columns: [{ id: 'c1', title: 'C1', nodes: [{ id: 'dup', title: 'A' }, { id: 'dup', title: 'B' }] }],
  })).ok, false);

  const spec = parseFlowDiagramSpec(JSON.stringify({
    title: 'Pipeline',
    views: [
      { id: 'all', label: 'All', badge: '3 cols' },
      { id: 'fast', label: 'Fast' },
    ],
    columns: [
      { id: 'c1', title: 'Entry', nodes: [{ id: 'n1', row: 1, title: 'Gate', file: 'src/gate.js#L5-L12' }, { id: 'n2', row: 2, title: 'Store' }] },
      { id: 'c2', title: 'Mid', nodes: [{ id: 'm2', row: 2, title: 'Blocker' }] },
      { id: 'c3', title: 'Sink', nodes: [{ id: 's1', row: 1, title: 'Exec' }, { id: 's2', row: 2, title: 'MidExec' }, { id: 's3', row: 3, title: 'Archive' }] },
    ],
    edges: [
      { from: 'n1', to: 's1', tone: 'success', paths: ['fast'] }, // Row 1 clear across col 2 -> bezier
      { from: 'n2', to: 's2', tone: 'primary' }, // Row 2 blocked by m2 in col 2 -> corridor-bottom
      { from: 's1', to: 's3', tone: 'success' }, // Same col skip-row blocked by s2 -> rail-right
      { from: 's3', to: 'n2', tone: 'warning' }, // Backward hop -> second corridor-bottom lane
    ],
  }));
  assert.equal(spec.ok, true);
  assert.equal(spec.graph.columns[0].nodes[0].file, 'src/gate.js#L5-L12');

  const box = (col, left, top, w = 120, h = 48) => ({
    col, left, top, right: left + w, bottom: top + h, w, h, cx: left + w / 2, cy: top + h / 2,
  });
  const rects = new Map([
    ['n1', box(0, 0, 20)],
    ['n2', box(0, 0, 90)],
    ['m2', box(1, 150, 90)],
    ['s1', box(2, 300, 20)],
    ['s2', box(2, 300, 90)],
    ['s3', box(2, 300, 160)],
  ]);

  const routed = computeFlowLayoutRoutes({ rects, numCols: 3, edges: spec.graph.edges });
  assert.equal(routed.paths.length, 4);
  assert.equal(routed.paths[0].mode, 'bezier');
  assert.equal(routed.paths[1].mode, 'corridor-bottom');
  assert.equal(routed.paths[2].mode, 'rail-right');
  assert.equal(routed.paths[3].mode, 'corridor-bottom');
  assert.ok(routed.paths.every(p => p.pStart && p.pEnd), 'Every routed path must expose pStart and pEnd anchor coordinates');
  // Verify the two bottom corridors occupy distinct Y lanes
  assert.notEqual(routed.paths[1].d, routed.paths[3].d);
  assert.ok(routed.requiredHeight > 208);
  assert.ok(routed.requiredWidth > 420);

  // Verify adjacent-column steep cross-row hops use 'step' and multi-lane gutter allocation prevents X overlap
  const gutterRects = new Map([
    ['c0r1', box(0, 0, 20, 180, 68)],
    ['c1r1', box(1, 232, 20, 180, 68)],
    ['c1r2', box(1, 232, 112, 180, 68)],
    ['c1r3', box(1, 232, 204, 180, 68)],
    ['c2r1', box(2, 464, 20, 180, 68)],
    ['c2r2', box(2, 464, 112, 180, 68)],
    ['c2r3', box(2, 464, 204, 180, 68)],
  ]);
  const gutterRouted = computeFlowLayoutRoutes({
    rects: gutterRects,
    numCols: 3,
    density: 'spacious',
    edges: [
      { from: 'c1r1', to: 'c2r1', tone: 'primary' }, // Same row -> gentle bezier
      { from: 'c1r2', to: 'c2r3', tone: 'warning' }, // Steep down in gutter 1 -> step lane 0
      { from: 'c1r3', to: 'c2r2', tone: 'primary' }, // Steep up in gutter 1 -> step lane 1
      { from: 'c0r1', to: 'c2r1', tone: 'success' }, // Blocked by c1r1 -> corridor-bottom climbing gutter 1 -> lane 2
    ],
  });
  assert.equal(gutterRouted.paths[0].mode, 'bezier');
  assert.equal(gutterRouted.paths[1].mode, 'step');
  assert.equal(gutterRouted.paths[2].mode, 'step');
  assert.equal(gutterRouted.paths[3].mode, 'corridor-bottom');

  // Extract vertical X coordinates inside gutter 1 (between 412 and 464) from SVG path commands
  const extractVerticalXInGutter = (d) => {
    const nums = [...d.matchAll(/L\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
    const inGutter = nums.filter(x => x > 416 && x < 460);
    assert.ok(inGutter.length > 0, `Expected vertical lane X inside gutter [416, 460] for path: ${d}`);
    return inGutter[inGutter.length - 1];
  };
  const xDown = extractVerticalXInGutter(gutterRouted.paths[1].d);
  const xUp = extractVerticalXInGutter(gutterRouted.paths[2].d);
  const xClimb = extractVerticalXInGutter(gutterRouted.paths[3].d);
  assert.ok(xDown < xUp && xUp < xClimb, `Expected ordered distinct gutter X lanes, got ${xDown}, ${xUp}, ${xClimb}`);
});

test('bundled flow-diagram skill, offline HTML template, and /flow-diagram command contain zero external CDN dependencies', async () => {
  const { buildFlowDiagramPrompt } = await import('../src/host.js');
  const htmlRaw = await readFile(path.join(pkgRoot, 'skills', 'flow-diagram', 'resources', 'workflow_template.html'), 'utf8');
  const skillRaw = await readFile(path.join(pkgRoot, 'skills', 'flow-diagram', 'SKILL.md'), 'utf8');

  assert.doesNotMatch(htmlRaw, /https?:\/\//i, 'Offline HTML template must have zero external http/https URLs');
  assert.doesNotMatch(htmlRaw, /gstatic|tailwindcss/i);
  assert.match(htmlRaw, /window\.addEventListener\("themechange"/);
  assert.doesNotMatch(skillRaw, /[A-Za-z]:\\|\/Users\//);

  const mdPrompt = await buildFlowDiagramPrompt('Draw the auth pipeline');
  assert.match(mdPrompt, /Track 1: Declarative `flow-diagram` JSON block/);
  assert.doesNotMatch(mdPrompt, /<reference_template/);

  const htmlPrompt = await buildFlowDiagramPrompt('Generate a standalone HTML workflow file');
  assert.match(htmlPrompt, /<reference_template name="workflow_template\.html">/);

  let registeredCommand;
  const steered = [];
  applyHost({
    inject(deps, cb) {
      if (deps.includes('commands')) {
        cb({
          commands: {
            register(def) {
              registeredCommand = def;
              return () => {};
            },
          },
          effect: fn => fn(),
        });
      }
    },
  }, {});

  assert.equal(registeredCommand?.name, 'flow-diagram');
  const emptyRes = await registeredCommand.handler({ agent: { steer: m => steered.push(m) }, rawInput: '   ' });
  assert.equal(emptyRes.kind, 'error');
  assert.equal(steered.length, 0);

  const okRes = await registeredCommand.handler({ agent: { steer: m => steered.push(m) }, rawInput: 'Visualize deployment stages' });
  assert.equal(okRes.kind, 'success');
  assert.equal(steered.length, 1);
});

test('Better View lazily loads client.flow.js, renders flow-diagram blocks, and enforces workspace containment on node file jumps', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  const flowCode = await readFile(path.join(pkgRoot, 'lib', 'client.flow.js'), 'utf8');

  const loadUmd = (code, asyncLoader) => {
    let entry;
    const win = { __ModuleLoader__: { load(e) { entry = e; } } };
    const req = (id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return JsxRuntime;
      if (id === 'react-dom') return ReactDOM;
      throw new Error('Unexpected import: ' + id);
    };
    req.async = asyncLoader;
    vm.runInNewContext(code, { window: win, globalThis, URL, setTimeout, clearTimeout, console });
    return entry.factory(wrapViewRequire(req));
  };

  const flowChunkMod = loadUmd(flowCode);
  assert.equal(typeof flowChunkMod.FlowDiagramBlock, 'function');
  assert.equal(typeof flowChunkMod.flowDiagramCss, 'string');

  let requestedChunks = [];
  const clientMod = loadUmd(clientCode, async (spec) => {
    requestedChunks.push(spec);
    if (spec === './client.flow.js') return flowChunkMod;
    throw new Error('Unexpected chunk: ' + spec);
  });

  let markdownViewer;
  clientMod.apply({
    inject(_deps, cb) {
      cb({
        betterSidebar: {
          version: '0.33.0',
          fileIcon: () => null,
          openFile() {},
          registerFileViewer(def) {
            if (def.id === 'better-view:markdown') markdownViewer = def;
            return () => {};
          },
        },
        locale: {
          register: () => () => {},
          bind: () => k => k,
        },
        effect: fn => fn(),
      });
    },
  });
  assert.ok(markdownViewer);

  const mdWithFlow = [
    '# Flow Doc',
    '',
    '```flow-diagram',
    JSON.stringify({
      title: 'Auth Flow',
      columns: [{
        id: 'c1',
        title: 'Stage 1',
        nodes: [
          { id: 'safe', title: 'Safe Node', file: 'src/safe.js#L8-L16' },
          { id: 'unsafe', title: 'Escape Node', file: '../../etc/passwd' },
        ],
      }],
      edges: [],
    }),
    '```',
  ].join('\n');

  const fixtureCwd = path.join(os.tmpdir(), 'dsh-flow-fixture-repo').replace(/\\/g, '/');
  const fixtureDoc = `${fixtureCwd}/docs/arch.md`;

  const html = renderToStaticMarkup(React.createElement(markdownViewer.component, {
    scope: { sessionId: 's1', cwd: fixtureCwd },
    path: fixtureDoc,
    content: mdWithFlow,
    toolbar: 'host',
  }));
  assert.match(html, /data-dbp-annotation-kind="flow-diagram"/);

  // Also test FlowDiagramBlock directly for safe vs escaped node file links
  const opened = [];
  const blockHtml = renderToStaticMarkup(React.createElement(flowChunkMod.FlowDiagramBlock, {
    code: JSON.stringify({
      title: 'Direct Block',
      columns: [{
        id: 'c1',
        title: 'Stage 1',
        nodes: [
          { id: 'safe', title: 'Safe Node', file: 'src/safe.js#L8-L16' },
          { id: 'unsafe', title: 'Escape Node', file: '../../etc/passwd' },
        ],
      }],
      edges: [],
    }),
    workspaceCwd: fixtureCwd,
    filePath: fixtureDoc,
    openFile: link => opened.push(link),
  }));
  assert.match(blockHtml, /safe\.js#L8-L16/);
  assert.doesNotMatch(blockHtml, /passwd/);
  assert.equal(requestedChunks.length, 0); // Static render doesn't run effects; chunk verified directly above
});

test('HTML sandbox preserves 1:1 line numbers, formats composer fix prompts, and validates isolated JSON template structure', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let entry;
  const win = { __ModuleLoader__: { load(e) { entry = e; } } };
  const req = (id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return JsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    throw new Error('Unexpected import: ' + id);
  };
  vm.runInNewContext(clientCode, { window: win, globalThis, URL, setTimeout, clearTimeout, console });
  const mod = entry.factory(wrapViewRequire(req));

  const sampleHtml = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <meta charset="utf-8">',
    '</head>',
    '<body>',
    '  <script>',
    '    const broken = {',
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n');

  const augmentedInline = mod.buildAugmentedHtmlDocument(sampleHtml, {
    dark: true,
    channelId: 'ch-1',
    surfaceMode: 'inline',
  });
  const augmentedModal = mod.buildAugmentedHtmlDocument(sampleHtml, {
    dark: false,
    channelId: 'ch-2',
    surfaceMode: 'modal',
  });

  // Zero-newline injection ensures line 8 in source remains exact line 8 in augmented document!
  assert.equal(augmentedInline.split('\n').length, sampleHtml.split('\n').length);
  assert.equal(augmentedInline.split('\n')[7], '    const broken = {');
  assert.match(augmentedInline, /"inline"/);
  assert.match(augmentedModal, /"modal"/);
  assert.match(augmentedInline, /dbv-html-error/);

  const fixPrompt = mod.formatHtmlFixPrompt('agy-workflow-preview.html', [
    { message: "Uncaught SyntaxError: Unexpected token ':'", line: 71, col: 12 },
  ]);
  assert.match(fixPrompt, /`agy-workflow-preview\.html#L71:12`/);
  assert.match(fixPrompt, /Unexpected token ':'/);

  // Validate upgraded workflow_template.html has isolated #flow-graph-data JSON and valid #flow-engine JS
  const tplRaw = await readFile(path.join(pkgRoot, 'skills', 'flow-diagram', 'resources', 'workflow_template.html'), 'utf8');
  const jsonMatch = /<script id="flow-graph-data" type="application\/json">\s*([\s\S]*?)\s*<\/script>/.exec(tplRaw);
  assert.ok(jsonMatch, 'Expected isolated #flow-graph-data JSON script tag');
  const parsedTplGraph = JSON.parse(jsonMatch[1]);
  assert.equal(parsedTplGraph.columns.length, 3);

  const engineMatch = /<script id="flow-engine">([\s\S]*?)<\/script>/.exec(tplRaw);
  assert.ok(engineMatch, 'Expected isolated #flow-engine script tag');
  assert.doesNotThrow(() => new vm.Script(engineMatch[1]));
});

test('workflow preview eliminates sidebar width-threshold flicker across bridge metrics, 99% scale boundary, and flow-diagram padding', async () => {
  const viewCss = await readFile(path.join(pkgRoot, 'src', 'better-view.css'), 'utf8');
  const tplRaw = await readFile(path.join(pkgRoot, 'skills', 'flow-diagram', 'resources', 'workflow_template.html'), 'utf8');
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  const flowCode = await readFile(path.join(pkgRoot, 'lib', 'client.flow.js'), 'utf8');

  // 1. Stage CSS & offline template invariants
  assert.match(viewCss, /\.dbv-html-stage\s*\{[^}]*scrollbar-gutter:\s*stable/s);
  assert.match(viewCss, /\.dbv-html-stage\[data-scale-mode="fit"\]\[data-fit-clamped="false"\]\s*\{[^}]*overflow-x:\s*hidden/s);
  assert.match(tplRaw, /html\[data-dbv-surface="inline"\]\s+#viewport\s*\{\s*overflow-x:\s*visible;/);
  assert.match(tplRaw, /<svg id="edges-svg" data-dbv-fluid-svg=""><\/svg>/);
  assert.match(tplRaw, /setAttribute\("data-dbv-min-width"/);
  assert.doesNotMatch(tplRaw, /stageEl\.style\.paddingRight\s*=/);

  const loadUmd = (code) => {
    let entry;
    let activeWin = { __ModuleLoader__: { load(e) { entry = e; } } };
    const req = (id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return JsxRuntime;
      if (id === 'react-dom') return ReactDOM;
      throw new Error('Unexpected import: ' + id);
    };
    const sandbox = {
      get window() { return activeWin ?? globalThis.window; },
      get document() { return globalThis.document; },
      get ResizeObserver() { return globalThis.ResizeObserver; },
      globalThis,
      URL,
      setTimeout,
      clearTimeout,
      console,
    };
    vm.runInNewContext(code, sandbox);
    activeWin = null;
    return entry.factory(wrapViewRequire(req));
  };

  const mod = loadUmd(clientCode);
  const flowMod = loadUmd(flowCode);

  // 2. Bridge script keeps naturalWidth & naturalHeight invariant across wide and scaled viewports
  const augmented = mod.buildAugmentedHtmlDocument('<!DOCTYPE html><html><head></head><body></body></html>', {
    dark: false,
    channelId: 'ch-flicker',
    surfaceMode: 'inline',
  });
  const bridgeMatch = /<script data-dbv-bridge>([\s\S]*?)<\/script>/.exec(augmented);
  assert.ok(bridgeMatch, 'Expected injected bridge script');

  const posted = [];
  let winW = 1280;
  let winH = 680;
  let rafQueue = [];
  let resizeHandler = null;
  const gridChild = { tagName: 'DIV' };
  const fluidSvg = {
    tagName: 'SVG',
    parentElement: {
      children: [gridChild],
      style: {},
    },
    hasAttribute: k => k === 'data-dbv-fluid-svg',
    getAttribute: (k) => {
      if (k === 'viewBox') return `0 0 ${winW - 24} 520`;
      if (k === 'width') return String(winW - 24);
      return '';
    },
    getBoundingClientRect: () => ({ left: 12, top: 48, right: winW - 12, bottom: 512, width: winW - 24, height: 464 }),
  };
  fluidSvg.parentElement.children.push(fluidSvg);

  const mockBody = {
    scrollWidth: 982,
    scrollHeight: 520,
    offsetHeight: 520,
  };
  const mockDocEl = {
    classList: { toggle() {} },
    setAttribute() {},
    getAttribute: k => (k === 'data-dbv-min-width' ? '982' : null),
    get clientWidth() { return winW; },
    get clientHeight() { return winH; },
    get scrollWidth() { return Math.max(winW, 982); },
    get scrollHeight() { return Math.max(winH, 520); },
  };
  const bridgeWin = {
    get innerWidth() { return winW; },
    get innerHeight() { return winH; },
    scrollY: 0,
    parent: { postMessage(msg) { posted.push(msg); } },
    addEventListener(type, cb) { if (type === 'resize') resizeHandler = cb; },
    requestAnimationFrame(cb) { rafQueue.push(cb); return rafQueue.length; },
    getComputedStyle(el) {
      if (el === fluidSvg) return { position: 'absolute' };
      if (el === fluidSvg.parentElement) return { position: 'relative' };
      if (el === mockBody) return { marginTop: '0px', marginBottom: '0px' };
      return { position: 'static' };
    },
  };
  const bridgeDoc = {
    readyState: 'complete',
    documentElement: mockDocEl,
    body: mockBody,
    querySelectorAll: sel => (sel === 'svg' ? [fluidSvg] : []),
    addEventListener() {},
  };
  vm.runInNewContext(bridgeMatch[1], {
    window: bridgeWin,
    document: bridgeDoc,
    requestAnimationFrame: bridgeWin.requestAnimationFrame,
    setTimeout: (cb) => { cb(); return 1; },
    clearTimeout() {},
    Event: class Event { constructor(t) { this.type = t; } },
  });
  while (rafQueue.length > 0) rafQueue.shift()();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].naturalWidth, 982, 'Must report intrinsic data-dbv-min-width rather than expanded fluid SVG width');
  assert.equal(posted[0].naturalHeight, 520, 'Must report true body content height rather than viewport scrollHeight (680)');

  // Simulate host shrinking sidebar into critical boundary (975px) & stretching iframe height via stageHeight / scale (960px)
  winW = 975;
  winH = 960;
  resizeHandler?.();
  while (rafQueue.length > 0) rafQueue.shift()();
  assert.equal(posted.length, 1, 'Viewport resize must not cause feedback metric drift or ping-pong postMessages');

  // 3. FlowDiagramBlock with rightmost rail-right edge stays idempotent across repeated ResizeObserver ticks
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react-dom/test-utils');

  const roCallbacks = [];
  class MockResizeObserver {
    constructor(cb) { this.cb = cb; roCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  }

  class DomNode extends EventTarget {
    constructor(nodeType, doc) {
      super();
      this.nodeType = nodeType;
      this.ownerDocument = doc;
      this.childNodes = [];
      this.parentNode = null;
    }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }
    appendChild(c) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c);
      if (c.parentNode) c.parentNode.removeChild(c);
      const i = this.childNodes.indexOf(ref);
      c.parentNode = this;
      this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c);
      return c;
    }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
      return c;
    }
    contains(n) {
      for (let cur = n; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
  }
  class DomText extends DomNode {
    constructor(v, doc) { super(3, doc); this.nodeValue = String(v); }
    get textContent() { return this.nodeValue; }
  }
  let mockStageWidth = 975;
  let detectedChannel = '';
  class DomEl extends DomNode {
    constructor(tag, doc) {
      super(1, doc);
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.localName = tag.toLowerCase();
      this.attrs = new Map();
      this.style = {};
      this.dataset = {};
      this.contentWindow = {
        postMessage(payload) {
          if (payload?.channel) detectedChannel = payload.channel;
        },
      };
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k.startsWith('data-')) {
        this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
      }
    }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    set className(v) { this.setAttribute('class', v); }
    get className() { return this.getAttribute('class') ?? ''; }
    get clientWidth() {
      return this.className.includes('dbv-html-stage') ? mockStageWidth + 24 : 600;
    }
    get clientHeight() {
      return this.className.includes('dbv-html-stage') ? 540 + 16 : 300;
    }
    get offsetWidth() {
      return this.className.includes('dbf-stage') ? 600 : 160;
    }
    get offsetHeight() {
      return this.className.includes('dbf-stage') ? 260 : 54;
    }
    getBoundingClientRect() {
      if (this.className.includes('dbf-stage')) {
        return { left: 0, top: 0, right: 600, bottom: 260, width: 600, height: 260 };
      }
      const padR = parseFloat(this.parentNode?.parentNode?.style?.paddingInlineEnd) || 30;
      const rightEdge = 600 - padR;
      const id = this.dataset?.nodeId;
      const rowTop = id === 'n1' ? 36 : id === 'n2' ? 110 : 184;
      return { left: rightEdge - 160, top: rowTop, right: rightEdge, bottom: rowTop + 54, width: 160, height: 54 };
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) out.push(c);
            else if (c.localName === sel.toLowerCase()) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }
  class DomDoc extends EventTarget {
    constructor() {
      super();
      this.nodeType = 9;
      this.defaultView = new EventTarget();
      this.defaultView.document = this;
      this.defaultView.Node = DomNode;
      this.defaultView.Element = DomEl;
      this.defaultView.HTMLElement = DomEl;
      this.defaultView.HTMLIFrameElement = class HTMLIFrameElement extends DomEl {};
      this.defaultView.getComputedStyle = el => ({
        paddingLeft: el?.className?.includes('dbv-html-stage') ? '12px' : '0px',
        paddingRight: el?.className?.includes('dbv-html-stage') ? '12px' : '0px',
        paddingTop: el?.className?.includes('dbv-html-stage') ? '8px' : '0px',
        paddingBottom: el?.className?.includes('dbv-html-stage') ? '8px' : '0px',
      });
      this.defaultView.requestAnimationFrame = (cb) => { cb(); return 1; };
      this.defaultView.cancelAnimationFrame = () => {};
      this.head = new DomEl('head', this);
      this.body = new DomEl('body', this);
      this.head.parentNode = this;
      this.body.parentNode = this;
      this.childNodes = [this.head, this.body];
    }
    createElement(tag) { return new DomEl(tag, this); }
    createElementNS(_ns, tag) { return new DomEl(tag, this); }
    createTextNode(t) { return new DomText(t, this); }
  }

  const doc = new DomDoc();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.ResizeObserver = MockResizeObserver;

  try {
    // 3a. Verify HtmlPreviewSurface scales smoothly inside the former 99% dead-zone (975px vs 982px)
    let capturedListener;
    doc.defaultView.addEventListener = (type, fn) => {
      if (type === 'message') capturedListener = fn;
    };
    const htmlMount = doc.body.appendChild(doc.createElement('div'));
    const htmlRoot = createRoot(htmlMount);
    await act(async () => {
      htmlRoot.render(React.createElement(mod.BetterHtmlViewer, {
        scope: { sessionId: 's1', cwd: os.tmpdir() },
        path: 'workflow.html',
        content: '<!DOCTYPE html><html><head></head><body><p>ok</p></body></html>',
        toolbar: 'host',
      }));
    });
    const iframeEl = htmlMount.querySelector('iframe');
    assert.ok(iframeEl, 'Expected sandboxed iframe');
    assert.ok(detectedChannel.startsWith('dbv-html-'), `Expected channel id, got ${detectedChannel}`);

    await act(async () => {
      capturedListener?.({
        source: iframeEl.contentWindow,
        origin: 'null',
        data: { type: 'dbv-html-metrics', channel: detectedChannel, naturalWidth: 982, naturalHeight: 520 },
      });
    });
    // At stageSize.width = 975 (< 982 - 1), must be scaled (~0.9928), NOT stuck unscaled!
    assert.equal(iframeEl.style.width, '982px');
    assert.match(String(iframeEl.style.transform), /^scale\(0\.99/);

    // Widen stage to 983px (>= 982 + 1) -> smoothly exits scale back to 100%
    mockStageWidth = 983;
    await act(async () => {
      for (const cb of roCallbacks) cb();
    });
    assert.equal(iframeEl.style.width, '100%');
    assert.equal(iframeEl.style.transform || '', '');

    await act(async () => { htmlRoot.unmount(); });

    // 3b. Verify FlowDiagramBlock with rail-right edge never mutates paddingInlineEnd across ResizeObserver ticks
    roCallbacks.length = 0;
    const flowMount = doc.body.appendChild(doc.createElement('div'));
    const flowRoot = createRoot(flowMount);
    await act(async () => {
      flowRoot.render(React.createElement(flowMod.FlowDiagramBlock, {
        code: JSON.stringify({
          title: 'Rail Stability',
          columns: [{
            id: 'c1',
            title: 'Stage 1',
            nodes: [
              { id: 'n1', row: 1, title: 'Top' },
              { id: 'n2', row: 2, title: 'Blocker' },
              { id: 'n3', row: 3, title: 'Bottom' },
            ],
          }],
          edges: [{ from: 'n1', to: 'n3', tone: 'primary' }],
        }),
      }));
    });
    const stageDiv = flowMount.querySelector('.dbf-stage');
    const svgNode = flowMount.querySelector('svg');
    assert.ok(stageDiv && svgNode, 'Expected rendered flow stage and SVG');
    const initialPadEnd = stageDiv.style.paddingInlineEnd;
    const initialPadBottom = stageDiv.style.paddingBlockEnd;
    const initialSvgW = svgNode.getAttribute('width');
    assert.equal(initialPadEnd, '30px');

    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        for (const cb of roCallbacks) cb();
      });
      assert.equal(stageDiv.style.paddingInlineEnd, initialPadEnd, 'paddingInlineEnd must remain static');
      assert.equal(stageDiv.style.paddingBlockEnd, initialPadBottom, 'paddingBlockEnd must converge idempotently');
      assert.equal(svgNode.getAttribute('width'), initialSvgW, 'SVG width must not oscillate');
    }

    await act(async () => { flowRoot.unmount(); });
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test('host /better-view/api/doc-meta rejects untrusted fallbackCwd when session is missing or unmapped', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'better-view-docmeta-'));
  try {
    const skillDir = path.join(tmpDir, '.agents', 'skills', 'demo');
    await mkdir(path.join(skillDir, 'scripts'), { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: demo\n---\n# Demo\n');
    await writeFile(path.join(skillDir, 'scripts', 'run.mjs'), 'export {};\n');

    let registeredRoute;
    const sessionMap = new Map([['mapped-session', { header: { cwd: tmpDir } }]]);
    applyHost({
      inject(deps, cb) {
        if (deps.includes('commands')) return;
        cb({
          connection: { admit: () => ({ peer: {} }) },
          sessions: { get: id => sessionMap.get(id) },
          webServer: {
            register(route) {
              registeredRoute = route;
              return () => {};
            },
          },
          effect: fn => fn(),
        });
      },
    }, {});

    const postDocMeta = async (bodyObj) => {
      let status = 0;
      let rawBody = '';
      const req = {
        method: 'POST',
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify(bodyObj), 'utf8');
        },
      };
      const res = {
        writeHead(code) { status = code; },
        end(str) { rawBody = str; },
      };
      await registeredRoute.handler(req, res);
      return { status, json: JSON.parse(rawBody) };
    };

    // Unmapped sessionId with attacker-supplied fallback cwd must return empty companions.
    const unmapped = await postDocMeta({
      sessionId: 'unknown-session',
      path: '.agents/skills/demo/SKILL.md',
      cwd: tmpDir,
      kind: 'skill',
    });
    assert.equal(unmapped.status, 200);
    assert.deepEqual(unmapped.json.companions, []);

    // Missing sessionId with attacker-supplied fallback cwd must also return empty companions.
    const missing = await postDocMeta({
      path: '.agents/skills/demo/SKILL.md',
      cwd: tmpDir,
      kind: 'skill',
    });
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.json.companions, []);

    // Valid Host-mapped session resolves workspace cwd from session service only (ignoring caller cwd).
    const valid = await postDocMeta({
      sessionId: 'mapped-session',
      path: '.agents/skills/demo/SKILL.md',
      cwd: '/untrusted/other/path',
      kind: 'skill',
    });
    assert.equal(valid.status, 200);
    assert.deepEqual(valid.json.companions, [
      { dir: 'scripts', count: 1, files: ['run.mjs'] },
    ]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTML viewer enforces layered offline CSP, comment/script-safe head injection, and naturalHeight clamping', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let entry;
  let activeWin = { __ModuleLoader__: { load(e) { entry = e; } } };
  const req = (id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return JsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    throw new Error('Unexpected import: ' + id);
  };
  vm.runInNewContext(clientCode, {
    get window() { return activeWin ?? globalThis.window; },
    get document() { return globalThis.document; },
    get ResizeObserver() { return globalThis.ResizeObserver; },
    globalThis,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console,
  });
  activeWin = null;
  const mod = entry.factory(wrapViewRequire(req));

  // 1. Offline CSP meta tag injected on single line (zero newlines), preserving 1:1 line numbers.
  const baseHtml = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <title>Offline Flow</title>',
    '</head>',
    '<body>',
    '  <img src="https://evil.example/pixel.png" />',
    '  <script>const line8 = true;</script>',
    '</body>',
    '</html>',
  ].join('\n');
  const augOffline = mod.buildAugmentedHtmlDocument(baseHtml, { channelId: 'csp-1' });
  assert.equal(augOffline.split('\n').length, baseHtml.split('\n').length, 'CSP injection must add zero newlines');
  assert.equal(augOffline.split('\n')[7], '  <script>const line8 = true;</script>');
  const cspMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(augOffline);
  assert.ok(cspMatch, 'Expected offline CSP meta tag');
  const csp = cspMatch[1];
  for (const directive of [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:;',
    'font-src data: blob:',
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(csp.includes(directive), `CSP missing "${directive}": ${csp}`);
  }
  assert.doesNotMatch(csp, /evil\.example/i);

  // 2. Rewritten local images allowlist only their exact local origin (loopback or dsh-app:).
  const localImgHtml = '<!DOCTYPE html><html><head></head><body><img src="./assets/a.png"><img src="https://evil.example/b.png"></body></html>';
  const augWebLocal = mod.buildAugmentedHtmlDocument(localImgHtml, {
    channelId: 'csp-web',
    filePath: '/workspace/app/docs/page.html',
    scope: { sessionId: 's1', cwd: '/workspace/app' },
    betterSidebar: { hostRouteUrl: p => `http://127.0.0.1:4399/${p}` },
  });
  const webCsp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(augWebLocal)?.[1] ?? '';
  assert.ok(webCsp.includes('img-src data: blob: http://127.0.0.1:4399;'), `Unexpected web img-src: ${webCsp}`);
  assert.ok(webCsp.includes("connect-src 'none'"));
  assert.doesNotMatch(webCsp, /evil\.example/);

  const augDesktopLocal = mod.buildAugmentedHtmlDocument(localImgHtml, {
    channelId: 'csp-desk',
    filePath: '/workspace/app/docs/page.html',
    scope: { sessionId: 's1', cwd: '/workspace/app' },
    pageHref: 'dsh-app://app/index.html',
  });
  const deskCsp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(augDesktopLocal)?.[1] ?? '';
  assert.ok(deskCsp.includes('img-src data: blob: dsh-app:;'), `Unexpected desktop img-src: ${deskCsp}`);

  // 3. Comment-safe and <script>-safe <head> / <html> injection.
  const commentHeadHtml = '<!-- <head>fake</head> --><!DOCTYPE html><html><head><title>Real</title></head><body>ok</body></html>';
  const augComment = mod.buildAugmentedHtmlDocument(commentHeadHtml, { channelId: 'csp-cmt' });
  assert.equal(augComment.startsWith('<!-- <head>fake</head> --><!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"'), true);

  const scriptHeadHtml = '<!DOCTYPE html><html><body><script>const tag = "<head>";</script><p>ok</p></body></html>';
  const augScript = mod.buildAugmentedHtmlDocument(scriptHeadHtml, { channelId: 'csp-scr' });
  assert.equal(augScript.startsWith('<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"'), true);
  assert.ok(augScript.includes('const tag = "<head>";'));

  const fragmentScriptHtml = '<script>const fake = "<html><head>";</script><p>frag</p>';
  const augFrag = mod.buildAugmentedHtmlDocument(fragmentScriptHtml, { channelId: 'csp-frag' });
  assert.equal(augFrag.startsWith('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"'), true);
  assert.ok(augFrag.endsWith('<body><script>const fake = "<html><head>";</script><p>frag</p></body></html>'));

  // 4. naturalHeight & naturalWidth clamping against OOM DoS via postMessage.
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react-dom/test-utils');
  let detectedChannel = '';
  let msgHandler = null;
  class ClampNode extends EventTarget {
    constructor(nodeType, doc) {
      super();
      this.nodeType = nodeType;
      this.ownerDocument = doc;
      this.childNodes = [];
      this.parentNode = null;
    }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c);
      if (c.parentNode) c.parentNode.removeChild(c);
      const i = this.childNodes.indexOf(ref);
      c.parentNode = this;
      this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c);
      return c;
    }
    removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; }
    contains(n) {
      for (let cur = n; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
  }
  class ClampEl extends ClampNode {
    constructor(tag, doc) {
      super(1, doc);
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.localName = tag.toLowerCase();
      this.attrs = new Map();
      this.style = {};
      this.dataset = {};
      this.contentWindow = { postMessage(p) { if (p?.channel) detectedChannel = p.channel; } };
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    set className(v) { this.setAttribute('class', v); }
    get className() { return this.getAttribute('class') ?? ''; }
    set textContent(v) {
      this.childNodes = v ? [Object.assign(new ClampNode(3, this.ownerDocument), { nodeValue: String(v) })] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
    get textContent() { return this.childNodes.map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(''); }
    get clientWidth() { return 800; }
    get clientHeight() { return 500; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (sel === c.localName || (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1)))) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }
  const doc = new EventTarget();
  doc.nodeType = 9;
  doc.defaultView = new EventTarget();
  doc.defaultView.document = doc;
  doc.defaultView.Node = ClampNode;
  doc.defaultView.Element = ClampEl;
  doc.defaultView.HTMLElement = ClampEl;
  doc.defaultView.HTMLIFrameElement = class HTMLIFrameElement extends ClampEl {};
  doc.defaultView.addEventListener = (type, fn) => { if (type === 'message') msgHandler = fn; };
  doc.defaultView.removeEventListener = () => {};
  doc.defaultView.getComputedStyle = () => ({ paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px' });
  doc.defaultView.requestAnimationFrame = (cb) => { cb(); return 1; };
  doc.defaultView.cancelAnimationFrame = () => {};
  doc.head = new ClampEl('head', doc);
  doc.body = new ClampEl('body', doc);
  doc.head.parentNode = doc;
  doc.body.parentNode = doc;
  doc.childNodes = [doc.head, doc.body];
  doc.createElement = tag => new ClampEl(tag, doc);
  doc.createElementNS = (_ns, tag) => new ClampEl(tag, doc);
  doc.createTextNode = v => Object.assign(new ClampNode(3, doc), { nodeValue: String(v) });

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  try {
    const mount = doc.body.appendChild(doc.createElement('div'));
    const root = createRoot(mount);
    await act(async () => {
      root.render(React.createElement(mod.BetterHtmlViewer, {
        scope: { sessionId: 's1', cwd: '/workspace/app' },
        path: 'huge.html',
        content: '<!DOCTYPE html><html><head></head><body><p>huge</p></body></html>',
        toolbar: 'host',
      }));
    });
    const iframe = mount.querySelector('iframe');
    assert.ok(iframe && detectedChannel);
    await act(async () => {
      msgHandler?.({
        source: iframe.contentWindow,
        origin: 'null',
        data: { type: 'dbv-html-metrics', channel: detectedChannel, naturalWidth: 999_999, naturalHeight: 999_999 },
      });
    });
    assert.equal(iframe.style.height, `${mod.MAX_HTML_HEIGHT}px`);
    assert.equal(iframe.style.width, '2400px');
    await act(async () => { root.unmount(); });
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test('DocAnchor blocks rejected file/drive links and computeRelativeWorkspacePath respects platform case and / root', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    console,
    URL,
    URLSearchParams,
  });
  const mod = captured.factory(wrapViewRequire((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return ReactDOM;
    if (modName === 'react/jsx-runtime') return JsxRuntime;
    throw new Error(`Unexpected module require: ${modName}`);
  }));

  // 1. Rejected file:// and drive-path URLs never fall through to <a href="...">
  const md = [
    '[outside-file](file:///etc/passwd)',
    '[outside-drive](C:/Windows/win.ini)',
    '[safe-ext](https://example.com/docs)',
  ].join('\n\n');
  const rendered = renderToStaticMarkup(React.createElement(mod.BetterDocViewer, {
    scope: { sessionId: 's1', cwd: '/workspace/project' },
    path: '/workspace/project/README.md',
    content: md,
    toolbar: 'host',
  }));
  assert.doesNotMatch(rendered, /href="file:\/\//i);
  assert.doesNotMatch(rendered, /href="C:\//i);
  assert.match(rendered, /<span>outside-file<\/span>/);
  assert.match(rendered, /<span>outside-drive<\/span>/);
  assert.match(rendered, /href="https:\/\/example\.com\/docs"/);

  // 2. computeRelativeWorkspacePath: Windows drive/UNC case-insensitive, POSIX case-sensitive, / root clean
  assert.equal(mod.computeRelativeWorkspacePath('c:/Repo/App/src/index.js', 'C:\\Repo\\App'), 'src/index.js');
  assert.equal(mod.computeRelativeWorkspacePath('//SERVER/Share/Repo/README.md', '\\\\server\\share\\repo'), 'README.md');
  assert.equal(mod.computeRelativeWorkspacePath('/Workspace/App/src/index.js', '/Workspace/App'), 'src/index.js');
  assert.equal(mod.computeRelativeWorkspacePath('/workspace/app/src/index.js', '/Workspace/App'), '/workspace/app/src/index.js');
  assert.equal(mod.computeRelativeWorkspacePath('/srv/docs/guide.md', '/'), 'srv/docs/guide.md');
  assert.equal(mod.computeRelativeWorkspacePath('//server/share/a.md', '/'), '//server/share/a.md');
});
