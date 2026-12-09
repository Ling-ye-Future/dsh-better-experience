import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  apply,
  isStandardTexToolCommand,
  parseJsoncObject,
  resolveWorkspaceSafeOutDir,
  sanitizeCompilerArgs,
  validateToolCommand,
} from '../lib/index.js';

function matchDshHostRoute(routesList, pathname) {
  for (const r of routesList) {
    if (r.kind === 'exact' && pathname === r.path) return r;
  }
  let best;
  for (const r of routesList) {
    if (r.kind !== 'prefix') continue;
    if (pathname !== r.path && !pathname.startsWith(`${r.path}/`)) continue;
    if (!best || r.path.length > best.path.length) best = r;
  }
  return best;
}

test('sanitizeCompilerArgs blocks -shell-escape by default and permits when allowShellEscape=true', () => {
  assert.throws(
    () => sanitizeCompilerArgs(['-xelatex', '-shell-escape', 'main'], false),
    /blocked by security policy/i,
  );
  assert.throws(
    () => sanitizeCompilerArgs(['--enable-write18', 'main'], false),
    /blocked by security policy/i,
  );
  const allowed = sanitizeCompilerArgs(['-xelatex', '-shell-escape', 'main'], true);
  assert.deepEqual(allowed, ['-xelatex', '-shell-escape', 'main']);
});

test('validateToolCommand restricts non-standard commands unless allowCustomTools=true', () => {
  assert.equal(isStandardTexToolCommand('latexmk'), true);
  assert.equal(isStandardTexToolCommand('xelatex.exe'), true);
  assert.equal(isStandardTexToolCommand('biber'), true);
  assert.equal(isStandardTexToolCommand('python'), false);
  assert.equal(isStandardTexToolCommand('/usr/bin/latexmk'), false);

  assert.equal(validateToolCommand('xelatex', false), 'xelatex');
  assert.throws(
    () => validateToolCommand('node', false),
    /Custom compiler command "node" is blocked by security policy/i,
  );
  assert.equal(validateToolCommand('node', true), 'node');
});

test('resolveWorkspaceSafeOutDir blocks absolute paths and parent traversal', async () => {
  const tempWs = await mkdtemp(path.join(os.tmpdir(), 'dsh-latex-outdir-test-'));
  try {
    const mainAbs = path.join(tempWs, 'main.tex');
    const safe = await resolveWorkspaceSafeOutDir(tempWs, mainAbs, 'build/out');
    assert.equal(safe.hasCustomOutDir, true);
    assert.ok(safe.outDirAbs.endsWith(path.join('build', 'out')));

    await assert.rejects(
      () => resolveWorkspaceSafeOutDir(tempWs, mainAbs, '../outside'),
      /escapes workspace root/i,
    );
    await assert.rejects(
      () => resolveWorkspaceSafeOutDir(tempWs, mainAbs, os.tmpdir()),
      /absolute output directories are not allowed/i,
    );
  } finally {
    await rm(tempWs, { recursive: true, force: true });
  }
});

test('parseJsoncObject parses .vscode/settings.json with comments and trailing commas', () => {
  const jsonc = `{
    // LaTeX Workshop settings
    "latex-workshop.latex.outDir": "build", /* output dir */
    "latex-workshop.latex.autoBuild.run": "onSave",
  }`;
  const obj = parseJsoncObject(jsonc);
  assert.equal(obj['latex-workshop.latex.outDir'], 'build');
  assert.equal(obj['latex-workshop.latex.autoBuild.run'], 'onSave');
});

