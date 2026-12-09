import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import YAML from 'yaml';
import { transform } from 'esbuild';
import { createLatexChunkScope } from './helpers/latex-chunk-loader.mjs';

const require = createRequire(import.meta.url);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Compiled lib/client.js registers Workbench Tab, .tex/.bib & .pdf Viewers, pluginToggles, TabActions, FileActions, and FileIcons cleanly', async () => {
  const [clientCode, editorSrc, pdfSrc, cssSrc, patchRaw, localeZh, localeEn] = await Promise.all([
    readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'tex-editor-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'pdf-viewer-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'better-latex.css'), 'utf8'),
    readFile(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8'),
    readFile(path.join(pkgRoot, 'locale', 'zh.json'), 'utf8'),
    readFile(path.join(pkgRoot, 'locale', 'en.json'), 'utf8'),
  ]);

  // Verify light/dark theme safety & flicker-free PdfPageCanvas key regression
  assert.doesNotMatch(editorSrc, /#60a5fa|#94a3b8|#cbd5e1|#93c5fd/, 'tex-editor-chunk.tsx must not use hardcoded dark hover hexes');
  assert.match(pdfSrc, /#page=\$\{safePage\}&view=FitH/, 'Native Chromium PDFium viewer must preserve #page=N forward SyncTeX jump');
  assert.doesNotMatch(pdfSrc, /pdfjs-dist/, 'Native PDF viewer must not bundle pdfjs-dist');
  assert.match(cssSrc, /--dsh-hairline/, 'better-latex.css must harmonize with minimalist.css tokens');

  assert.doesNotMatch(editorSrc, /actionSplitPdf|分栏看 PDF/);
  for (const locale of [localeZh, localeEn]) assert.equal(JSON.parse(locale).ui.actionSplitPdf, undefined);

  // Verify standalone cordis.patch.yml double-mount guard recognizes both @local/dsh-better-latex and legacy dsh-better-latex
  const patchDoc = YAML.parseDocument(patchRaw);
  const patchRow = patchDoc.contents.items[0].get('insert').items[0];
  assert.equal(patchRow.get('name'), '@local/dsh-better-latex');
  const guardExpr = patchRow.get('disabled', true).value;
  const evalGuard = entries => Boolean(new Function('ctx', `return (${guardExpr});`)({ loader: { entries: () => entries } }));
  assert.equal(evalGuard([]), false);
  assert.equal(evalGuard([{ options: { id: 'old', name: 'dsh-better-latex', disabled: false } }]), true);

  let loadedModule = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          assert.equal(spec.id, '@local/dsh-better-latex');
          loadedModule = spec.factory((modName) => require(modName));
        },
      },
      location: { href: 'http://localhost:3000/' },
    },
    globalThis: null,
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(clientCode, sandbox);

  assert.ok(loadedModule);
  assert.equal(loadedModule.WORKBENCH_TAB_ID, 'better-latex:workbench');
  assert.equal(loadedModule.TEX_VIEWER_ID, 'better-latex:tex-editor');
  assert.equal(loadedModule.PDF_VIEWER_ID, 'better-latex:pdf-viewer');
  assert.equal(loadedModule.isCompatibleBetterSidebar({ version: '0.31.0' }), false);

  // Verify readSidebarPluginToggle reads plugin toggles from Better Sidebar API & props
  const settingsMock = {
    getPluginSetting: (id, key) => (id === 'better-latex:pdf-viewer' && key === 'defaultDarkPaper' ? true : undefined),
  };
  assert.equal(loadedModule.readSidebarPluginToggle(settingsMock, 'better-latex:pdf-viewer', 'defaultDarkPaper', false), true);
  assert.equal(loadedModule.readSidebarPluginToggle(settingsMock, 'better-latex:workbench', 'showBadBoxes', false, { showBadBoxes: true }), true);

  const registered = {
    tabs: [],
    viewers: [],
    tabActions: [],
    fileActions: [],
    fileIcons: [],
  };
  const disposers = [];

  const tabOpens = [];
  let canOpenWorkbench = true;
  let sidebarSnapshot;
  const mockBetterSidebar = {
    version: '0.33.0',
    isTabEnabled: () => canOpenWorkbench,
    getSnapshot: () => sidebarSnapshot,
    openFile() {},
    openTab(seed, scope) { tabOpens.push(JSON.parse(JSON.stringify({ seed, scope }))); },
    hostRouteUrl: p => `http://localhost:3000/${p}`,
    registerTab(desc) {
      registered.tabs.push(desc);
      return () => { registered.tabs = registered.tabs.filter(x => x !== desc); };
    },
    registerFileViewer(desc) {
      registered.viewers.push(desc);
      return () => { registered.viewers = registered.viewers.filter(x => x !== desc); };
    },
    registerTabAction(desc) {
      registered.tabActions.push(desc);
      return () => { registered.tabActions = registered.tabActions.filter(x => x !== desc); };
    },
    registerFileAction(desc) {
      registered.fileActions.push(desc);
      return () => { registered.fileActions = registered.fileActions.filter(x => x !== desc); };
    },
    registerFileIcon(desc) {
      registered.fileIcons.push(desc);
      return () => { registered.fileIcons = registered.fileIcons.filter(x => x !== desc); };
    },
  };

  const mockScope = {
    betterSidebar: mockBetterSidebar,
    locale: {
      register: () => () => {},
      bind: () => (k) => k,
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
    inject(_deps, cb) {
      cb(mockScope);
    },
  };

  loadedModule.apply(mockScope);

  assert.equal(registered.tabs.length, 1);
  assert.equal(registered.tabs[0].id, 'better-latex:workbench');
  assert.equal(registered.viewers.length, 2);
  assert.deepEqual(
    registered.viewers.map(v => v.id).sort(),
    ['better-latex:pdf-viewer', 'better-latex:tex-editor'],
  );
  assert.deepEqual(
    registered.tabActions.map(a => a.id).sort(),
    ['better-latex:tab-build', 'better-latex:tab-synctex'],
  );
  assert.equal(registered.fileActions.length, 2);
  assert.equal(registered.fileIcons.length, 2);

  const sync = registered.tabActions.find(action => action.id === 'better-latex:tab-synctex');
  const actions = file => sync.run({ tabType: 'editor', sessionId: 'sess', path: file });
  const calls = [];
  let clientStore;
  const box = { pdfPath: 'chapterB/main.pdf', page: 2, x: 40, y: 50, width: 120, height: 12 };
  sandbox.__dshLatexPreviewRpc__ = (action, payload, store) => {
    clientStore = store;
    calls.push({ action, ...payload });
    return { box };
  };
  // Cold launch: source path wins even when no editor cursor has registered yet.
  await actions('chapterB/main.tex');
  assert.deepEqual(calls[0], { action: 'synctex-forward', file: 'chapterB/main.tex', line: 1, column: 1, broadcast: false });
  assert.deepEqual(tabOpens[0], { seed: { type: 'better-latex:workbench' }, scope: { sessionId: 'sess' } });
  const { nonce } = clientStore.getSnapshot().studioForwardBox;
  assert.equal(clientStore.getSnapshot().lastForwardBox, null);
  assert.equal(clientStore.consumeForwardBox(nonce, false, box.pdfPath), false, 'standalone PDF cannot consume the targeted result');
  assert.equal(clientStore.consumeForwardBox(nonce, true, 'chapterA/main.pdf'), false, 'a same-name PDF in another directory cannot consume the result');
  assert.equal(clientStore.consumeForwardBox(nonce, true, box.pdfPath), true);
  assert.equal(clientStore.consumeForwardBox(nonce, true, box.pdfPath), false, 'the exact result is consumed once');

  clientStore.updateScope(mockBetterSidebar, { cwd: 'C:/project' });
  const register = (file, line, inStudio = false) => clientStore.registerActiveEditor({
    inStudio, filePath: file, relPath: file, getCursor: () => ({ line, column: 7 }),
  });
  const disposeTarget = register('C:/project/chapterB/main.tex', 18);
  const disposeOther = register('C:/project/chapterA/main.tex', 28);
  const disposeStudio = register('C:/project/chapterB/main.tex', 45, true);
  sidebarSnapshot = { sessionId: 'sess', state: { bottomSplits: { children: [{ tabs: [{ type: 'better-latex:workbench' }] }] } } };
  await actions('c:\\PROJECT\\chapterB\\MAIN.tex');
  assert.equal(calls.at(-1).line, 18);
  assert.equal(calls.at(-1).column, 7);
  assert.deepEqual(tabOpens.at(-1), { seed: { type: 'better-latex:workbench', target: 'bottom' }, scope: { sessionId: 'sess', cwd: 'C:/project' } });
  for (const dispose of [disposeTarget, disposeOther, disposeStudio]) dispose();

  const beforeError = tabOpens.length;
  canOpenWorkbench = false;
  await assert.rejects(actions('chapterB/main.tex'), /syncWorkbenchUnavailable/);
  canOpenWorkbench = true;
  sandbox.__dshLatexPreviewRpc__ = () => ({});
  await assert.rejects(actions('chapterB/main.tex'), /syncDataUnavailable/);
  assert.equal(tabOpens.length, beforeError);

  const pending = [];
  sandbox.__dshLatexPreviewRpc__ = () => new Promise(resolve => pending.push(resolve));
  const older = actions('chapterA/main.tex');
  const newer = actions('chapterB/main.tex');
  pending[1]({ box });
  await newer;
  pending[0]({ box: { ...box, pdfPath: 'chapterA/main.pdf' } });
  await older;
  assert.equal(tabOpens.length, beforeError + 1);
  assert.equal(clientStore.getSnapshot().studioForwardBox.pdfPath, 'chapterB/main.pdf');

  // Verify symbol insertion routing: visibility-aware fallback, preferStudio priority,
  // visibility handoff, and disconnected handle exclusion.
  const insertedCalls = [];
  let standaloneVisible = true;
  let studioVisible = false;
  let studioConnected = true;
  const standaloneHandle = {
    inStudio: false,
    filePath: 'C:/project/chapterA/main.tex',
    relPath: 'chapterA/main.tex',
    getCursor: () => ({ line: 10, column: 2 }),
    insertTemplate: tpl => { insertedCalls.push(['standalone', tpl]); return true; },
    isVisible: () => standaloneVisible,
    isConnected: () => true,
  };
  const studioHandle = {
    inStudio: true,
    filePath: 'C:/project/chapterB/main.tex',
    relPath: 'chapterB/main.tex',
    getCursor: () => ({ line: 5, column: 1 }),
    insertTemplate: tpl => { insertedCalls.push(['studio', tpl]); return true; },
    isVisible: () => studioVisible,
    isConnected: () => studioConnected,
  };
  const disposeStandalone = clientStore.registerActiveEditor(standaloneHandle, { focus: true });
  const disposeHiddenStudio = clientStore.registerActiveEditor(studioHandle, { focus: false });
  assert.equal(clientStore.getActiveEditor()?.relPath, 'chapterA/main.tex');
  assert.equal(clientStore.getActiveEditor({ preferStudio: true })?.relPath, 'chapterA/main.tex', 'hidden studio editor does not override visible standalone editor');
  assert.equal(clientStore.getActiveEditor()?.insertTemplate('\\alpha'), true);

  // When Studio editor becomes visible, preferStudio and setEditorVisibility route directly to Studio
  studioVisible = true;
  assert.equal(clientStore.getActiveEditor({ preferStudio: true })?.relPath, 'chapterB/main.tex');
  clientStore.setEditorVisibility(studioHandle, true);
  assert.equal(clientStore.getActiveEditor()?.relPath, 'chapterB/main.tex');
  assert.equal(clientStore.getActiveEditor()?.insertTemplate('\\gamma'), true);

  // Hiding Studio yields activeEditor back to visible standalone editor
  studioVisible = false;
  clientStore.setEditorVisibility(studioHandle, false);
  assert.equal(clientStore.getActiveEditor()?.relPath, 'chapterA/main.tex');

  // Unregistering standalone falls back to remaining connected studio editor
  disposeStandalone();
  assert.equal(clientStore.getActiveEditor()?.relPath, 'chapterB/main.tex');
  assert.equal(clientStore.getActiveEditor()?.insertTemplate('\\beta'), true);
  assert.deepEqual(insertedCalls, [['standalone', '\\alpha'], ['studio', '\\gamma'], ['studio', '\\beta']]);

  // Disconnected editor handle is ignored
  studioConnected = false;
  assert.equal(clientStore.getActiveEditor(), null);
  disposeHiddenStudio();
  assert.equal(clientStore.getActiveEditor(), null);

  for (const d of disposers) d();
  assert.equal(registered.tabs.length, 0);
  assert.equal(registered.viewers.length, 0);
  assert.equal(registered.tabActions.length, 0);
  assert.equal(registered.fileActions.length, 0);
  assert.equal(registered.fileIcons.length, 0);
});

