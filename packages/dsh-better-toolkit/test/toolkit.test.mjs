import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BOOST_SECTION_NAME } from '../src/boost.js';
import {
  getPendingRepoQueueCount,
  parseRestoreTree,
  resetCheckpointCaches,
  runGitRaw,
} from '../src/checkpoints.js';
import {
  addRememberedRule,
  apply as applyHost,
  applyBoostAssembly,
  boostProjectionDefinition,
  BOOST_PROJECTION_KEY,
  buildInitPrompt,
  buildLearnPrompt,
  buildReviewPrompt,
  collectReviewContext,
  createCheckpoint,
  diffCheckpoint,
  effectiveBoostActive,
  listCheckpoints,
  readMemoryOverview,
  readToolkitSettings,
  removeRememberedRule,
  restoreCheckpoint,
  saveToolkitSettings,
} from '../src/host.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('non-invasive Git checkpoints capture unborn & dirty trees, deduplicate, preserve gitignore, and support reversible safety rewind', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-git-'));
  try {
    await runGitRaw(['init'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.name', 'Test User'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.email', 'test@example.com'], { cwd: tmpDir });

    await writeFile(path.join(tmpDir, '.gitignore'), 'ignored.log\n', 'utf8');
    await writeFile(path.join(tmpDir, 'ignored.log'), 'keep-this-log', 'utf8');
    await mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await writeFile(path.join(tmpDir, 'src', 'app.js'), 'export const v = 1;\n', 'utf8');

    // Works even on an unborn repository (0 commits on HEAD) without staging into real .git/index!
    const c1 = await createCheckpoint(tmpDir, 'sess-alpha', { kind: 'auto', label: 'Initial state' });
    assert.equal(c1.ok, true);
    assert.equal(c1.created, true);

    const { stdout: realCached } = await runGitRaw(['diff', '--cached', '--name-only'], { cwd: tmpDir });
    assert.equal(realCached.toString('utf8').trim(), '', 'Real .git/index must remain completely untouched');

    // Deduplicates when working tree is unchanged
    const dup = await createCheckpoint(tmpDir, 'sess-alpha', { kind: 'auto', label: 'Duplicate check', dedupeIfUnchanged: true });
    assert.equal(dup.created, false);
    assert.equal(dup.unchanged, true);

    // Make a real commit, then dirty the working tree and create an untracked file
    await runGitRaw(['add', '.gitignore', 'src/app.js'], { cwd: tmpDir });
    await runGitRaw(['commit', '-m', 'init'], { cwd: tmpDir });

    await writeFile(path.join(tmpDir, 'src', 'app.js'), 'export const v = 2;\n', 'utf8');
    await writeFile(path.join(tmpDir, 'src', 'extra.js'), 'export const extra = true;\n', 'utf8');

    const diffRes = await diffCheckpoint(tmpDir, 'sess-alpha', c1.checkpoint.id);
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.workingTreeMatches, false);
    assert.equal(diffRes.files.some(f => f.path === 'src/app.js'), true);
    assert.equal(diffRes.files.some(f => f.path === 'src/extra.js'), true);
    assert.match(diffRes.diff, /export const v = 2/);

    // Rewind to c1 -> automatically saves a safety checkpoint, restores app.js to v=1, removes extra.js, keeps ignored.log!
    const restored = await restoreCheckpoint(tmpDir, 'sess-alpha', c1.checkpoint.id);
    assert.equal(restored.ok, true);
    assert.ok(restored.safetyCheckpoint?.id);
    assert.equal(await readFile(path.join(tmpDir, 'src', 'app.js'), 'utf8'), 'export const v = 1;\n');
    assert.equal(existsSync(path.join(tmpDir, 'src', 'extra.js')), false);
    assert.equal(await readFile(path.join(tmpDir, 'ignored.log'), 'utf8'), 'keep-this-log');

    // Undo the rewind by restoring the safety checkpoint -> brings back v=2 and untracked extra.js!
    const undone = await restoreCheckpoint(tmpDir, 'sess-alpha', restored.safetyCheckpoint.id);
    assert.equal(undone.ok, true);
    assert.equal(await readFile(path.join(tmpDir, 'src', 'app.js'), 'utf8'), 'export const v = 2;\n');
    assert.equal(await readFile(path.join(tmpDir, 'src', 'extra.js'), 'utf8'), 'export const extra = true;\n');

    const listed = await listCheckpoints(tmpDir, 'sess-alpha');
    assert.equal(listed.available, true);
    assert.equal(listed.checkpoints.length >= 2, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('restore tree parsing rejects truncated, malformed and lossy Git paths', () => {
  const header = '100644 blob ' + 'a'.repeat(40) + '\t';
  const valid = Buffer.from(header + 'src/报告.txt\0');
  assert.equal(parseRestoreTree({ stdout: valid }).get('src/报告.txt').mode, '100644');
  assert.throws(() => parseRestoreTree({ stdout: valid, truncated: true }), /Incomplete/);
  assert.throws(() => parseRestoreTree({ stdout: valid.subarray(0, -1) }), /Incomplete/);
  assert.throws(() => parseRestoreTree({ stdout: Buffer.from('bad record\0') }), /Invalid/);
  assert.throws(() => parseRestoreTree({ stdout: Buffer.concat([Buffer.from(header), Buffer.from([255, 0])]) }));
});

test('rewind preflight preserves ignored files that conflict with the target', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-ignore-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await runGitRaw(['init'], { cwd });
  await writeFile(path.join(cwd, '.gitignore'), 'slot/private.txt\n');
  await writeFile(path.join(cwd, 'slot'), 'target');
  const { checkpoint } = await createCheckpoint(cwd, 'session');
  await rm(path.join(cwd, 'slot'));
  await mkdir(path.join(cwd, 'slot'));
  await writeFile(path.join(cwd, 'slot', 'private.txt'), 'keep me');

  const result = await restoreCheckpoint(cwd, 'session', checkpoint.id);
  assert.equal(result.ok, false, result.error);
  assert.equal(result.mayBePartial, false);
  assert.equal(result.safetyCheckpoint, null);
  assert.equal(await readFile(path.join(cwd, 'slot', 'private.txt'), 'utf8'), 'keep me');
});