test('Host enforces session-bound cwd, blocks untrusted custom tools by default, lazily skips watcher on non-LaTeX repo, and awaits queued builds', async () => {
  const tempLatexWs = await mkdtemp(path.join(os.tmpdir(), 'dsh-latex-host-test-'));
  const tempPlainWs = await mkdtemp(path.join(os.tmpdir(), 'dsh-latex-plain-test-'));
  const routesList = [];
  const cleanups = [];

  const mockCompilerPath = path.join(tempLatexWs, 'mock-tex.mjs');
  await writeFile(
    mockCompilerPath,
    `
import { writeFileSync } from 'node:fs';
const docBase = process.argv[2];
await new Promise(r => setTimeout(r, 80));
writeFileSync(docBase + '.pdf', '%PDF-1.4\\n1 0 obj<<>>endobj\\ntrailer<<>>\\n%%EOF');
writeFileSync(docBase + '.aux', '\\\\relax\\n');
writeFileSync(docBase + '.synctex.gz', 'dummy');
writeFileSync(docBase + '.log', '(./main.tex\\nLaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.\\n)\\n');
`,
  );

  await mkdir(path.join(tempLatexWs, '.vscode'), { recursive: true });
  await writeFile(
    path.join(tempLatexWs, '.vscode', 'settings.json'),
    JSON.stringify({
      'latex-workshop.latex.autoBuild.run': 'never',
      'latex-workshop.latex.tools': [
        {
          name: 'mock-node-tex',
          command: process.execPath,
          args: [mockCompilerPath, '%DOC%'],
        },
      ],
      'latex-workshop.latex.recipes': [
        {
          name: 'Mock TeX Build',
          tools: ['mock-node-tex'],
        },
      ],
    }),
  );

  await mkdir(path.join(tempLatexWs, 'paperA'), { recursive: true });
  await writeFile(
    path.join(tempLatexWs, 'paperA', 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\n\\section{Alpha Intro}\n\\cite{alpha2025}\n\\bibliography{refsA}\n\\end{document}\n',
  );
  await writeFile(
    path.join(tempLatexWs, 'paperA', 'refsA.bib'),
    '@article{alpha2025, title={Alpha Paper}, author={Alice}, year={2025}}\n',
  );
  await writeFile(path.join(tempLatexWs, 'paperA', 'main.pdf'), '%PDF-1.4\n');

  await mkdir(path.join(tempLatexWs, 'paperB', 'sections'), { recursive: true });
  await writeFile(
    path.join(tempLatexWs, 'paperB', 'survey.tex'),
    '\\documentclass{article}\n\\begin{document}\n\\section{Beta Overview}\n\\input{sections/sec1}\n\\bibliography{refsB}\n\\end{document}\n',
  );
  await writeFile(
    path.join(tempLatexWs, 'paperB', 'sections', 'sec1.tex'),
    '\\subsection{Beta Deep Dive}\n\\cite{beta2026}\n',
  );
  await writeFile(
    path.join(tempLatexWs, 'paperB', 'refsB.bib'),
    '@inproceedings{beta2026, title={Beta Survey}, author={Bob}, year={2026}}\n',
  );
  await writeFile(path.join(tempLatexWs, 'paperB', 'survey.pdf'), '%PDF-1.4\n');

  // Non-LaTeX workspace with only a plain PDF
  await writeFile(path.join(tempPlainWs, 'slides.pdf'), '%PDF-1.4\n');

  let allowCustomToolsFlag = false;
  const mockCtx = {
    sessions: {
      get: sid => (sid === 'sess-latex' ? { cwd: tempLatexWs } : sid === 'sess-plain' ? { cwd: tempPlainWs } : undefined),
    },
    connection: {
      admit: req => (req.headers['x-admit'] === 'deny' ? { rejection: 403 } : { peer: {} }),
    },
    webServer: {
      register: (spec) => {
        routesList.push(spec);
        return () => {
          const i = routesList.indexOf(spec);
          if (i >= 0) routesList.splice(i, 1);
        };
      },
    },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
    },
    inject: (_deps, cb) => cb(mockCtx),
  };

  apply(mockCtx, {
    autoBuildMode: 'never',
    allowCustomTools: { get: () => allowCustomToolsFlag },
  });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const matched = matchDshHostRoute(routesList, u.pathname);
    if (matched) return matched.handler(req, res);
    res.writeHead(404).end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Admission check blocks unauthorized requests
    const denied = await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'x-admit': 'deny', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'state', sessionId: 'sess-latex' }),
    });
    assert.equal(denied.status, 403);

    // 2. Spoofed cwd without valid sessionId is strictly rejected
    const spoofed = await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'state', cwd: tempLatexWs }),
    });
    assert.equal(spoofed.status, 400);

    // 3. Non-LaTeX workspace reports hasLatexProject=false and does NOT start fs.watch
    const plainState = await (await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'state', sessionId: 'sess-plain' }),
    })).json();
    assert.equal(plainState.ok, true);
    assert.equal(plainState.snapshot.hasLatexProject, false);
    assert.equal(plainState.watcherActive, false);

    // 4. Bundle routes & ETag 304
    for (const bundleName of ['client-editor.js', 'client-pdf.js', 'client-workbench.js']) {
      const bRes = await fetch(`${baseUrl}/better-latex/bundle/${bundleName}`);
      assert.equal(bRes.status, 200, `Expected 200 for ${bundleName}`);
      const etag = bRes.headers.get('etag');
      assert.ok(etag);
      const b304 = await fetch(`${baseUrl}/better-latex/bundle/${bundleName}`, {
        headers: { 'if-none-match': etag },
      });
      assert.equal(b304.status, 304);
    }

    // 5. LaTeX workspace initializes with hasLatexProject=true and starts watcher
    const stateA = await (await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'state', sessionId: 'sess-latex' }),
    })).json();
    assert.equal(stateA.snapshot.hasLatexProject, true);
    assert.equal(stateA.watcherActive, true);
    assert.equal(stateA.snapshot.index.rootFile, 'paperA/main.tex');
    assert.equal(stateA.snapshot.index.expectedPdfFile, 'paperA/main.pdf');
    assert.deepEqual(stateA.snapshot.index.linkedBibFiles, ['paperA/refsA.bib']);
    assert.deepEqual(stateA.snapshot.index.citations.map(c => c.key), ['alpha2025']);
    assert.equal(stateA.snapshot.recipes[0].requiresCustomTools, true);

    // Directed forward sync uses the RPC response without broadcasting to other viewers.
    const sync = (line, extra = {}) => fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'synctex-forward', sessionId: 'sess-latex', file: 'paperA/main.tex', line, ...extra }),
    });
    const missingSync = await sync(3, { broadcast: false });
    assert.equal(missingSync.status, 404);
    assert.equal((await missingSync.json()).error, 'synctex-not-found');

    await writeFile(path.join(tempLatexWs, 'paperA', 'main.synctex'), [
      'SyncTeX Version:1', 'Input:1:./main.tex', 'Output:pdf', 'Magnification:1000', 'Unit:1',
      'X Offset:0', 'Y Offset:0', 'Content:',
      '{1', 'h1,3:4700000,7300000:15000000,800000,0', '}',
      '{2', 'h1,4:4700000,9000000:15000000,800000,0', '}', '',
    ].join('\n'));
    const streamAbort = new AbortController();
    const deadline = setTimeout(() => streamAbort.abort(), 15000);
    try {
      const events = await fetch(`${baseUrl}/better-latex/api/events?sessionId=sess-latex`, { signal: streamAbort.signal });
      assert.equal(events.status, 200);
      const directed = await sync(3, { broadcast: false });
      assert.equal(directed.status, 200);
      assert.equal((await directed.json()).box.page, 1);
      const legacy = await sync(4);
      assert.equal(legacy.status, 200);
      const legacyBox = (await legacy.json()).box;
      assert.equal(legacyBox.page, 2);

      const reader = events.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let firstForward;
      while (!firstForward) {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'expected the legacy forward SSE');
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        firstForward = frames.filter(frame => frame.startsWith('data: '))
          .map(frame => JSON.parse(frame.slice(6))).find(event => event.type === 'synctex-forward');
      }
      assert.deepEqual(firstForward.box, legacyBox);
    } finally {
      clearTimeout(deadline);
      streamAbort.abort();
    }

    // 6. set-config rejects unsafe outDir traversal
    const badOutDir = await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set-config', sessionId: 'sess-latex', outDir: '../escape' }),
    });
    assert.equal(badOutDir.status, 400);

    // 7. Switching active file to subfolder child isolates scope cleanly
    const switchB = await (await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'set-active-file',
        sessionId: 'sess-latex',
        activeFile: 'paperB/sections/sec1.tex',
      }),
    })).json();
    assert.equal(switchB.snapshot.index.rootFile, 'paperB/survey.tex');
    assert.deepEqual(switchB.snapshot.index.linkedBibFiles, ['paperB/refsB.bib']);
    assert.deepEqual(switchB.snapshot.index.citations.map(c => c.key), ['beta2026']);

    // 8. Custom .vscode tool is blocked when allowCustomTools=false
    const blockedBuild = await (await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'build',
        sessionId: 'sess-latex',
        rootFile: 'paperA/main.tex',
        recipeId: stateA.snapshot.recipes[0].id,
        wait: true,
      }),
    })).json();
    assert.equal(blockedBuild.build.status, 'error');
    assert.match(blockedBuild.build.errorMessage, /allowCustomTools/i);

    // 9. Enabling allowCustomTools permits mock build AND concurrent queued wait:true resolves to 'success'
    allowCustomToolsFlag = true;
    const [b1, b2] = await Promise.all([
      fetch(`${baseUrl}/better-latex/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'build',
          sessionId: 'sess-latex',
          rootFile: 'paperA/main.tex',
          recipeId: stateA.snapshot.recipes[0].id,
          wait: true,
        }),
      }).then(r => r.json()),
      fetch(`${baseUrl}/better-latex/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'build',
          sessionId: 'sess-latex',
          rootFile: 'paperA/main.tex',
          recipeId: stateA.snapshot.recipes[0].id,
          wait: true,
        }),
      }).then(r => r.json()),
    ]);
    assert.equal(b1.build.status, 'success');
    assert.equal(b2.build.status, 'success');
    assert.equal(b2.build.pdfPath, 'paperA/main.pdf');

    // 10. Clean aux removes .aux and .synctex.gz while preserving .pdf
    const cleanJson = await (await fetch(`${baseUrl}/better-latex/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clean', sessionId: 'sess-latex' }),
    })).json();
    assert.equal(cleanJson.ok, true);
    assert.ok(cleanJson.removed.includes('paperA/main.aux'));
    assert.ok(cleanJson.removed.includes('paperA/main.synctex.gz'));
    assert.ok((await stat(path.join(tempLatexWs, 'paperA', 'main.pdf'))).isFile());
  } finally {
    for (const d of cleanups) d();
    await new Promise(resolve => server.close(resolve));
    await rm(tempLatexWs, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(tempPlainWs, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
