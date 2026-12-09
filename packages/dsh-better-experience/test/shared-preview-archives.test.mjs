import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createPreviewChunkLoaders, previewChunkNames } from '@local/dsh-better-shared/chunk-loader';
import { createLatexChunkScope } from '../../dsh-better-latex/test/helpers/latex-chunk-loader.mjs';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const suite = '@local/dsh-better-experience';
const plan = '@local/dsh-better-plan';
const view = '@local/dsh-better-view';
const latex = '@local/dsh-better-latex';

async function currentArchive(owner) {
  const name = owner.split('/').at(-1);
  const manifest = JSON.parse(await readFile(new URL('../../' + name + '/package.json', import.meta.url)));
  return fileURLToPath(new URL('../../../dist/' + name + '-' + manifest.version + '.tgz', import.meta.url));
}

async function readEntry(archive, entry) {
  const { stdout } = await execFileAsync('tar', ['-xOf', archive, entry], { maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

test('published preview chunks keep standalone bundles complete and share suite-owned renderers', async () => {
  const [suiteArchive, planArchive, viewArchive, latexArchive] = await Promise.all([suite, plan, view, latex].map(currentArchive));
  assert.ok((await stat(suiteArchive)).size <= 1_642_000, 'suite tarball exceeds its 50% size target');
  const entries = new Map();
  const key = (owner, name) => owner + '/' + name;
  async function readBundle(owner, name, archive, dir = 'package') {
    const code = await readEntry(archive, dir + '/lib/' + name);
    const window = { __ModuleLoader__: { load(entry) {
      assert.equal(entry.id, owner);
      assert.equal(entry.chunk, name === 'client.js' ? undefined : name);
      assert.equal(typeof entry.factory, 'function');
      entries.set(key(owner, name), entry.factory);
    } } };
    runInNewContext(code, { window }, { filename: key(owner, name) });
    return code;
  }

  const notices = await readEntry(suiteArchive, 'package/lib/THIRD-PARTY-NOTICES.txt');
  assert.match(notices, /mermaid@/);
  assert.match(notices, /KaTeX .+ fonts/);
  await readBundle(suite, 'client.js', suiteArchive);
  for (const name of Object.values(previewChunkNames)) {
    for (const [owner, archive] of [[plan, planArchive], [view, viewArchive]]) {
      const local = await readBundle(owner, name, archive);
      assert.ok(Buffer.byteLength(local) > 4_096, key(owner, name) + ': expected full standalone chunk');
      assert.doesNotMatch(local, /suitePreviewBridgeVersion/);
    }
    await readBundle(suite, name, suiteArchive);
  }

  const calls = [];
  let activeSuite;
  function materialize(owner, name) {
    const factory = entries.get(key(owner, name));
    assert.equal(typeof factory, 'function', key(owner, name) + ': missing bundle factory');
    const localRequire = spec => {
      assert.match(spec, /^react(?:-dom)?(?:\/.*)?$/);
      return require(spec);
    };
    localRequire.async = async spec => {
      calls.push([owner, spec]);
      if (spec.startsWith('./')) return materialize(owner, spec.slice(2));
      assert.equal(spec, suite);
      assert.ok(activeSuite, 'standalone must not require the suite');
      return activeSuite;
    };
    return factory(localRequire);
  }

  for (const owner of [plan, view]) {
    const loaders = createPreviewChunkLoaders(async path => materialize(owner, path.slice(2)));
    for (const kind of Object.keys(previewChunkNames)) assert.ok(await loaders[kind]());
  }
  activeSuite = materialize(suite, 'client.js');
  assert.deepEqual(calls, [], 'initial suite and standalone renderer factories must not request chunks');

  for (const owner of [plan, view]) {
    for (const name of Object.values(previewChunkNames)) {
      const bridge = await readBundle(owner, name, suiteArchive, 'package/node_modules/' + owner);
      assert.ok(Buffer.byteLength(bridge) < 4_096, key(owner, name) + ': expected only a light bridge');
    }
  }
  const embeddedLatexPath = 'package/node_modules/' + latex + '/lib/';
  const [localEditor, embeddedEditor, embeddedWorkbench, latexNotices] = await Promise.all([
    readEntry(latexArchive, 'package/lib/client-editor.js'),
    readEntry(suiteArchive, embeddedLatexPath + 'client-editor.js'),
    readEntry(suiteArchive, embeddedLatexPath + 'client-workbench.js'),
    readEntry(latexArchive, 'package/lib/THIRD-PARTY-NOTICES.txt'),
  ]);
  assert.match(localEditor, /data:font\/woff2;base64/);
  assert.doesNotMatch(embeddedEditor, /data:font\/woff2;base64/);
  assert.ok(Buffer.byteLength(embeddedEditor) < 500_000, 'embedded editor should not contain KaTeX');
  assert.doesNotMatch(embeddedWorkbench, /__dshLoadChunk/, 'embedded workbench must delegate chunk loading to client.js sync-bus');
  assert.match(embeddedWorkbench, /require\(["']\.\/sync-bus\.js["']\)/);
  assert.match(latexNotices, /KaTeX .+ fonts/);

  async function getLatexRenderer(source, filename, loadModule, { withWorkbench = false } = {}) {
    const sandbox = await createLatexChunkScope({}, loadModule);
    if (withWorkbench) {
      runInNewContext(embeddedWorkbench, sandbox, { filename: 'embedded-workbench' });
      const wb = await sandbox.module.exports.loadLatexChunk('workbench');
      assert.equal(typeof wb.LatexStudioWorkbench, 'function');
      const outlineRender = await sandbox.module.exports.loadOutlineLatexMath({});
      assert.equal(typeof outlineRender, 'function');
      assert.match(outlineRender('\\alpha + \\beta'), /class="katex-display"/);
    }
    runInNewContext(source, sandbox, { filename });
    const editor = await sandbox.module.exports.loadLatexChunk('editor');
    return editor.renderLatexMathToHtml;
  }

  const formula = '\\sum_{n=1}^3 n + \\frac{2}{3}';
  const standaloneRender = await getLatexRenderer(localEditor, 'standalone-editor', () => assert.fail('standalone queried the suite'));
  const expected = standaloneRender(formula);
  assert.match(expected, /class="katex-display"/);
  assert.equal(calls.length, 0);
  const embeddedRender = await getLatexRenderer(
    embeddedEditor,
    'embedded-editor',
    async id => {
      assert.equal(id, suite);
      return activeSuite;
    },
    { withWorkbench: true },
  );
  assert.equal(embeddedRender(formula), expected);

  const consumers = [plan, view].map(owner => createPreviewChunkLoaders(async path => materialize(owner, path.slice(2))));
  for (const [kind, name] of Object.entries(previewChunkNames)) {
    const order = kind === 'math' ? [1, 0] : [0, 1];
    const [first, second] = await Promise.all(order.map(i => consumers[i][kind]()));
    assert.equal(first, second, kind + ': expected one renderer instance');
    assert.deepEqual(calls.filter(([owner, path]) => owner === suite && path === './' + name), [[suite, './' + name]]);
    if (kind === 'math') assert.match(first.mathCss, /\.dbp-preview, \.dbv-preview, \.dbl-hover-math\{/);
  }
  await assert.rejects(activeSuite.loadSharedPreviewChunkV1('unknown'), /Unknown shared preview chunk/);

  // Start with a fresh suite to cover a Plan/View-first page independently.
  activeSuite = materialize(suite, 'client.js');
  calls.length = 0;
  const planFirst = createPreviewChunkLoaders(async path => materialize(plan, path.slice(2)));
  assert.ok(await planFirst.math());
  const latexAfterPlan = await getLatexRenderer(embeddedEditor, 'embedded-editor', async id => {
    assert.equal(id, suite);
    return activeSuite;
  });
  assert.equal(latexAfterPlan(formula), expected);
  assert.equal(calls.filter(([owner, path]) => owner === suite && path === './client.math.js').length, 1);
});