test('LaTeX workbench layout, search panel, and capture-phase zoom regressions', async () => {
  const [workbenchSrc, studioSrc, clientSrc, editorSrc, pdfSrc, searchSrc] = await Promise.all([
    readFile(path.join(pkgRoot, 'src', 'client', 'workbench-tab.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'studio-shell.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'client.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'tex-editor-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'pdf-viewer-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'search-panel.ts'), 'utf8'),
  ]);

  // Build page removed "分栏预览 PDF" group, moved "打开文件" into actions grid with full-width Build CTA, and uses 2-row root header
  assert.doesNotMatch(workbenchSrc, /pdfTargetLabel|handleOpenSplitPdf|btnViewPdf/);
  assert.match(workbenchSrc, /className="dbl-root-header"/);
  assert.match(workbenchSrc, /className="dbl-root-pill"/);
  assert.match(workbenchSrc, /className="dbl-btn is-primary is-span-full"/);
  assert.match(workbenchSrc, /dbl-actions-grid[\s\S]*btnOpenTex/);

  // Residual split-PDF and pop-out triggers removed from workbench strip and studio panes
  assert.doesNotMatch(clientSrc, /SplitPdfIcon|openPdfToSide/);
  assert.doesNotMatch(studioSrc, /PopOutIcon|onPopOut=/);
  assert.match(studioSrc, /showWorkArea \|\| editorWasShownRef\.current \|\| openTabs\.length > 0/);
  assert.match(studioSrc, /<LatexWorkbenchPanel[\s\S]*scope=\{effectiveScope\}/);

  // Custom CodeMirror search panel + toolbar Search button
  assert.match(editorSrc, /createLatexSearchPanel/);
  assert.match(editorSrc, /<SearchIcon\b/);
  assert.doesNotMatch(editorSrc, /store\.openPdfToSide\(/);
  assert.match(searchSrc, /main-field/);
  assert.match(searchSrc, /dbl-cm-replace-row/);

  // Native Chromium PDFium viewer preserves #page=N forward SyncTeX jump & dark paper without pdfjs-dist
  assert.match(pdfSrc, /#page=\$\{safePage\}&view=FitH/);
  assert.match(pdfSrc, /URL\.revokeObjectURL/);
  assert.match(pdfSrc, /if \(!visible\) return undefined;/);
  assert.doesNotMatch(pdfSrc, /pdfjs-dist/);

  // Outline equation recognition & lazy KaTeX preview (without forcing CodeMirror chunk)
  assert.match(editorSrc, /export function renderLatexMathToHtml/);
  assert.match(editorSrc, /flashStartLine/);
  assert.match(workbenchSrc, /case 'equation': return 'EQ'/);
  assert.match(workbenchSrc, /filterEquations/);
  assert.match(workbenchSrc, /dbl-outline-math-popover/);
  assert.match(workbenchSrc, /loadOutlineLatexMath\(/);

  // Symbol insertion hardening: Studio direct insertion + focus-preserving mousedown + pinned toast
  assert.match(studioSrc, /onInsertTemplate=\{handleInsertTemplateFromWorkbench\}/);
  assert.match(studioSrc, /onEditorReady=\{handleStudioEditorReady\}/);
  assert.match(workbenchSrc, /onMouseDown=\{e => e\.preventDefault\(\)\}[\s\S]*handleInsertOrCopy\(item\.latex\)/);
  assert.match(workbenchSrc, /dbl-toast-pinned/);
  assert.match(editorSrc, /replace\('\$SELECTION',\s*\(\)\s*=>\s*selectedText\)/);
  assert.match(editorSrc, /store\.setEditorVisibility\(/);
});

test('LaTeX editor validates shared math without retrying script transport; PDF stays independent', async () => {
  const registry = { pdf: () => 'PDF' };
  const routes = [];
  let factories = 0;
  let attempts = 0;
  const math = { katex: { renderToString: () => 'rendered' }, mathCss: '.dbl-hover-math{}' };
  const sandbox = await createLatexChunkScope(registry, async name => {
    assert.equal(name, '@local/dsh-better-experience');
    switch (++attempts) {
      case 1: throw new Error('suite transport failed');
      case 2: return {};
      case 3: return { loadSharedPreviewChunkV1: async () => ({ mathCss: '' }) };
      case 4: return { loadSharedPreviewChunkV1: async kind => {
        assert.equal(kind, 'math');
        return math;
      } };
      default: assert.fail('valid module must be cached');
    }
  }, {
    document: {
      createElement: () => ({ remove() {} }),
      head: { appendChild: script => {
        routes.push(script.src);
        registry.editor = { sharedMathVersion: 2, factory: () => assert.fail('unknown version ran') };
        script.onload();
      } },
    },
  });
  const { loadLatexChunk } = sandbox.module.exports;
  assert.equal(await loadLatexChunk('pdf'), 'PDF');
  assert.equal(attempts, 0);
  await assert.rejects(loadLatexChunk('editor'), /Unsupported LaTeX chunk registration/);
  registry.editor = { sharedMathVersion: 1, factory: require => {
    factories++;
    assert.equal(require('katex'), math.katex);
    assert.equal(require('virtual:katex-css'), math.mathCss);
    return require('katex').renderToString();
  } };
  const first = loadLatexChunk('editor');
  assert.equal(loadLatexChunk('editor'), first);
  await assert.rejects(first, /suite transport failed/);
  await assert.rejects(loadLatexChunk('editor'), /Missing suite preview v1 loader/);
  await assert.rejects(loadLatexChunk('editor'), /Invalid shared LaTeX KaTeX v1 chunk exports/);
  assert.equal(factories, 0);
  assert.equal(await loadLatexChunk('editor'), 'rendered');
  assert.equal(await loadLatexChunk('editor'), 'rendered');
  assert.equal(factories, 1);
  assert.deepEqual(routes, ['/host/better-latex/bundle/client-editor.js']);
});

test('PDF zoom accepts Ctrl/Cmd wheel with delta fallback and shares toolbar limits', async () => {
  const source = await readFile(path.join(pkgRoot, 'src', 'client', 'pdf-zoom.ts'), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  const { isPdfZoomWheelEvent, pdfManualScale, pdfWheelZoomStep } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  assert.equal(isPdfZoomWheelEvent({ ctrlKey: false, metaKey: false }), false);
  assert.equal(isPdfZoomWheelEvent({ ctrlKey: true, metaKey: false }), true);
  assert.equal(isPdfZoomWheelEvent({ ctrlKey: false, metaKey: true }), true);
  assert.equal(pdfWheelZoomStep({ ctrlKey: false, metaKey: false, deltaY: -120, deltaX: 0 }), 0);
  assert.equal(pdfWheelZoomStep({ ctrlKey: true, metaKey: false, deltaY: 0, deltaX: 0 }), 0);
  assert.equal(pdfWheelZoomStep({ ctrlKey: true, metaKey: false, deltaY: 0, deltaX: -60 }), 1);
  assert.equal(pdfWheelZoomStep({ ctrlKey: false, metaKey: true, deltaY: -1, deltaX: 0 }), 1);
  assert.equal(pdfWheelZoomStep({ ctrlKey: true, metaKey: false, deltaY: 120, deltaX: 0 }), -1);
  assert.equal(pdfManualScale(1, 1), 1.15);
  assert.equal(pdfManualScale(1, -1), 0.85);
  assert.equal(pdfManualScale(0.48, -1), 0.4);
  assert.equal(pdfManualScale(3.45, 1), 3.5);
  assert.equal(pdfManualScale(0.32, -1), 0.32);
  assert.equal(pdfManualScale(3.9, 1), 3.9);
});

test('PDF native viewer preserves Blob URL lifecycle, dark paper, and locale/selection helpers', async () => {
  const [pdfSrc, cssSrc, selSrc, localeZh, localeEn] = await Promise.all([
    readFile(path.join(pkgRoot, 'src', 'client', 'pdf-viewer-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'better-latex.css'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'pdf-text-selection.ts'), 'utf8'),
    readFile(path.join(pkgRoot, 'locale', 'zh.json'), 'utf8'),
    readFile(path.join(pkgRoot, 'locale', 'en.json'), 'utf8'),
  ]);

  // Verify pdf-viewer-chunk delegates PDF rendering to native Chromium PDFium iframe with #page=N
  assert.match(pdfSrc, /<iframe[\s\S]*className="dbl-pdf-native-frame"/);
  assert.match(pdfSrc, /#page=\$\{safePage\}&view=FitH/);
  assert.match(pdfSrc, /type:\s*'application\/pdf'/);
  assert.match(pdfSrc, /invert\(0\.88\) hue-rotate\(180deg\)/);
  assert.doesNotMatch(pdfSrc, /pdfjs-dist/);

  // Verify locale keys exist in both zh & en
  const zhUi = JSON.parse(localeZh).ui;
  const enUi = JSON.parse(localeEn).ui;
  assert.equal(zhUi.copySelection, '复制');
  assert.equal(enUi.copySelection, 'Copy');
  assert.equal(zhUi.pdfToc, '目录');
  assert.equal(enUi.pdfToc, 'Outline');
  assert.ok(zhUi.pdfTocEmpty && enUi.pdfTocEmpty);
  assert.ok(zhUi.pdfTocEmptyHint && enUi.pdfTocEmptyHint);
  assert.ok(cssSrc.length > 0);

  // Verify runtime helper behaviors via esbuild transform
  const { code } = await transform(selSrc, { loader: 'ts', format: 'esm' });
  const { normalizePdfSelectedText, shouldActivatePdfDragShield } = await import(
    'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
  );

  assert.equal(normalizePdfSelectedText('hello\u0000 world  \r\n\r\n\r\nline 2\t '), 'hello world\n\nline 2');
  assert.equal(normalizePdfSelectedText('   \u0000\n\r  '), '');

  const insideNode = { id: 'span' };
  const outsideNode = { id: 'external-tab' };
  const mockShell = { contains: node => node === insideNode };
  assert.equal(shouldActivatePdfDragShield({ target: insideNode }, mockShell), false);
  assert.equal(shouldActivatePdfDragShield({ target: outsideNode }, mockShell), true);
  assert.equal(shouldActivatePdfDragShield({ target: outsideNode }, null), true);
  assert.equal(shouldActivatePdfDragShield({ target: null }, mockShell), true);
});

test('Compiled lazy chunks externalize sync-bus.js and share a single runtime with client.js', async () => {
  const [workbenchCode, editorCode, pdfCode] = await Promise.all([
    readFile(path.join(pkgRoot, 'lib', 'client-workbench.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'lib', 'client-editor.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'lib', 'client-pdf.js'), 'utf8'),
  ]);

  for (const [name, code] of [
    ['client-workbench.js', workbenchCode],
    ['client-editor.js', editorCode],
    ['client-pdf.js', pdfCode],
  ]) {
    assert.match(code, /require\(["']\.\/sync-bus\.js["']\)/, `${name} must import shared ./sync-bus.js runtime`);
    assert.doesNotMatch(code, /__dshLoadChunk/, `${name} must not reference undeclared __dshLoadChunk`);
    assert.doesNotMatch(code, /DSH module loader unavailable/, `${name} must not bundle a duplicate sync-bus copy`);
  }

  const sandbox = await createLatexChunkScope({}, async () => assert.fail('standalone chunks must not query suite'));
  vm.runInNewContext(workbenchCode, sandbox, { filename: 'client-workbench.js' });
  vm.runInNewContext(editorCode, sandbox, { filename: 'client-editor.js' });
  vm.runInNewContext(pdfCode, sandbox, { filename: 'client-pdf.js' });

  const { loadLatexChunk, getSessionLatexStore } = sandbox.module.exports;
  const [workbenchMod, editorMod, pdfMod] = await Promise.all([
    loadLatexChunk('workbench'),
    loadLatexChunk('editor'),
    loadLatexChunk('pdf'),
  ]);
  assert.equal(typeof workbenchMod.LatexStudioWorkbench, 'function');
  assert.equal(typeof editorMod.LatexCodeEditor, 'function');
  assert.equal(typeof pdfMod.LatexPdfViewer, 'function');
  assert.equal(
    getSessionLatexStore({}, { sessionId: 's1' }),
    getSessionLatexStore({}, { sessionId: 's1' }),
    'shared sync-bus keeps a single session store registry across all chunks',
  );
});
