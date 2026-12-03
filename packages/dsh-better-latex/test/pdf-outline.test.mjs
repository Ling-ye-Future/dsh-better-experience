import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadPdfOutlineModule() {
  const source = await readFile(path.join(pkgRoot, 'src', 'client', 'pdf-outline.ts'), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

test('extractPdfOutline resolves explicit, named, numeric, and malformed destinations with caching', async () => {
  const {
    extractPdfOutline,
    countPdfOutlineNodes,
    filterPdfOutline,
    flattenVisiblePdfOutline,
    findActiveOutlineId,
    computeOutlineScrollTop,
  } = await loadPdfOutlineModule();

  let getDestCalls = 0;
  let getPageIndexCalls = 0;
  const mockDoc = {
    numPages: 6,
    async getOutline() {
      return [
        {
          title: '  1   Introduction  ',
          bold: true,
          italic: false,
          dest: [{ num: 10, gen: 0 }, { name: 'XYZ' }, 64, 720, null],
          items: [
            {
              title: '1.1 Motivation',
              dest: 'sec.motivation',
              items: [],
            },
            {
              title: '1.2 Repeated Ref',
              dest: [{ num: 10, gen: 0 }, { name: 'FitH' }, 540],
              items: [],
            },
          ],
        },
        {
          title: '2 Methodology',
          dest: [3, { name: 'Fit' }],
          items: [
            {
              title: '2.1 Broken Bookmark',
              dest: 'missing.dest',
              items: [],
            },
          ],
        },
        {
          title: '3 Experiments',
          italic: true,
          dest: [{ num: 22, gen: 0 }, { name: 'FitR' }, 0, 100, 500, 680],
          items: [],
        },
        {
          title: '   ',
          dest: null,
          items: [],
        },
      ];
    },
    async getDestination(id) {
      getDestCalls += 1;
      if (id === 'sec.motivation') return [{ num: 12, gen: 0 }, { name: 'XYZ' }, 0, 610, 0];
      if (id === 'missing.dest') throw new Error('corrupt dest');
      return null;
    },
    async getPageIndex(ref) {
      getPageIndexCalls += 1;
      if (ref.num === 10) return 0;
      if (ref.num === 12) return 1;
      if (ref.num === 22) return 4;
      throw new Error('unknown ref');
    },
  };

  const outline = await extractPdfOutline(mockDoc);
  assert.equal(outline.length, 3, 'empty leaf outline item is skipped');
  assert.equal(countPdfOutlineNodes(outline), 6);
  assert.equal(outline[0].title, '1 Introduction');
  assert.equal(outline[0].pageNumber, 1);
  assert.equal(outline[0].destTopPt, 720);
  assert.equal(outline[0].bold, true);
  assert.equal(outline[0].children[0].pageNumber, 2);
  assert.equal(outline[0].children[0].destTopPt, 610);
  assert.equal(outline[0].children[1].pageNumber, 1);
  assert.equal(outline[0].children[1].destTopPt, 540);
  assert.equal(outline[1].pageNumber, 4);
  assert.equal(outline[1].destTopPt, null);
  assert.equal(outline[1].children[0].pageNumber, null, 'broken bookmark degrades safely');
  assert.equal(outline[2].pageNumber, 5);
  assert.equal(outline[2].destTopPt, 680);
  assert.equal(outline[2].italic, true);
  assert.equal(getDestCalls, 2);
  assert.equal(getPageIndexCalls, 3, 'duplicate RefProxy lookups are cached');

  // Filtering preserves ancestor chain for nested matches
  const filtered = filterPdfOutline(outline, 'motivation');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].title, '1 Introduction');
  assert.equal(filtered[0].children.length, 1);
  assert.equal(filtered[0].children[0].title, '1.1 Motivation');

  // Collapsing hides descendants unless searching
  const collapsed = new Set([outline[0].id]);
  const collapsedRows = flattenVisiblePdfOutline(outline, collapsed, '');
  assert.equal(collapsedRows.length, 4);
  assert.equal(collapsedRows[0].isCollapsed, true);
  const searchRows = flattenVisiblePdfOutline(outline, collapsed, 'motivation');
  assert.equal(searchRows.length, 2);
  assert.equal(searchRows[0].isCollapsed, false);

  // Active outline tracking by currentPage
  assert.equal(findActiveOutlineId(outline, 1), outline[0].children[1].id);
  assert.equal(findActiveOutlineId(outline, 2), outline[0].children[0].id);
  assert.equal(findActiveOutlineId(outline, 4), outline[1].id);
  assert.equal(findActiveOutlineId(outline, 6), outline[2].id);

  // Scroll offset conversion from PDF bottom-up coordinates
  const layout = { pageNumber: 1, top: 200, bottom: 1044, height: 844 };
  assert.equal(computeOutlineScrollTop(layout, 842, 1.5, 742), 336);
  assert.equal(computeOutlineScrollTop(layout, 842, 1.5, null), 190);
});

test('extractPdfOutline handles null or empty bookmarks cleanly', async () => {
  const { extractPdfOutline } = await loadPdfOutlineModule();
  assert.deepEqual(await extractPdfOutline(null), []);
  assert.deepEqual(await extractPdfOutline({ getOutline: async () => null }), []);
  assert.deepEqual(await extractPdfOutline({ getOutline: async () => [] }), []);
});
