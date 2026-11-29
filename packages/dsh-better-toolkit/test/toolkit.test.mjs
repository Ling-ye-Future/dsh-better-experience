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
import { parseRestoreTree, runGitRaw } from '../src/checkpoints.js';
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
  removeRememberedRule,
  restoreCheckpoint,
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
  let captured;
  const sandboxWindow = { __ModuleLoader__: { load(spec) { captured = spec; } } };
  vm.runInNewContext(clientCode, {
    window: sandboxWindow,
    console,
    URL,
  });
  assert.equal(captured.id, '@local/dsh-better-toolkit');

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
