import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('dsh-better-presets cordis.patch.yml parses cleanly and defines collaboration-prompt preset', async () => {
  const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@local/dsh-better-presets');

  const raw = await readFile(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8');
  const doc = YAML.parseDocument(raw);
  assert.equal(doc.errors.length, 0, doc.errors.map(e => e.message).join('; '));

  const row = doc.contents?.items?.[0]?.get?.('insert')?.items?.[0];
  assert.ok(row, 'Expected top-level insert sequence');
  assert.equal(row.get('name'), '@deepseek-ai/dsh-agent-preset');
  assert.equal(row.getIn(['config', 'id']), 'collaboration-prompt');
});
