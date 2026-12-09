import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('standalone preview does not expose the legacy file-read route', async () => {
  const source = await readFile(new URL('../scripts/preview-server.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('/preview/read'), false);
});
