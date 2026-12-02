import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import YAML from 'yaml';

const require = createRequire(import.meta.url);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Compiled lib/client.js registers Workbench Tab, .tex/.bib & .pdf Viewers, pluginToggles, TabActions, FileActions, and FileIcons cleanly', async () => {
  const [clientCode, editorSrc, pdfSrc, cssSrc, patchRaw] = await Promise.all([
    readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'tex-editor-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'pdf-viewer-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'better-latex.css'), 'utf8'),
    readFile(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8'),
  ]);

  // Verify light/dark theme safety & flicker-free PdfPageCanvas key regression
  assert.doesNotMatch(editorSrc, /#60a5fa|#94a3b8|#cbd5e1|#93c5fd/, 'tex-editor-chunk.tsx must not use hardcoded dark hover hexes');
  assert.match(pdfSrc, /<PdfPageCanvas\s+key=\{geom\.pageNumber\}/, 'PdfPageCanvas must keep stable pageNumber key to prevent canvas flicker');
  assert.match(cssSrc, /--dsh-hairline/, 'better-latex.css must harmonize with minimalist.css tokens');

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

  const mockBetterSidebar = {
    version: '0.33.0',
    openFile() {},
    openTab() {},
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

  for (const d of disposers) d();
  assert.equal(registered.tabs.length, 0);
  assert.equal(registered.viewers.length, 0);
  assert.equal(registered.tabActions.length, 0);
  assert.equal(registered.fileActions.length, 0);
  assert.equal(registered.fileIcons.length, 0);
});
