import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import ReactDOM from 'react-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { classifyDocument, splitCarouselSlides } from '../src/doc-classifier.js';
import { extractTocItems } from '../src/markdown-plugins.js';
import { resolveDocImageSrc, resolveDocLink } from '../src/workspace-media.js';
import { inspectCompanionDirs } from '../src/host.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

  const exportsObj = captured.factory((modName) => {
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
  });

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
  };
  const statefulExports = captured.factory((modName) => {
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
  });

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
        lastSection = kids.find(el => el?.type === 'section' || typeof el?.type === 'function' && el.type !== StatefulCodeViewer);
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
    return { flush, isPreviewHidden: () => Boolean(lastSection?.props?.hidden), isCodeMounted: () => hasCode };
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

  const htmlPreviewMarkup = renderToStaticMarkup(registeredHtmlViewer.component({
    ctx: mockScope,
    scope: { sessionId: 's1', cwd: 'D:/repo' },
    path: 'D:/repo/docs/workflow.html',
    title: 'workflow.html',
    viewerId: 'better-view:html',
    content: sampleHtml,
    toolbar: 'host',
  }));
  assert.match(htmlPreviewMarkup, /class="dbp-preview dbv-html-preview"/);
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
  toolbarControls.setMode('edit');
  htmlSession.flush();
  assert.equal(toolbarState.mode, 'edit');
  assert.equal(htmlSession.isPreviewHidden(), true);
  assert.equal(htmlSession.isCodeMounted(), true);
  toolbarControls.setMode('preview');
  htmlSession.flush();
  assert.equal(toolbarState.mode, 'preview');
  assert.equal(htmlSession.isPreviewHidden(), false);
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
  const mod = captured.factory((modName) => {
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
  });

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
    } else {
      assert.equal(typeof mod.MermaidBlock, 'function');
      assert.equal(typeof mod.mermaidCss, 'string');
    }
  }
});
