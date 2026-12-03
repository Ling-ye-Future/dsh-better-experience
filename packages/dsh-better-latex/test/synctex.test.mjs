import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { forwardSyncTex, inverseSyncTex, mergeSyncTexRects } from '../lib/index.js';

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

test('SyncTeX forward and inverse highlight full enclosing paragraph while preserving two-column separation', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-latex-synctex-para-'));
  try {
    await mkdir(path.join(tempRoot, 'sections'), { recursive: true });
    const texAbs = path.join(tempRoot, 'sections', 'intro.tex');
    const pdfAbs = path.join(tempRoot, 'main.pdf');
    const gzAbs = path.join(tempRoot, 'main.synctex.gz');

    await writeFile(texAbs, [
      '\\section{Intro}',
      'First line of paragraph.',
      'Second line of paragraph.',
      'Third line of paragraph.',
      '',
      'Separate second paragraph.',
    ].join('\n'), 'utf8');

    const sp = bp => Math.round(bp * 65781.76);
    const synctexRaw = [
      'SyncTeX Version:1',
      'Input:1:./sections/intro.tex',
      'Output:pdf',
      'Magnification:1000',
      'Unit:1',
      'X Offset:0',
      'Y Offset:0',
      'Content:',
      '{1',
      // Outer full-page vbox that must NOT turn the entire page yellow
      `[1,2:${sp(50)},${sp(700)}:${sp(480)},${sp(620)},0`,
      // Paragraph lines 2..4 rendered across 3 PDF lines in left column (x=64, w=220)
      `h1,2:${sp(64)},${sp(120)}:${sp(220)},${sp(11)},${sp(2)}`,
      `h1,3:${sp(64)},${sp(136)}:${sp(220)},${sp(11)},${sp(2)}`,
      `h1,4:${sp(64)},${sp(152)}:${sp(180)},${sp(11)},${sp(2)}`,
      // Separate paragraph line 6
      `h1,6:${sp(64)},${sp(190)}:${sp(220)},${sp(11)},${sp(2)}`,
      '}',
    ].join('\n');

    await writeFile(pdfAbs, '%PDF-1.4 mock\n');
    await writeFile(gzAbs, gzipSync(Buffer.from(synctexRaw, 'utf8')));

    // Forward SyncTeX on line 3 returns all 3 lines of the paragraph (lines 2..4), with line 3 primary
    const fwd = await forwardSyncTex({
      cwd: tempRoot,
      pdfAbs,
      pdfRel: 'main.pdf',
      texAbs,
      texRel: 'sections/intro.tex',
      line: 3,
      column: 1,
    });
    assert.ok(fwd);
    assert.equal(fwd.page, 1);
    assert.equal(fwd.rects?.length, 3);
    assert.equal(fwd.rects?.filter(r => r.primary).length, 1);
    assert.ok(Math.abs((fwd.rects?.find(r => r.primary)?.y ?? 0) - (136 - 11)) < 2);
    assert.ok(fwd.rects?.every(r => r.height < 30), 'oversized page vbox must be excluded');

    // Inverse SyncTeX on line 3 returns exact line=3 plus full paragraph startLine=2..endLine=4
    const inv = await inverseSyncTex({
      cwd: tempRoot,
      pdfAbs,
      page: 1,
      x: 120,
      y: 130,
    });
    assert.ok(inv);
    assert.equal(inv.file, 'sections/intro.tex');
    assert.equal(inv.line, 3);
    assert.equal(inv.startLine, 2);
    assert.equal(inv.endLine, 4);

    // Two-column separation: boxes at same y across a 24bp column gutter stay distinct rects
    const twoCol = mergeSyncTexRects([
      { kind: 'h', page: 1, line: 2, x: 54, y: 200, width: 230, height: 12 },
      { kind: 'h', page: 1, line: 3, x: 308, y: 200, width: 230, height: 12 },
    ], 2);
    assert.equal(twoCol.length, 2);
    assert.equal(twoCol[0].primary, true);
    assert.equal(twoCol[1].primary, undefined);
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