test('rewind preflight refuses to traverse a linked directory', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-link-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await runGitRaw(['init'], { cwd });
  const sample = path.join(cwd, 'sample');
  const sibling = path.join(cwd, 'sibling');
  await mkdir(sample);
  await mkdir(sibling);
  await writeFile(path.join(sample, 'file.txt'), 'target');
  const { checkpoint } = await createCheckpoint(cwd, 'session');
  await rm(path.join(sample, 'file.txt'));
  await rm(sample, { recursive: true });
  await writeFile(path.join(sibling, 'file.txt'), 'unchanged');
  await symlink(sibling, sample, process.platform === 'win32' ? 'junction' : 'dir');

  const result = await restoreCheckpoint(cwd, 'session', checkpoint.id);
  assert.equal(result.ok, false, result.error);
  assert.equal(result.mayBePartial, false);
  assert.match(result.error, /linked path/);
  assert.equal(await readFile(path.join(sibling, 'file.txt'), 'utf8'), 'unchanged');
});

test('rewind reports Git checkout failure and a retrievable safety checkpoint', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-checkout-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await runGitRaw(['init'], { cwd });
  await writeFile(path.join(cwd, '.gitattributes'), 'note.txt filter=dsh-test\n');
  const file = path.join(cwd, 'note.txt');
  await writeFile(file, 'target');
  const { checkpoint } = await createCheckpoint(cwd, 'session');
  await writeFile(file, 'changed');
  await runGitRaw(['config', 'filter.dsh-test.clean', 'cat'], { cwd });
  await runGitRaw(['config', 'filter.dsh-test.smudge', 'git rev-parse --verify missing-test-branch'], { cwd });
  await runGitRaw(['config', 'filter.dsh-test.required', 'true'], { cwd });

  const result = await restoreCheckpoint(cwd, 'session', checkpoint.id);
  assert.equal(result.ok, false, result.error);
  assert.equal(result.mayBePartial, true, result.error);
  assert.ok(result.error.includes(result.safetyCheckpoint.id));
  assert.ok((await listCheckpoints(cwd, 'session')).checkpoints.some(c => c.id === result.safetyCheckpoint.id));
});

