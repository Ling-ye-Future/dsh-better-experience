import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { build, transform } from 'esbuild';
import {
  BUILD_LOG_BATCH_MS,
  clearSynctexCache,
  forwardSyncTex,
  getSynctexCacheStats,
  inverseSyncTex,
  parseBibFile,
  WorkspaceBuildRunner,
} from '../lib/index.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('computeEffectivePdfDpr enforces 16MP canvas cap and computePdfVisibleRange locates pages via binary search', async () => {
  const source = await readFile(path.join(pkgRoot, 'src', 'client', 'pdf-zoom.ts'), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const {
    MAX_CANVAS_PIXELS,
    EVICT_MARGIN_PAGES,
    computeEffectivePdfDpr,
    buildPdfPageLayouts,
    computePdfVisibleRange,
  } = mod;

  assert.equal(MAX_CANVAS_PIXELS, 16_000_000);
  assert.equal(EVICT_MARGIN_PAGES, 3);

  // Normal A4 page at 1x scale, dpr 2 -> well under 16MP, keeps dpr = 2
  assert.equal(computeEffectivePdfDpr(595, 842, 1.0, 2.0), 2.0);
  // Clamps raw dpr > 2.5 to 2.5
  assert.equal(computeEffectivePdfDpr(595, 842, 1.0, 4.0), 2.5);

  // A4 page at 3.5x scale, dpr 2.5 -> 595*3.5*2.5 * 842*3.5*2.5 ≈ 38.3MP > 16MP => downscaled
  const capped = computeEffectivePdfDpr(595, 842, 3.5, 2.5);
  assert.ok(capped < 2.5, `expected capped dpr < 2.5, got ${capped}`);
  const pixels = Math.floor(595 * 3.5 * capped) * Math.floor(842 * 3.5 * capped);
  assert.ok(pixels <= MAX_CANVAS_PIXELS, `expected pixels <= ${MAX_CANVAS_PIXELS}, got ${pixels}`);

  // Huge poster page at 3.5x scale where even 1x exceeds 16MP -> downscales below 1x
  const posterDpr = computeEffectivePdfDpr(2400, 3200, 3.5, 2.0);
  assert.ok(posterDpr < 1.0, `expected posterDpr < 1.0, got ${posterDpr}`);
  const posterPixels = Math.floor(2400 * 3.5 * posterDpr) * Math.floor(3200 * 3.5 * posterDpr);
  assert.ok(posterPixels <= MAX_CANVAS_PIXELS, `expected posterPixels <= ${MAX_CANVAS_PIXELS}, got ${posterPixels}`);

  // Cumulative layouts + O(log N) visible range & eviction bounds over 200-page document
  const pages = Array.from({ length: 200 }, (_, i) => ({ pageNumber: i + 1, heightPt: 800 }));
  const layouts = buildPdfPageLayouts(pages, 1.0, { paddingTop: 14, gap: 14, borderPx: 2 });
  assert.equal(layouts.length, 200);
  assert.equal(layouts[0].top, 14);
  assert.equal(layouts[0].bottom, 816);
  assert.equal(layouts[1].top, 830);

  // Scroll to page 100
  const page100Top = layouts[99].top;
  const range = computePdfVisibleRange(layouts, page100Top, 900, { overscanPx: 600, evictMargin: EVICT_MARGIN_PAGES });
  assert.equal(range.currentPage, 100);
  assert.ok(range.visiblePages.includes(99));
  assert.ok(range.visiblePages.includes(100));
  assert.ok(range.visiblePages.includes(101));
  assert.equal(range.keepMinPage, range.firstVisible - 3);
  assert.equal(range.keepMaxPage, range.lastVisible + 3);
  assert.ok(range.keepMinPage > 90 && range.keepMaxPage < 110);

  // Scroll past end clamps cleanly to last page
  const endRange = computePdfVisibleRange(layouts, 999_999, 900);
  assert.equal(endRange.currentPage, 200);
  assert.equal(endRange.keepMaxPage, 200);
});

