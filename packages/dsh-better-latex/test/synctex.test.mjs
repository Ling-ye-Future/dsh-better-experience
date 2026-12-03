import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { forwardSyncTex, inverseSyncTex } from '../lib/index.js';

test('SyncTeX pure-zlib fallback performs accurate forward and inverse coordinate mapping', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-latex-synctex-test-'));
  try {
    const texAbs = path.join(tempRoot, 'sections', 'intro.tex');
    const pdfAbs = path.join(tempRoot, 'main.pdf');
    const gzAbs = path.join(tempRoot, 'main.synctex.gz');

    // 1 bp = 65781.76 sp. Place a box on Page 2 at x=72bp, baseline y=200bp, w=240bp, h=12bp
    const sp = bp => Math.round(bp * 65781.76);
    const synctexRaw = [
      'SyncTeX Version:1',
      'Input:1:./main.tex',
      'Input:2:./sections/intro.tex',
      'Output:pdf',
      'Magnification:1000',
      'Unit:1',
      'X Offset:0',
      'Y Offset:0',
      'Content:',
      '{1',
      `h1,10:${sp(72)},${sp(120)}:${sp(200)},${sp(12)},0`,
      '}',
      '{2',
      `h2,42:${sp(72)},${sp(200)}:${sp(240)},${sp(12)},${sp(3)}`,
      `v2,58:${sp(72)},${sp(320)}:${sp(220)},${sp(16)},${sp(2)}`,
      '}',
    ].join('\n');

    await writeFile(pdfAbs, '%PDF-1.4 mock\n');
    await writeFile(gzAbs, gzipSync(Buffer.from(synctexRaw, 'utf8')));

    const forward = await forwardSyncTex({
      cwd: tempRoot,
      pdfAbs,
      pdfRel: 'main.pdf',
      texAbs,
      texRel: 'sections/intro.tex',
      line: 42,
      column: 1,
    });

    assert.ok(forward);
    assert.equal(forward.page, 2);
    assert.ok(Math.abs(forward.x - 72) < 1.5);
    assert.ok(Math.abs(forward.y - 188) < 2);
    assert.ok(forward.width >= 235);

    // Regression: void vbox (`v`) records must be parsed (not dropped by `\v` escape bug)
    const forwardVbox = await forwardSyncTex({
      cwd: tempRoot,
      pdfAbs,
      pdfRel: 'main.pdf',
      texAbs,
      texRel: 'sections/intro.tex',
      line: 58,
      column: 1,
    });
    assert.ok(forwardVbox);
    assert.equal(forwardVbox.page, 2);
    assert.ok(Math.abs(forwardVbox.y - 304) < 2);

    const inverse = await inverseSyncTex({
      cwd: tempRoot,
      pdfAbs,
      page: 2,
      x: 110,
      y: 194,
    });

    assert.ok(inverse);
    assert.equal(inverse.file, 'sections/intro.tex');
    assert.equal(inverse.line, 42);
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
