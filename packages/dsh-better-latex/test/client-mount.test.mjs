import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import YAML from 'yaml';
import { transform } from 'esbuild';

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
  assert.match(pdfSrc, /<PdfPageCanvas\s+key=\{geom\.pageNumber\}/, 'PdfPageCanvas must keep stable pageNumber key to prevent canvas flicker');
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

  for (const d of disposers) d();
  assert.equal(registered.tabs.length, 0);
  assert.equal(registered.viewers.length, 0);
  assert.equal(registered.tabActions.length, 0);
  assert.equal(registered.fileActions.length, 0);
  assert.equal(registered.fileIcons.length, 0);
});

test('PDF zoom accepts only vertical Ctrl-wheel and shares toolbar limits', async () => {
  const source = await readFile(path.join(pkgRoot, 'src', 'client', 'pdf-zoom.ts'), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  const { pdfManualScale, pdfWheelZoomStep } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  assert.equal(pdfWheelZoomStep({ ctrlKey: false, deltaY: -120 }), 0);
  assert.equal(pdfWheelZoomStep({ ctrlKey: true, deltaY: 0 }), 0);
  assert.equal(pdfWheelZoomStep({ ctrlKey: true, deltaY: -1 }), 1);
  assert.equal(pdfWheelZoomStep({ ctrlKey: true, deltaY: 120 }), -1);
  assert.equal(pdfManualScale(1, 1), 1.15);
  assert.equal(pdfManualScale(1, -1), 0.85);
  assert.equal(pdfManualScale(0.48, -1), 0.4);
  assert.equal(pdfManualScale(3.45, 1), 3.5);
  assert.equal(pdfManualScale(0.32, -1), 0.32);
  assert.equal(pdfManualScale(3.9, 1), 3.9);
});
