import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_STORED_SESSIONS,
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

test('rejects prototype keys in imports and strips them safely on disk reload', async (t) => {
  const file = createTempRulesPath(t);
  const store = new RulesStore(file);

  const payloads = [
    JSON.parse('{"version":1,"workspaces":{"__proto__":{"tools":{"bash":"deny"}}}}'),
    JSON.parse('{"version":1,"sessions":{"constructor":{"tools":{"bash":"deny"}}}}'),
    JSON.parse('{"version":1,"global":{"tools":{"prototype":"deny"}}}'),
    JSON.parse('{"version":1,"global":{"skills":{"__proto__":"deny"}}}'),
  ];

  for (const payload of payloads) {
    assert.throws(() => parseAndNormalizeRulesDocument(payload), /forbidden key/i);
    await assert.rejects(() => store.replaceDocument(payload), /forbidden key/i);
  }
  assert.equal(Object.prototype.bash, undefined);

  // Tampered disk file strips forbidden keys while keeping valid rules
  writeFileSync(
    file,
    '{"version":1,"global":{"tools":{"__proto__":"deny","bash":"deny"}},"sessions":{"constructor":{"tools":{"read":"deny"}},"s1":{"tools":{"read":"deny"}}}}',
    'utf8',
  );
  const reloaded = new RulesStore(file);
  assert.deepEqual(reloaded.getDocument().global.tools, { bash: 'deny' });
  assert.deepEqual(Object.keys(reloaded.getDocument().sessions), ['s1']);
});

test('does not mutate in-memory doc or leak temp files when atomic persist fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Make target rules.json a directory so atomic rename fails cross-platform.
  const targetPath = join(dir, 'rules.json');
  mkdirSync(targetPath);

  const store = new RulesStore(targetPath);
  let listenerCalls = 0;
  store.subscribe(() => {
    listenerCalls += 1;
  });

  const before = store.getDocument();
  await assert.rejects(() => store.setRule('global', undefined, 'tool', 'bash', 'deny'));

  assert.equal(store.getDocument(), before);
  assert.equal(store.getDocument().global.tools.bash, undefined);
  assert.equal(listenerCalls, 0);

  // Ensure try/finally cleaned up any .tmp-* file
  const leftoverTmp = readdirSync(dir).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftoverTmp, []);
});

test('caps stored sessions to bounded limit and prunes oldest entries', async (t) => {
  assert.equal(MAX_STORED_SESSIONS, 256);
  const file = createTempRulesPath(t);
  const store = new RulesStore(file, { maxSessions: 4 });

  await store.setRule('session', 'sess-1', 'tool', 'bash', 'deny');
  await store.setRule('session', 'sess-2', 'tool', 'bash', 'deny');
  await store.setRule('session', 'sess-3', 'tool', 'bash', 'deny');
  await store.setRule('session', 'sess-4', 'tool', 'bash', 'deny');
  // Touch sess-1 again so sess-2 becomes oldest
  await store.setRule('session', 'sess-1', 'skill', 'deploy', 'deny');
  // Adding sess-5 should prune sess-2, retaining 4 sessions
  await store.setRule('session', 'sess-5', 'tool', 'bash', 'deny');

  const sessionKeys = Object.keys(store.getDocument().sessions);
  assert.equal(sessionKeys.length, 4);
  assert.deepEqual(sessionKeys, ['sess-3', 'sess-4', 'sess-1', 'sess-5']);
});
