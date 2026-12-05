import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  normalizeWorkspaceKey,
  parseAndNormalizeRulesDocument,
  resolveDefaultRulesPath,
  RulesStore,
  STORAGE_DIR_NAME,
  workspaceDisplayName,
} from '../lib/index.js';

function createTempRulesPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'rules.json');
}

test('normalizes Windows and POSIX workspace paths consistently', () => {
  assert.equal(normalizeWorkspaceKey('C:\\project\\MyApp\\'), 'c:/project/MyApp');
  assert.equal(normalizeWorkspaceKey('c:/project//MyApp/'), 'c:/project/MyApp');
  assert.equal(normalizeWorkspaceKey('/workspace/repo///'), '/workspace/repo');
  assert.equal(workspaceDisplayName('c:/project/MyApp'), 'MyApp');
});

test('resolves default rules path under dsh-better-tools-ctrl directory', () => {
  assert.equal(STORAGE_DIR_NAME, 'dsh-better-tools-ctrl');
  const fromFn = resolveDefaultRulesPath((...parts) => join('/tmp/dsh', ...parts));
  assert.equal(fromFn, join('/tmp/dsh', 'dsh-better-tools-ctrl', 'rules.json'));
  const fromEnv = resolveDefaultRulesPath(undefined, { DSH_HOME: '/tmp/custom-dsh' });
  assert.equal(fromEnv, join('/tmp/custom-dsh', 'dsh-better-tools-ctrl', 'rules.json'));
});

test('persists rules atomically and reloads cleanly across instances', async (t) => {
  const file = createTempRulesPath(t);
  const store1 = new RulesStore(file);
  await store1.setRule('global', undefined, 'tool', 'bash', 'deny');
  await store1.setRule('workspace', 'C:\\repo\\Demo\\', 'tool', 'bash', 'allow');
  await store1.setRule('session', 'sess-42', 'skill', 'deploy', 'deny');

  const store2 = new RulesStore(file);
  const doc = store2.getDocument();
  assert.equal(doc.global.tools.bash, 'deny');
  assert.equal(doc.workspaces['c:/repo/Demo']?.tools.bash, 'allow');
  assert.equal(doc.sessions['sess-42']?.skills.deploy, 'deny');
});

test('recovers gracefully from corrupt JSON on disk and validates imports', async (t) => {
  const file = createTempRulesPath(t);
  writeFileSync(file, '{ not valid json', 'utf8');

  const store = new RulesStore(file);
  assert.equal(store.getDocument().version, 1);
  assert.deepEqual(store.getDocument().global.tools, {});

  assert.throws(() => parseAndNormalizeRulesDocument({ version: 99 }), /Unsupported/);

  await store.replaceDocument({
    version: 1,
    global: { tools: { bash: 'deny', bogus: 'invalid' } },
    workspaces: { '/proj/x/': { mcpServers: { github: 'deny' } } },
  });

  assert.deepEqual(store.getDocument().global.tools, { bash: 'deny' });
  assert.equal(store.getDocument().workspaces['/proj/x']?.mcpServers.github, 'deny');
});
