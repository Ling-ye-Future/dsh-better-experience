import assert from 'node:assert/strict';
import test from 'node:test';
import { createLazyChunkStore, createPreviewChunkLoaders } from '../src/chunk-loader.js';

const math = { rehypeKatex() {}, mathCss: 'body{}' };

test('preview loader retries transport and invalid bridge failures without poisoning concurrent calls', async () => {
  let attempts = 0;
  const loader = createPreviewChunkLoaders(async path => {
    assert.equal(path, './client.math.js');
    switch (++attempts) {
      case 1: throw new Error('transport failed');
      case 2: return { suitePreviewBridgeVersion: 2, load: () => math };
      case 3: return { suitePreviewBridgeVersion: 1, load: () => ({}) };
      case 4: return { suitePreviewBridgeVersion: 1, load: () => math };
      default: assert.fail('successful chunk should stay cached');
    }
  }).math;
  const first = loader();
  assert.equal(loader(), first);
  await assert.rejects(first, /transport failed/);
  await assert.rejects(loader(), /Unsupported suite preview bridge.*client\.math\.js: 2/);
  await assert.rejects(loader(), /Invalid preview chunk: .\/client\.math\.js/);
  assert.equal(await loader(), math);
  assert.equal(await loader(), math);
  assert.equal(attempts, 4);
  await assert.rejects(createPreviewChunkLoaders().math(), /Chunk loader unavailable/);
});

test('an outdated result cannot clear an in-flight request when a document is reopened', async () => {
  const pending = [];
  const store = createLazyChunkStore(() => new Promise(resolve => pending.push(resolve)));
  store.prepare('A', true);
  const releaseFirst = store.retain();
  const releaseSecond = store.retain();
  assert.equal(pending.length, 1);
  releaseFirst();
  store.prepare('B', true);
  store.commit();
  store.prepare('A', true);
  store.commit();
  assert.equal(pending.length, 3);
  pending[0]('old A');
  pending[1]('old B');
  await Promise.resolve();
  assert.equal(store.getSnapshot(), undefined);
  store.commit();
  assert.equal(pending.length, 3, 'old A must not permit a duplicate request');
  pending[2]('current A');
  await Promise.resolve();
  assert.equal(store.getSnapshot(), 'current A');
  releaseSecond();
  store.dispose();
});