test('collectReviewContext gathers uncommitted + commit diffs and builds read-only P0-P2 review prompt', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-rev-'));
  try {
    await runGitRaw(['init'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.name', 'Test'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
    await writeFile(path.join(tmpDir, 'index.js'), 'export const a = 1;\n', 'utf8');
    await runGitRaw(['add', 'index.js'], { cwd: tmpDir });
    await runGitRaw(['commit', '-m', 'initial commit'], { cwd: tmpDir });

    await writeFile(path.join(tmpDir, 'index.js'), 'export const a = 2;\n', 'utf8');
    await writeFile(path.join(tmpDir, 'helper.js'), 'export const h = () => 42;\n', 'utf8');

    const uncommitted = await collectReviewContext(tmpDir, 'check edge cases');
    assert.equal(uncommitted.ok, true);
    assert.equal(uncommitted.scope, 'uncommitted');
    assert.equal(uncommitted.focus, 'check edge cases');
    assert.match(uncommitted.diffText, /export const a = 2/);
    assert.match(uncommitted.diffText, /helper\.js/);

    const prompt = buildReviewPrompt(uncommitted);
    assert.match(prompt, /strictly read-only/);
    assert.match(prompt, /\[P0\]/);
    assert.match(prompt, /privacy\/credential or local-path leak/);
    assert.match(prompt, /patch-style workarounds or duplicated blocks/);
    assert.match(prompt, /check edge cases/);

    const commitCtx = await collectReviewContext(tmpDir, 'commit HEAD');
    assert.equal(commitCtx.ok, true);
    assert.equal(commitCtx.scope, 'commit');
    assert.match(commitCtx.diffText, /export const a = 1/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('layered workspace memory manages AGENTS.md preferences and scans .agents/rules topic files', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-mem-'));
  try {
    await writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'demo-pkg', scripts: { test: 'node --test' } }), 'utf8');
    await mkdir(path.join(tmpDir, '.agents', 'rules'), { recursive: true });
    await writeFile(
      path.join(tmpDir, '.agents', 'rules', 'hooks-order.md'),
      '---\nname: hooks-order\ndescription: Never return early before React hooks\ntrigger: always_on\n---\n# Hooks Rule\n',
      'utf8',
    );

    const added1 = await addRememberedRule(tmpDir, 'Prefer reusing existing helpers over adding duplicate blocks');
    assert.equal(added1.ok, true);
    assert.equal(added1.duplicate, false);
    assert.equal(added1.preferences.length, 1);
    assert.equal(added1.rules.length, 1);
    assert.equal(added1.rules[0].name, 'hooks-order');

    const dup = await addRememberedRule(tmpDir, 'prefer reusing existing helpers over adding duplicate blocks');
    assert.equal(dup.duplicate, true);
    assert.equal(dup.preferences.length, 1);

    await addRememberedRule(tmpDir, 'Run npm test before concluding');
    await addRememberedRule(tmpDir, 'Use buildStandardPlugin in scripts/build.mjs');
    const overview = await readMemoryOverview(tmpDir);
    assert.equal(overview.preferences.length, 3);

    const removed = await removeRememberedRule(tmpDir, 0);
    assert.equal(removed.ok, true);
    assert.equal(removed.preferences.length, 2);
    assert.equal(removed.preferences[0].text, 'Run npm test before concluding');

    // Deleting by exact rule text removes the right rule even when stale index points elsewhere.
    const removedByText = await removeRememberedRule(tmpDir, {
      text: 'Use buildStandardPlugin in scripts/build.mjs',
      index: 0,
    });
    assert.equal(removedByText.ok, true);
    assert.equal(removedByText.removed, 'Use buildStandardPlugin in scripts/build.mjs');
    assert.equal(removedByText.preferences.length, 1);
    assert.equal(removedByText.preferences[0].text, 'Run npm test before concluding');

    // Concurrent writes serialize cleanly without leaving .tmp-* files behind.
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) => addRememberedRule(tmpDir, `Concurrent rule ${idx}`)),
    );
    const dirEntries = await readMemoryOverview(tmpDir);
    assert.equal(dirEntries.preferences.length, 9);
    const { readdir } = await import('node:fs/promises');
    const leftoverTmp = (await readdir(tmpDir)).filter(name => name.includes('.tmp-'));
    assert.deepEqual(leftoverTmp, []);

    const initPrompt = await buildInitPrompt(tmpDir, 'monorepo conventions');
    assert.match(initPrompt, /demo-pkg/);
    assert.match(initPrompt, /monorepo conventions/);
    assert.match(buildLearnPrompt('React fiber hooks'), /React fiber hooks/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('boost projection, host slash commands, and built client bundle register cleanly', async () => {
  let state = boostProjectionDefinition.init();
  for (const ev of [
    { type: 'command/run', data: { commandId: 'b1', name: 'boost', args: '' } },
    { type: 'command/done', data: { commandId: 'b1', kind: 'success' } },
  ]) {
    state = boostProjectionDefinition.apply(state, ev);
  }
  const view = boostProjectionDefinition.wire.view(state);
  assert.deepEqual(view, { active: true, pending: false });
  assert.equal(effectiveBoostActive(view), true);

  const assembly = { sections: [{ name: 'plan:policy', text: 'Plan' }] };
  assert.equal(applyBoostAssembly(assembly, { boostActive: true }), true);
  assert.equal(assembly.sections[1].name, BOOST_SECTION_NAME);
  assert.equal(applyBoostAssembly(assembly, { boostActive: true }), false);

  const tmpRpcDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-rpc-'));
  try {
    await runGitRaw(['init'], { cwd: tmpRpcDir });
    await runGitRaw(['config', 'user.name', 'RPC Test'], { cwd: tmpRpcDir });
    await runGitRaw(['config', 'user.email', 'rpc@example.com'], { cwd: tmpRpcDir });
    await writeFile(path.join(tmpRpcDir, 'demo.js'), 'export const demo = 1;\n', 'utf8');

    const registeredCommands = new Map();
    let rpcRoute;
    const mockSession = { header: { id: 's1', cwd: tmpRpcDir }, seq: 1 };
    const mockAgent = { session: mockSession, steer() {} };
    const serviceRegistry = {
      sessionProjections: {
        register() {},
        stateOf: () => state,
        snapshot: () => ({ values: { [BOOST_PROJECTION_KEY]: view } }),
      },
      systemPrompt: {},
      commands: {
        register(def) { registeredCommands.set(def.name, def); return () => {}; },
        async execute(_agent, cmdLine) { return { kind: 'success', text: cmdLine }; },
      },
      connection: { admit: () => ({ peer: {} }) },
      webServer: {
        register(route) { rpcRoute = route; return () => {}; },
      },
      sessions: {
        get: id => (id === 's1' ? mockSession : undefined),
      },
      agents: {
        get: id => (id === 's1' ? mockAgent : undefined),
      },
    };

    const makeStrictCordisProxy = (allowedDeps) => {
      const allowed = new Set([...allowedDeps, 'get', 'effect', 'on', 'inject', 'then']);
      const base = {
        get(name) { return serviceRegistry[name]; },
        on() { return () => {}; },
        effect(fn) { fn(); },
        inject(deps, fn) { fn(makeStrictCordisProxy(deps)); },
      };
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
          if (!allowed.has(prop)) {
            throw new Error(`cannot get property "${String(prop)}" without inject`);
          }
          if (prop in target) return Reflect.get(target, prop, receiver);
          return serviceRegistry[prop];
        },
      });
    };

    applyHost(makeStrictCordisProxy([]), {});
    for (const cmd of ['boost', 'checkpoint', 'rewind', 'review', 'remember', 'learn', 'init']) {
      assert.equal(registeredCommands.has(cmd), true, `Expected slash command /${cmd}`);
    }
    assert.equal(rpcRoute?.path, '/agent-toolkit/api/rpc');

    const invokeRpc = async (payload) => {
      let status = 0;
      let rawBody = '';
      const req = {
        method: 'POST',
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify(payload), 'utf8');
        },
      };
      const res = {
        writeHead(code) { status = code; },
        end(chunk) { rawBody = String(chunk ?? ''); },
      };
      await rpcRoute.handler(req, res);
      return { status, body: JSON.parse(rawBody) };
    };

    const overviewRes = await invokeRpc({ action: 'overview', sessionId: 's1' });
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.body.ok, true);
    assert.equal(overviewRes.body.boost.active, true);
    assert.equal(overviewRes.body.checkpoints.available, true);

    const boostStateRes = await invokeRpc({ action: 'boost-state', sessionId: 's1' });
    assert.equal(boostStateRes.status, 200);
    assert.equal(boostStateRes.body.ok, true);

    const ckptRes = await invokeRpc({ action: 'checkpoint-create', sessionId: 's1', label: 'Strict proxy snapshot' });
    assert.equal(ckptRes.status, 200);
    assert.equal(ckptRes.body.ok, true);

    const runCmdRes = await invokeRpc({ action: 'run-command', sessionId: 's1', commandLine: '/boost' });
    assert.equal(runCmdRes.status, 200);
    assert.equal(runCmdRes.body.ok, true);
  } finally {
    await rm(tmpRpcDir, { recursive: true, force: true });
  }

  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  const panelCode = await readFile(path.join(pkgRoot, 'lib', 'client.panel.js'), 'utf8');
  let captured;
  let capturedPanel;
  const sandboxWindow = {
    __ModuleLoader__: {
      load(spec) {
        if (spec.chunk === 'client.panel.js') {
          capturedPanel = spec;
        } else {
          captured = spec;
        }
      },
    },
  };
  const sandbox = { window: sandboxWindow, console, URL };
  vm.runInNewContext(clientCode, sandbox);
  assert.equal(captured.id, '@local/dsh-better-toolkit');

  let loadedPanelExports;
  const clientRequire = Object.assign((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected client require: ${modName}`);
  }, {
    async: Object.assign(
      async spec => loadChunkSync(spec),
      { getSync: spec => loadChunkSync(spec) },
    ),
  });
  function loadChunkSync(spec) {
    if (spec === './client.panel.js') {
      if (!loadedPanelExports) {
        vm.runInNewContext(panelCode, sandbox);
        loadedPanelExports = capturedPanel.factory(clientRequire);
      }
      return loadedPanelExports;
    }
    return undefined;
  }
  const clientExports = captured.factory(clientRequire);

  let registeredTab;
  const mockClientCtx = {
    locale: { register: () => () => {}, bind: () => k => k },
    slots: { inject: (_s, fn) => fn(), register: () => () => {} },
    betterSidebar: { registerTab(desc) { registeredTab = desc; return () => {}; } },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockClientCtx); },
  };
  clientExports.apply(mockClientCtx);
  assert.equal(registeredTab?.id, 'agent-toolkit:panel');

  const boostHtml = renderToStaticMarkup(
    React.createElement(clientExports.BoostCapsuleControl, {
      sessionId: 's1',
      useProjection: () => ({ active: true, pending: false }),
    }),
  );
  assert.match(boostHtml, /data-active="true"/);
  assert.match(boostHtml, /Boost/);

  sandboxWindow.__DSH_EXPERIENCE_COMPOSER_HUB__ = true;
  try {
    const yielded = renderToStaticMarkup(
      React.createElement(clientExports.BoostCapsuleControl, {
        sessionId: 's1',
        useProjection: () => ({ active: true, pending: false }),
      }),
    );
    assert.equal(yielded, '');
  } finally {
    delete sandboxWindow.__DSH_EXPERIENCE_COMPOSER_HUB__;
  }

  const panelHtml = renderToStaticMarkup(
    React.createElement(clientExports.ToolkitSidebarPanel, {
      sessionId: 's1',
    }),
  );
  assert.match(panelHtml, /class="dat-panel"/);
  assert.match(panelHtml, /class="dsh-topbar"/);
  assert.match(panelHtml, /class="dsh-tab"/);
});

test('runGitRaw enforces streaming maxStdoutBytes cap without OOM', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-cap-'));
  try {
    await runGitRaw(['init'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.name', 'Cap Test'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.email', 'cap@example.com'], { cwd: tmpDir });
    await writeFile(path.join(tmpDir, 'big.txt'), 'a\n'.repeat(10_000), 'utf8');
    await runGitRaw(['add', 'big.txt'], { cwd: tmpDir });
    await runGitRaw(['commit', '-m', 'big'], { cwd: tmpDir });

    const capped = await runGitRaw(['show', '--patch', 'HEAD'], { cwd: tmpDir, maxStdoutBytes: 2048 });
    assert.equal(capped.stdout.byteLength, 2048);
    assert.equal(capped.truncated, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Toolkit model settings persist independently and drive direct review-run, memory-run, and memory-apply flows', async () => {
  const tmpWs = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-model-ws-'));
  const tmpGlobal = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-model-global-'));
  try {
    // Prepare tiny git repo with an uncommitted change
    await runGitRaw(['init'], { cwd: tmpWs });
    await runGitRaw(['config', 'user.name', 'Model Test'], { cwd: tmpWs });
    await runGitRaw(['config', 'user.email', 'model@example.com'], { cwd: tmpWs });
    await writeFile(path.join(tmpWs, 'app.js'), 'export const x = 1;\n', 'utf8');
    await runGitRaw(['add', 'app.js'], { cwd: tmpWs });
    await runGitRaw(['commit', '-m', 'init'], { cwd: tmpWs });
    await writeFile(path.join(tmpWs, 'app.js'), 'export const x = 2;\n', 'utf8');

    // Direct settings persistence check
    const initial = await readToolkitSettings({ globalDir: tmpGlobal });
    assert.equal(initial.reviewModel, null);
    assert.equal(initial.memoryModel, null);
    const saved = await saveToolkitSettings(
      { reviewModel: { provider: 'openai', model: 'gpt-5' }, memoryModel: { provider: 'deepseek', model: 'deepseek-chat' } },
      { globalDir: tmpGlobal },
    );
    assert.deepEqual(saved.reviewModel, { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(saved.memoryModel, { provider: 'deepseek', model: 'deepseek-chat' });

    const streamCalls = [];
    const routes = new Map();
    const fakeSession = {
      header: { id: 'sess-model', cwd: tmpWs },
      snapshotEvents: () => [
        { type: 'request/header', data: { header: { config: { provider: 'anthropic', model: 'claude-sonnet' } } } },
        { type: 'message/user', data: { text: 'Fixed race condition in cache invalidation.' } },
        { type: 'message/assistant', data: { text: 'Always invalidate mtime cache after atomic rename.' } },
      ],
    };
    const services = {
      connection: { admit: () => ({ peer: { id: 'local' } }) },
      sessions: { get: sid => (sid === 'sess-model' ? fakeSession : undefined) },
      webServer: {
        register(spec) {
          routes.set(spec.path, spec.handler);
          return () => routes.delete(spec.path);
        },
      },
      llm: {
        listProviders: () => [{ provider: 'openai', name: 'OpenAI' }, { provider: 'deepseek', name: 'DeepSeek' }],
        listModels: p => (p === 'openai' ? [{ id: 'gpt-5', name: 'GPT-5' }] : [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]),
        async *stream(req) {
          streamCalls.push(req);
          if (req.purpose === 'agent-toolkit:review') {
            yield { text: '[P1] Check change in [app.js](app.js#L1).\n' };
          } else if (req.purpose === 'agent-toolkit:memory:init') {
            yield { text: '# Workspace Guide\n\n## Build & Test\n- `npm test`\n' };
          } else {
            yield { text: '---\nname: cache-invalidation\ndescription: Invalidate mtime cache after atomic write\ntrigger: always_on\n---\n# Cache Invalidation\nAlways clear stat cache after rename.\n' };
          }
        },
      },
    };
    const mockCtx = {
      get: name => services[name],
      inject(deps, cb) {
        if (!deps.every(d => services[d] !== undefined)) return;
        const sub = { ...Object.fromEntries(deps.map(d => [d, services[d]])), get: n => services[n], effect: () => {} };
        cb(sub);
      },
      effect: () => {},
    };
    applyHost(mockCtx, { globalDir: tmpGlobal });
    const rpcHandler = routes.get('/agent-toolkit/api/rpc');
    assert.ok(rpcHandler);
    assert.ok(routes.get('/agent-toolkit/api/stream'));

    const callRpc = async (payload) => {
      const bodyStr = JSON.stringify(payload);
      const req = {
        method: 'POST',
        async *[Symbol.asyncIterator]() { yield Buffer.from(bodyStr, 'utf8'); },
      };
      let status = 0;
      let raw = '';
      const res = {
        writeHead(s) { status = s; },
        end(chunk) { raw = String(chunk || ''); },
      };
      await rpcHandler(req, res);
      return { status, body: JSON.parse(raw) };
    };

    const waitForDone = async (runId) => {
      for (let i = 0; i < 40; i += 1) {
        const { body } = await callRpc({ action: 'run-status', sessionId: 'sess-model', runId });
        if (body.run && body.run.status !== 'running') return body.run;
        await new Promise(r => setTimeout(r, 15));
      }
      throw new Error(`Run ${runId} did not finish`);
    };

    // 1. catalog-list + overview
    const catRes = await callRpc({ action: 'catalog-list', sessionId: 'sess-model' });
    assert.equal(catRes.status, 200);
    assert.equal(catRes.body.catalog.providers.length, 2);
    assert.equal(catRes.body.catalog.mainRoute.model, 'claude-sonnet');

    const ovRes = await callRpc({ action: 'overview', sessionId: 'sess-model' });
    assert.equal(ovRes.status, 200);
    assert.deepEqual(ovRes.body.modelSettings.reviewModel, { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(ovRes.body.modelSettings.memoryModel, { provider: 'deepseek', model: 'deepseek-chat' });

    // 2. review-run uses reviewModel
    const revStart = await callRpc({ action: 'review-run', sessionId: 'sess-model', scope: 'uncommitted' });
    assert.equal(revStart.status, 200);
    const revDone = await waitForDone(revStart.body.run.id);
    assert.equal(revDone.status, 'done');
    assert.match(revDone.text, /\[P1\]/);
    assert.equal(streamCalls[0].provider, 'openai');
    assert.equal(streamCalls[0].model, 'gpt-5');

    // 3. memory-run init + memory-apply writes AGENTS.md
    const initStart = await callRpc({ action: 'memory-run', sessionId: 'sess-model', mode: 'init' });
    const initDone = await waitForDone(initStart.body.run.id);
    assert.equal(initDone.status, 'done');
    assert.equal(streamCalls[1].provider, 'deepseek');
    assert.equal(streamCalls[1].model, 'deepseek-chat');
    const applyInit = await callRpc({ action: 'memory-apply', sessionId: 'sess-model', mode: 'init', content: initDone.text });
    assert.equal(applyInit.status, 200);
    assert.equal(applyInit.body.agentsExists, true);
    assert.match(await readFile(path.join(tmpWs, 'AGENTS.md'), 'utf8'), /# Workspace Guide/);

    // 4. memory-run learn + memory-apply writes .agents/rules/cache-invalidation.md and indexes in AGENTS.md
    const learnStart = await callRpc({ action: 'memory-run', sessionId: 'sess-model', mode: 'learn', topic: 'cache' });
    const learnDone = await waitForDone(learnStart.body.run.id);
    assert.equal(learnDone.status, 'done');
    assert.equal(learnDone.suggestedMeta?.fileName, 'cache-invalidation.md');
    const applyLearn = await callRpc({
      action: 'memory-apply',
      sessionId: 'sess-model',
      mode: 'learn',
      fileName: learnDone.suggestedMeta.fileName,
      content: learnDone.text,
      title: learnDone.suggestedMeta.title,
      summary: learnDone.suggestedMeta.summary,
    });
    assert.equal(applyLearn.status, 200);
    assert.equal(applyLearn.body.rules.some(r => r.fileName === 'cache-invalidation.md'), true);
    assert.match(await readFile(path.join(tmpWs, 'AGENTS.md'), 'utf8'), /\.agents\/rules\/cache-invalidation\.md/);

    // 5. model-settings-save clears reviewModel back to follow-main
    const clearRes = await callRpc({ action: 'model-settings-save', sessionId: 'sess-model', reviewModel: null });
    assert.equal(clearRes.body.modelSettings.reviewModel, null);
    assert.deepEqual(clearRes.body.modelSettings.memoryModel, { provider: 'deepseek', model: 'deepseek-chat' });
  } finally {
    await rm(tmpWs, { recursive: true, force: true });
    await rm(tmpGlobal, { recursive: true, force: true });
  }
});

test('Phase 1: checkpoint repoQueues cleanup, AbortSignal cancellation, racy-edit dedupe soundness, and memory rule cache', async () => {
  resetCheckpointCaches();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-p1-'));
  try {
    await runGitRaw(['init'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.name', 'P1 Test'], { cwd: tmpDir });
    await runGitRaw(['config', 'user.email', 'p1@example.com'], { cwd: tmpDir });
    await writeFile(path.join(tmpDir, 'file.txt'), 'value-1\n', 'utf8');

    // First checkpoint creates commit & seeds fast-path cache
    const c1 = await createCheckpoint(tmpDir, 'sess-p1', { kind: 'auto', label: 'c1', dedupeIfUnchanged: true });
    assert.equal(c1.ok, true);
    assert.equal(c1.created, true);
    assert.equal(c1.checkpoint.fileCount, 1);
    assert.equal(getPendingRepoQueueCount(), 0, 'repoQueues must delete settled entries');

    // Second call with unchanged working tree hits fast-path dedupe
    const c2 = await createCheckpoint(tmpDir, 'sess-p1', { kind: 'auto', label: 'c2', dedupeIfUnchanged: true });
    assert.equal(c2.ok, true);
    assert.equal(c2.created, false);
    assert.equal(c2.unchanged, true);
    assert.equal(getPendingRepoQueueCount(), 0);

    // Immediate same-length edit of untracked file (racy-git edge case) MUST NOT falsely dedupe!
    await writeFile(path.join(tmpDir, 'file.txt'), 'value-2\n', 'utf8');
    const c3 = await createCheckpoint(tmpDir, 'sess-p1', { kind: 'auto', label: 'c3', dedupeIfUnchanged: true });
    assert.equal(c3.ok, true);
    assert.equal(c3.created, true);
    assert.equal(c3.unchanged, false);
    assert.notEqual(c3.checkpoint.treeSha, c1.checkpoint.treeSha);
    assert.equal(getPendingRepoQueueCount(), 0);

    // Pre-aborted AbortSignal rejects cleanly without leaking repoQueues
    const preAborted = new AbortController();
    preAborted.abort(new Error('timeout abort'));
    await assert.rejects(
      () => createCheckpoint(tmpDir, 'sess-p1', { kind: 'auto', signal: preAborted.signal }),
      /timeout abort/,
    );
    assert.equal(getPendingRepoQueueCount(), 0, 'aborted checkpoint must leave zero entries in repoQueues');

    // Memory rule overview reads large (>16 KiB) rule frontmatter via 8 KiB header cap & mtime+size cache
    await mkdir(path.join(tmpDir, '.agents', 'rules'), { recursive: true });
    const rulePath = path.join(tmpDir, '.agents', 'rules', 'large-rule.md');
    const bigBody = 'x'.repeat(20_000);
    await writeFile(
      rulePath,
      `---\nname: large-rule\ndescription: First version\n---\n# Large Rule\n${bigBody}\n`,
      'utf8',
    );
    const mem1 = await readMemoryOverview(tmpDir);
    assert.equal(mem1.ok, true);
    assert.equal(mem1.rules[0]?.name, 'large-rule');
    assert.equal(mem1.rules[0]?.description, 'First version');

    // Second read hits cache; updated file with different size invalidates cache
    const mem2 = await readMemoryOverview(tmpDir);
    assert.equal(mem2.rules[0]?.description, 'First version');
    await writeFile(
      rulePath,
      `---\nname: large-rule\ndescription: Second updated version\n---\n# Large Rule\n${bigBody}!!\n`,
      'utf8',
    );
    const mem3 = await readMemoryOverview(tmpDir);
    assert.equal(mem3.rules[0]?.description, 'Second updated version');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 1: SSE review/memory stream emits incremental deltas and client mergeRunEvent assembles them', async () => {
  const tmpWs = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-delta-ws-'));
  const tmpGlobal = await mkdtemp(path.join(os.tmpdir(), 'dsh-toolkit-delta-global-'));
  try {
    await runGitRaw(['init'], { cwd: tmpWs });
    await runGitRaw(['config', 'user.name', 'Delta Test'], { cwd: tmpWs });
    await runGitRaw(['config', 'user.email', 'delta@example.com'], { cwd: tmpWs });
    await writeFile(path.join(tmpWs, 'a.js'), 'export const n = 1;\n', 'utf8');
    await runGitRaw(['add', 'a.js'], { cwd: tmpWs });
    await runGitRaw(['commit', '-m', 'init'], { cwd: tmpWs });
    await writeFile(path.join(tmpWs, 'a.js'), 'export const n = 2;\n', 'utf8');

    const routes = new Map();
    const fakeSession = { header: { id: 'sess-delta', cwd: tmpWs }, snapshotEvents: () => [] };
    const services = {
      connection: { admit: () => ({ peer: { id: 'local' } }) },
      sessions: { get: sid => (sid === 'sess-delta' ? fakeSession : undefined) },
      webServer: {
        register(spec) {
          routes.set(spec.path, spec.handler);
          return () => routes.delete(spec.path);
        },
      },
      llm: {
        async *stream() {
          yield { text: 'Part 1: ' };
          await new Promise(r => setTimeout(r, 85));
          yield { text: 'Part 2: ' };
          await new Promise(r => setTimeout(r, 85));
          yield { text: 'Part 3.' };
        },
      },
    };
    const mockCtx = {
      get: name => services[name],
      inject(deps, cb) {
        if (!deps.every(d => services[d] !== undefined)) return;
        const sub = { ...Object.fromEntries(deps.map(d => [d, services[d]])), get: n => services[n], effect: () => {} };
        cb(sub);
      },
      effect: () => {},
    };
    applyHost(mockCtx, { globalDir: tmpGlobal });

    // Attach mock SSE listener BEFORE starting review-run
    const sseFrames = [];
    const sseReq = { method: 'GET', url: '/agent-toolkit/api/stream?sessionId=sess-delta', on() {} };
    const sseRes = {
      writeHead() {},
      write(chunk) { sseFrames.push(String(chunk)); },
      on() {},
      end() {},
    };
    routes.get('/agent-toolkit/api/stream')(sseReq, sseRes);

    // Start direct review run
    let rpcRaw = '';
    await routes.get('/agent-toolkit/api/rpc')(
      {
        method: 'POST',
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify({
            action: 'review-run',
            sessionId: 'sess-delta',
            scope: 'uncommitted',
            route: { provider: 'openai', model: 'gpt-5' },
          }), 'utf8');
        },
      },
      { writeHead() {}, end(chunk) { rpcRaw = String(chunk || ''); } },
    );
    const started = JSON.parse(rpcRaw);
    assert.equal(started.ok, true);

    // Wait for stream completion
    await new Promise(r => setTimeout(r, 260));

    const events = sseFrames
      .filter(f => f.startsWith('data: '))
      .map(f => JSON.parse(f.slice(6).trim()))
      .filter(ev => ev.type === 'toolkit/run');

    const deltaEvents = events.filter(ev => typeof ev.delta === 'string');
    assert.ok(deltaEvents.length >= 1, 'Expected at least one incremental delta SSE event');
    for (const ev of deltaEvents) {
      assert.equal('text' in ev.run, false, 'Intermediate delta event must omit full text payload');
    }
    const doneEvent = events.find(ev => ev.run?.status === 'done');
    assert.ok(doneEvent, 'Expected terminal done SSE event');
    assert.equal(doneEvent.run.text, 'Part 1: Part 2: Part 3.');

    // Verify built client bundle's mergeRunEvent reassembles deltas identically
    const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
    let captured;
    vm.runInNewContext(clientCode, {
      window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
      console,
      URL,
    });
    const clientExports = captured.factory((modName) => {
      if (modName === 'react') return React;
      if (modName === 'react/jsx-runtime') {
        return {
          jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
          jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
          Fragment: React.Fragment,
        };
      }
      throw new Error(`Unexpected client require: ${modName}`);
    });

    let state = null;
    for (const ev of events) {
      state = clientExports.mergeRunEvent(state, ev.run, ev.delta);
    }
    assert.equal(state.status, 'done');
    assert.equal(state.text, 'Part 1: Part 2: Part 3.');

    // Pure delta sequence without terminal full text also accumulates cleanly
    let deltaOnly = clientExports.mergeRunEvent(null, { id: 'r1', kind: 'review', status: 'running', text: '' });
    deltaOnly = clientExports.mergeRunEvent(deltaOnly, { id: 'r1', kind: 'review', status: 'running' }, 'Hello ');
    deltaOnly = clientExports.mergeRunEvent(deltaOnly, { id: 'r1', kind: 'review', status: 'running' }, 'world!');
    assert.equal(deltaOnly.text, 'Hello world!');
  } finally {
    await rm(tmpWs, { recursive: true, force: true });
    await rm(tmpGlobal, { recursive: true, force: true });
  }
});