test('parseBibFile omits unused raw BibTeX text field from BibEntry', () => {
  const bib = `
@article{knuth1984,
  author = {Knuth, Donald E.},
  title = {Literate Programming},
  journal = {The Computer Journal},
  year = {1984}
}
`;
  const entries = parseBibFile(bib, 'refs.bib');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].key, 'knuth1984');
  assert.equal('raw' in entries[0], false, 'BibEntry must not retain raw field');
});

test('WorkspaceBuildRunner batches rapid stdout/stderr chunks over 80ms window and flushes synchronously before exit', async () => {
  assert.equal(BUILD_LOG_BATCH_MS, 80);
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-latex-logbatch-test-'));
  try {
    const emitterPath = path.join(tempRoot, 'emit-logs.mjs');
    await writeFile(
      emitterPath,
      `
for (let i = 0; i < 40; i += 1) {
  process.stdout.write('LINE_' + i + '\\n');
}
process.stderr.write('FINAL_STDERR_MARKER\\n');
`,
    );
    await writeFile(path.join(tempRoot, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n');

    const logChunks = [];
    const statusHistory = [];
    let chunksAtFinalState = -1;

    const runner = new WorkspaceBuildRunner(tempRoot, 'batch-test', {
      onStateChange: (st) => {
        statusHistory.push(st.status);
        if (st.status === 'success' || st.status === 'error') {
          chunksAtFinalState = logChunks.length;
        }
      },
      onLogChunk: (chunk) => {
        logChunks.push(chunk);
      },
      onDiagnostics: () => {},
      onPdfUpdated: () => {},
    });

    const tools = new Map([
      ['emit', { name: 'emit', command: process.execPath, args: [emitterPath] }],
    ]);
    const recipes = [{ id: 'batch-test', label: 'Batch Test', tools: ['emit'] }];
    const config = {
      defaultRecipe: 'batch-test',
      autoBuildMode: 'never',
      autoBuildDelayMs: 1200,
      outDir: '',
      pinnedRootFile: '',
      enableChktex: false,
      showBadBoxes: false,
      allowShellEscape: false,
      allowCustomTools: true,
      enableAgentTools: false,
    };

    const result = await runner.runBuild({
      rootRel: 'main.tex',
      recipeId: 'batch-test',
      config,
      tools,
      recipes,
    });

    assert.equal(result.status, 'success');
    const combined = logChunks.join('');
    for (let i = 0; i < 40; i += 1) {
      assert.ok(combined.includes(`LINE_${i}\n`), `missing LINE_${i}`);
    }
    assert.ok(combined.includes('FINAL_STDERR_MARKER\n'), 'missing final stderr marker');
    // Rapid writes within <80ms should be coalesced into far fewer callbacks than 41 individual writes
    assert.ok(logChunks.length <= 8, `expected batched log callbacks (<= 8), got ${logChunks.length}`);
    // Every chunk must already have been flushed BEFORE final build-state callback fired
    assert.equal(chunksAtFinalState, logChunks.length, 'pending log chunks must flush before final build state');
    assert.ok(statusHistory.includes('success'));
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('SyncTeX uses async gunzip and bounded 4-entry LRU mtime+size cache', async () => {
  clearSynctexCache();
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-latex-synctex-lru-'));
  try {
    const sp = bp => Math.round(bp * 65781.76);
    const makeGz = (lineNum) => gzipSync(Buffer.from([
      'SyncTeX Version:1',
      'Input:1:./doc.tex',
      'Output:pdf',
      'Magnification:1000',
      'Unit:1',
      'X Offset:0',
      'Y Offset:0',
      'Content:',
      '{1',
      `h1,${lineNum}:${sp(72)},${sp(150)}:${sp(200)},${sp(12)},0`,
      '}',
    ].join('\n'), 'utf8'));

    const docPdf = path.join(tempRoot, 'doc0.pdf');
    const docGz = path.join(tempRoot, 'doc0.synctex.gz');
    await writeFile(docPdf, '%PDF-1.4\n');
    await writeFile(docGz, makeGz(10));

    // First lookup: cache miss
    const f1 = await forwardSyncTex({
      cwd: tempRoot,
      pdfAbs: docPdf,
      pdfRel: 'doc0.pdf',
      texAbs: path.join(tempRoot, 'doc.tex'),
      texRel: 'doc.tex',
      line: 10,
    });
    assert.equal(f1?.page, 1);
    const s1 = getSynctexCacheStats();
    assert.equal(s1.size, 1);
    assert.equal(s1.misses, 1);
    assert.equal(s1.hits, 0);

    // Second lookup (inverse) against same unchanged .synctex.gz: cache hit!
    const inv1 = await inverseSyncTex({ cwd: tempRoot, pdfAbs: docPdf, page: 1, x: 100, y: 145 });
    assert.equal(inv1?.line, 10);
    const s2 = getSynctexCacheStats();
    assert.equal(s2.hits, 1);
    assert.equal(s2.misses, 1);

    // Modify file content & advance mtime -> cache invalidates (miss)
    await writeFile(docGz, makeGz(25));
    const future = new Date(Date.now() + 5000);
    await utimes(docGz, future, future);
    const inv2 = await inverseSyncTex({ cwd: tempRoot, pdfAbs: docPdf, page: 1, x: 100, y: 145 });
    assert.equal(inv2?.line, 25);
    const s3 = getSynctexCacheStats();
    assert.equal(s3.misses, 2);

    // Populate 4 more distinct files -> cache stays bounded at maxEntries (4)
    for (let i = 1; i <= 4; i += 1) {
      const p = path.join(tempRoot, `doc${i}.pdf`);
      await writeFile(p, '%PDF-1.4\n');
      await writeFile(path.join(tempRoot, `doc${i}.synctex.gz`), makeGz(10 + i));
      const res = await inverseSyncTex({ cwd: tempRoot, pdfAbs: p, page: 1, x: 100, y: 145 });
      assert.equal(res?.line, 10 + i);
    }
    const s4 = getSynctexCacheStats();
    assert.equal(s4.maxEntries, 4);
    assert.equal(s4.size, 4, 'SyncTeX cache must stay bounded at 4 entries');
  } finally {
    clearSynctexCache();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('sync-bus useLatexSelector bail-out on build-log, dispose studioEditors cleanup, and cross-chunk pdf.worker Blob URL revocation', async () => {
  const bundled = await build({
    absWorkingDir: pkgRoot,
    entryPoints: ['src/client/sync-bus.ts'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    external: ['react', 'react/jsx-runtime', 'react-dom'],
  });

  // Minimal React hook harness to verify useLatexSelector snapshot stability on build-log ticks
  let capturedGetSnapshot = null;
  let capturedSubscribe = null;
  const mockReact = {
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useSyncExternalStore: (sub, getSnap) => {
      capturedSubscribe = sub;
      capturedGetSnapshot = getSnap;
      return getSnap();
    },
  };
  const moduleObj = { exports: {} };
  const revokedUrls = [];
  let blobCalls = 0;
  const sandbox = {
    module: moduleObj,
    exports: moduleObj.exports,
    require: (id) => {
      if (id === 'react') return mockReact;
      if (id === 'react/jsx-runtime' || id === 'react-dom') return {};
      throw new Error(`Unexpected require: ${id}`);
    },
    Blob,
    URL: {
      createObjectURL: () => 'blob:http://localhost/pdf-worker-test-1',
      revokeObjectURL: (u) => { revokedUrls.push(u); },
    },
    URLSearchParams,
    fetch: async () => ({
      ok: true,
      async blob() {
        blobCalls += 1;
        return new Blob(['// worker'], { type: 'text/javascript' });
      },
      async text() {
        throw new Error('res.text() should not be called when res.blob() is available');
      },
    }),
    console,
    setTimeout,
    clearTimeout,
    __dshLatexDisableSse__: true,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(bundled.outputFiles[0].text, sandbox);

  const {
    shallowEqual,
    useLatexSelector,
    getSessionLatexStore,
    disposeAllSessionStores,
    resolvePdfWorkerUrl,
  } = moduleObj.exports;

  // 1. shallowEqual & useLatexSelector return identical cached reference across build-log SSE ticks
  const idx = { rootFile: 'main.tex' };
  const diags = [];
  assert.equal(shallowEqual({ cwd: '/ws', index: idx, diagnostics: diags }, { cwd: '/ws', index: idx, diagnostics: diags }), true);
  assert.equal(shallowEqual({ cwd: '/ws', index: idx, diagnostics: diags }, { cwd: '/ws', index: { rootFile: 'main.tex' }, diagnostics: diags }), false);

  const mockSidebar = { hostRouteUrl: p => `http://localhost:3000/${p}` };
  const store = getSessionLatexStore(mockSidebar, { sessionId: 'phase1-test' });
  const snap1 = useLatexSelector(store, s => ({ cwd: s.cwd, index: s.index, diagnostics: s.diagnostics }));
  assert.equal(capturedSubscribe, store.subscribe);
  store.handleSseEvent({ type: 'build-log', chunk: 'Compiling page 1...\n' });
  store.handleSseEvent({ type: 'build-log', chunk: 'Compiling page 2...\n' });
  const snap2 = capturedGetSnapshot();
  assert.equal(snap2, snap1, 'useLatexSelector must return identical object reference on build-log SSE updates');
  assert.ok(store.getSnapshot().build.logTail.includes('Compiling page 2...'));

  // When a selected field actually changes, useLatexSelector returns a fresh slice
  store.handleSseEvent({ type: 'diagnostics', diagnostics: [{ id: 'd1', source: 'tex-log', severity: 'error', file: 'main.tex', line: 3, message: 'err' }] });
  const snap3 = capturedGetSnapshot();
  assert.notEqual(snap3, snap1);
  assert.equal(snap3.diagnostics.length, 1);

  // Lazy option wires store.subscribeLazy
  useLatexSelector(store, s => s.pdfRevision, Object.is, { lazy: true });
  assert.equal(capturedSubscribe, store.subscribeLazy);

  // 2. dispose() clears studioEditors as well as sourceEditors
  store.registerActiveEditor({
    inStudio: true,
    filePath: 'main.tex',
    relPath: 'main.tex',
    getCursor: () => ({ line: 1, column: 1 }),
    insertTemplate: () => true,
  }, { focus: false });
  assert.ok(store.getActiveEditor());
  store.dispose();
  assert.equal(store.getActiveEditor(), null, 'dispose() must clear studioEditors so getActiveEditor() returns null');

  // 3. resolvePdfWorkerUrl uses res.blob(), stores on globalThis.__dshBetterLatexPdfWorkerBlobUrl__, and disposeAllSessionStores revokes it
  disposeAllSessionStores();
  const url1 = await resolvePdfWorkerUrl(mockSidebar);
  const url2 = await resolvePdfWorkerUrl(mockSidebar);
  assert.equal(url1, 'blob:http://localhost/pdf-worker-test-1');
  assert.equal(url2, url1);
  assert.equal(blobCalls, 1);
  assert.equal(sandbox.__dshBetterLatexPdfWorkerBlobUrl__, url1);

  disposeAllSessionStores();
  assert.deepEqual(revokedUrls, ['blob:http://localhost/pdf-worker-test-1']);
  assert.equal(sandbox.__dshBetterLatexPdfWorkerBlobUrl__, undefined);
});

test('Phase 1 source-level invariants preserve Dark Paper and performance boundaries', async () => {
  const [pdfSrc, editorSrc, studioSrc, searchSrc, cssSrc] = await Promise.all([
    readFile(path.join(pkgRoot, 'src', 'client', 'pdf-viewer-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'tex-editor-chunk.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'studio-shell.tsx'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'search-panel.ts'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'client', 'better-latex.css'), 'utf8'),
  ]);

  // PDF viewer: memoized PdfPageCanvas, eviction zeroing, offscreen cleanup, loadingTask destroy, rAF scroll
  assert.match(pdfSrc, /const PdfPageCanvas = memo\(/);
  assert.match(pdfSrc, /computeEffectivePdfDpr\(/);
  assert.match(pdfSrc, /computePdfVisibleRange\(/);
  assert.match(pdfSrc, /offscreen\.width = 0;\s*offscreen\.height = 0;/);
  assert.match(pdfSrc, /loadingTask\.destroy\(\)/);
  assert.match(pdfSrc, /pageProxy\?\.cleanup\?\.\(\)/);
  // Dark Paper filter must remain intact
  assert.match(cssSrc, /\.dbl-pdf-viewport\.is-dark-paper \.dbl-pdf-page-slot canvas/);

  // Editor: sliceDoc hover instead of doc.toString(), lastDirtyRef guard, length fast-path
  assert.match(editorSrc, /view\.state\.sliceDoc\(winStart, winEnd\)/);
  assert.match(editorSrc, /lastDirtyRef/);
  assert.match(editorSrc, /update\.state\.doc\.length !== baseline\.length/);

  // Studio: useLatexSelector and dirty short-circuit
  assert.match(studioSrc, /useLatexSelector\(/);
  assert.match(studioSrc, /existing\.dirty === isDirty/);

  // Search panel: selectionSet debounced through scheduleCount
  assert.match(searchSrc, /else if \(update\.docChanged \|\| update\.selectionSet\)\s*\{\s*scheduleCount\(\);/);

  // PDF zoom performance invariants:
  // 1. No whole-stack transform preview on .dbl-pdf-pages (avoids giant GPU layer & anchor jump)
  assert.doesNotMatch(pdfSrc, /transform:\s*`scale\(\$\{previewRatio\}\)`/);
  // 2. CSS variable --dbl-scale live zoom & TextLayer --scale-factor inheritance
  assert.match(pdfSrc, /style\.setProperty\('--dbl-scale'/);
  assert.match(cssSrc, /--dbl-page-w/);
  assert.match(cssSrc, /--scale-factor:\s*var\(--dbl-scale/);
  assert.match(cssSrc, /contain:\s*layout style paint/);
  // 3. Toolbar +/- buttons route through preview debounce
  assert.match(pdfSrc, /onClick=\{\(\) => zoomBy\(-1,\s*\{\s*preview:\s*true\s*\}\)\}/);
  assert.match(pdfSrc, /onClick=\{\(\) => zoomBy\(1,\s*\{\s*preview:\s*true\s*\}\)\}/);
  // 4. Priority render scheduler & TextLayer zero-rebuild update() path
  assert.match(pdfSrc, /createPdfRenderScheduler\(/);
  assert.match(pdfSrc, /textLayerTaskRef\.current\.update\(\{\s*viewport\s*\}\)/);
});

test('smooth pinch zoom detection/math and single-channel priority PDF render scheduler', async () => {
  const source = await readFile(path.join(pkgRoot, 'src', 'client', 'pdf-zoom.ts'), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const {
    MIN_PDF_SCALE,
    MAX_PDF_SCALE,
    SCALE_COMMIT_DEBOUNCE_MS,
    isSmoothPinchWheelEvent,
    computePdfPinchScale,
    createPdfRenderScheduler,
  } = mod;

  assert.equal(MIN_PDF_SCALE, 0.4);
  assert.equal(MAX_PDF_SCALE, 3.5);
  assert.ok(SCALE_COMMIT_DEBOUNCE_MS >= 180);

  // Smooth pinch vs discrete mouse wheel distinction
  assert.equal(isSmoothPinchWheelEvent({ ctrlKey: true, metaKey: false, deltaY: -4, deltaMode: 0 }), true);
  assert.equal(isSmoothPinchWheelEvent({ ctrlKey: true, metaKey: false, deltaY: 120, deltaMode: 0 }), false);
  assert.equal(isSmoothPinchWheelEvent({ ctrlKey: true, metaKey: false, deltaY: -3, deltaMode: 1 }), false);
  assert.equal(isSmoothPinchWheelEvent({ ctrlKey: false, metaKey: false, deltaY: -4, deltaMode: 0 }), false);

  // Smooth exponential pinch scaling & bounds
  const zoomedIn = computePdfPinchScale(1.0, -10);
  assert.ok(zoomedIn > 1.0 && zoomedIn < 1.12, `expected smooth pinch zoom-in, got ${zoomedIn}`);
  const zoomedOut = computePdfPinchScale(1.0, 10);
  assert.ok(zoomedOut < 1.0 && zoomedOut > 0.88, `expected smooth pinch zoom-out, got ${zoomedOut}`);
  assert.equal(computePdfPinchScale(3.49, -200), MAX_PDF_SCALE);
  assert.equal(computePdfPinchScale(0.41, 200), MIN_PDF_SCALE);

  // Priority scheduler: strict concurrency=1, renders closest page to currentPage first, pause aborts & resumes
  let activeCount = 0;
  let maxConcurrency = 0;
  const order = [];
  const gates = new Map();
  let pausedAborted = false;

  const scheduler = createPdfRenderScheduler({ yieldFrame: async () => {} });
  scheduler.setCurrentPage(5);
  scheduler.pause();

  const enqueueGate = (pageNumber, onAbort) => scheduler.enqueue({
    pageNumber,
    run: (signal) => new Promise((resolve) => {
      activeCount += 1;
      maxConcurrency = Math.max(maxConcurrency, activeCount);
      order.push(pageNumber);
      const finish = () => {
        activeCount -= 1;
        resolve();
      };
      if (signal.aborted) {
        onAbort?.();
        finish();
        return;
      }
      signal.addEventListener('abort', () => {
        onAbort?.();
        finish();
      }, { once: true });
      gates.set(pageNumber, finish);
    }),
  });

  enqueueGate(2);
  enqueueGate(7);
  enqueueGate(5, () => { pausedAborted = true; });
  enqueueGate(4);
  enqueueGate(6);
  assert.equal(scheduler.pendingCount(), 5);

  scheduler.resume();
  await new Promise(r => setTimeout(r, 10));
  // Page 5 (currentPage) must start FIRST
  assert.deepEqual(order, [5]);
  assert.equal(maxConcurrency, 1);

  // Pause mid-render must abort page 5 immediately and re-queue it
  scheduler.pause();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(pausedAborted, true);
  assert.equal(activeCount, 0);

  // Move currentPage to 6 before resuming -> page 6 must run next, then 5/7, etc.
  scheduler.setCurrentPage(6);
  scheduler.resume();
  for (let i = 0; i < 6; i += 1) {
    await new Promise(r => setTimeout(r, 5));
    const current = order[order.length - 1];
    gates.get(current)?.();
    gates.delete(current);
  }
  await new Promise(r => setTimeout(r, 10));

  assert.equal(maxConcurrency, 1);
  // After initial aborted 5, resumed order must start with 6, then 7 or 5 (dist 1, prefers >= currentPage so 7 then 5), then 4, then 2
  assert.deepEqual(order.slice(1), [6, 7, 5, 4, 2]);
  scheduler.dispose();
});
