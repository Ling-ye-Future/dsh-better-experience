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

  let registeredViewer;
  const mockSidebar = {
    version: '0.33.0',
    fileIcon: () => null,
    openFile: () => {},
    getFileViewers: () => [{
      id: 'code',
      component: p => React.createElement('div', { 'data-delegated-code-editor': p.path }),
    }],
    registerFileViewer(desc) {
      registeredViewer = desc;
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
  assert.equal(registeredViewer.id, 'better-view:markdown');
  assert.equal(registeredViewer.priority, 20);
  assert.deepEqual([...registeredViewer.exts], ['md', 'markdown', 'mdx']);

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
  assert.equal(extractTocItems('# Release Guide\n## Verification', 'p-').length, 2);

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
