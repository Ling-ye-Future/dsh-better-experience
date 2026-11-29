import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import YAML from 'yaml';
import { SUITE_MODULES } from '../src/catalog.js';
import { inspectSuiteEntries } from '../src/host.js';

const execFileAsync = promisify(execFile);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');

function evalGuardExpression(rawJsExpr, existingEntries) {
  const fn = new Function('ctx', `return Boolean(${rawJsExpr});`);
  return fn({
    loader: {
      entries: () => existingEntries,
    },
  });
}

test('aggregate cordis.patch.yml mounts all 12 modules + suite overview and backs off cleanly against both current and legacy standalone entries', async () => {
  const patchRaw = await readFile(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8');
  const doc = YAML.parseDocument(patchRaw);
  assert.equal(doc.errors.length, 0, `YAML parse errors: ${doc.errors.map(e => e.message).join('; ')}`);

  const insertItems = doc.contents.items[0].get('insert').items;
  // 12 included plugins + 1 better-experience-suite status entry = 13 rows
  assert.equal(insertItems.length, 13);

  // 1. Clean profile (no prior entries): every single row evaluates disabled === false!
  const activeRowsOnCleanProfile = [];
  for (const rowNode of insertItems) {
    const id = rowNode.get('id');
    const name = rowNode.get('name');
    const disabledNode = rowNode.get('disabled', true);
    assert.equal(
      disabledNode?.tag === '!!js' || disabledNode?.tag === 'tag:yaml.org,2002:js',
      true,
      `Row ${id} must carry a !!js double-mount guard`,
    );
    const isDisabled = evalGuardExpression(disabledNode.value, activeRowsOnCleanProfile);
    assert.equal(isDisabled, false, `Row ${id} (${name}) should be enabled on a clean profile`);
    const configId = rowNode.getIn(['config', 'id']);
    activeRowsOnCleanProfile.push({
      disabled: false,
      options: {
        id,
        name,
        ...(configId ? { config: { id: configId } } : {}),
      },
    });
  }
  const cleanStatus = inspectSuiteEntries(activeRowsOnCleanProfile);
  assert.equal(cleanStatus.length, 12);
  assert.equal(cleanStatus.every(m => m.state === 'bundled'), true);

  // 2. Legacy standalone entries check: verifies backward-compatible guards recognize old names too!
  const legacyDesktopEntries = [
    { disabled: false, options: { id: 'better-sidebar', name: 'dsh-better-sidebar' } },
    { disabled: false, options: { id: 'better-plan', name: '@local/dsh-better-plan' } },
    { disabled: false, options: { id: 'local-dsh-better-ssh', name: '@local/dsh-better-ssh' } },
    { disabled: false, options: { id: 'git-scm', name: '@local/dsh-git-scm' } },
    { disabled: false, options: { id: 'capability-panel', name: 'dsh-capability-panel' } },
    { disabled: false, options: { id: 'dsh-context', name: 'dsh-context' } },
    { disabled: false, options: { id: 'dsh-notice', name: 'dsh-notice' } },
    {
      disabled: false,
      options: {
        id: 'preset-collaboration-prompt',
        name: '@deepseek-ai/dsh-agent-preset',
        config: { id: 'collaboration-prompt' },
      },
    },
  ];

  const newIds = new Set([
    'exp-better-grill',
    'exp-better-toolkit',
    'exp-better-automation',
    'exp-better-view',
    'better-experience-suite',
  ]);
  const combinedEntries = [...legacyDesktopEntries];
  for (const rowNode of insertItems) {
    const id = rowNode.get('id');
    const name = rowNode.get('name');
    const disabledNode = rowNode.get('disabled', true);
    const isDisabled = evalGuardExpression(disabledNode.value, combinedEntries);
    if (newIds.has(id)) {
      assert.equal(isDisabled, false, `Module ${id} must activate when not yet installed standalone`);
    } else {
      assert.equal(isDisabled, true, `Existing legacy module ${id} must back off to avoid double-mounting`);
    }
    const configId = rowNode.getIn(['config', 'id']);
    combinedEntries.push({
      disabled: isDisabled,
      options: { id, name, ...(configId ? { config: { id: configId } } : {}) },
    });
  }

  const hybridStatus = inspectSuiteEntries(combinedEntries);
  const byPkg = Object.fromEntries(hybridStatus.map(m => [m.packageName, m.state]));
  assert.equal(byPkg['@local/dsh-better-grill'], 'bundled');
  assert.equal(byPkg['@local/dsh-better-toolkit'], 'bundled');
  assert.equal(byPkg['@local/dsh-better-automation'], 'bundled');
  assert.equal(byPkg['@local/dsh-better-view'], 'bundled');
  assert.equal(byPkg['@local/dsh-better-git'], 'standalone');
  assert.equal(byPkg['@local/dsh-better-notice'], 'standalone');
  assert.equal(byPkg['@local/dsh-better-presets'], 'standalone');

  // 3. Post-insert mutual-evaluation regression check across ALL 9 workspace sub-packages:
  const standaloneSpecs = [
    'dsh-better-grill',
    'dsh-better-toolkit',
    'dsh-better-automation',
    'dsh-better-view',
    'dsh-better-plan',
    'dsh-better-ssh',
    'dsh-better-git',
    'dsh-better-notice',
    'dsh-better-presets',
  ];
  const loadedStandalone = await Promise.all(standaloneSpecs.map(async (dir) => {
    const subDoc = YAML.parseDocument(await readFile(path.join(repoRoot, 'packages', dir, 'cordis.patch.yml'), 'utf8'));
    const row = subDoc.contents.items[0].get('insert').items[0];
    return {
      id: row.get('id'),
      name: row.get('name'),
      expr: row.get('disabled', true).value,
      configId: row.getIn(['config', 'id']),
    };
  }));

  for (const order of ['standalone-first', 'suite-first']) {
    const liveEntries = [];
    const ctx = { loader: { entries: () => liveEntries } };
    const makeLiveEntry = (id, name, jsExprText, extraOptions = {}) => {
      const options = {
        id,
        name,
        ...(jsExprText ? { disabled: { __jsExpr: jsExprText } } : {}),
        ...extraOptions,
      };
      return {
        options,
        get disabled() {
          if (!jsExprText) return Boolean(options.disabled);
          return Boolean(new Function('ctx', `return (${jsExprText});`)(ctx));
        },
      };
    };

    const standaloneRows = loadedStandalone.map(s => (
      makeLiveEntry(s.id, s.name, s.expr, s.configId ? { config: { id: s.configId } } : {})
    ));
    const suiteRows = insertItems.map((rowNode) => {
      const id = rowNode.get('id');
      const name = rowNode.get('name');
      const expr = rowNode.get('disabled', true).value;
      const configId = rowNode.getIn(['config', 'id']);
      return makeLiveEntry(id, name, expr, configId ? { config: { id: configId } } : {});
    });

    liveEntries.push(...(order === 'standalone-first' ? [...standaloneRows, ...suiteRows] : [...suiteRows, ...standaloneRows]));

    for (const entry of liveEntries) {
      assert.equal(typeof entry.disabled, 'boolean', `Live disabled getter failed for ${entry.options.id} (${order})`);
    }
    for (const pkgName of [
      '@local/dsh-better-grill',
      '@local/dsh-better-toolkit',
      '@local/dsh-better-automation',
      '@local/dsh-better-view',
      '@local/dsh-better-plan',
      '@local/dsh-better-ssh',
      '@local/dsh-better-git',
      '@local/dsh-better-notice',
    ]) {
      const activeForPkg = liveEntries.filter(e => e.options.name === pkgName && !e.disabled);
      assert.equal(activeForPkg.length, 1, `Expected exactly 1 active entry for ${pkgName} in ${order}, got ${activeForPkg.length}`);
    }
    const activePresets = liveEntries.filter(
      e => e.options.name === '@deepseek-ai/dsh-agent-preset' && e.options.config?.id === 'collaboration-prompt' && !e.disabled,
    );
    assert.equal(activePresets.length, 1, `Expected exactly 1 active collaboration-prompt preset in ${order}`);
  }
});

test('zero external machine paths remain, and all 9 bundled modules + 10 dist tarballs pass integrity checks', async () => {
  const stageScript = await readFile(path.join(repoRoot, 'scripts', 'stage-vendors.mjs'), 'utf8');
  assert.doesNotMatch(stageScript, /[A-Za-z]:[\\/]+(?:Users|workspace|tools)[\\/]/i, 'stage-vendors.mjs must be 100% self-contained');

  const pkgDirs = (await readdir(path.join(repoRoot, 'packages'), { withFileTypes: true }))
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();
  assert.equal(pkgDirs.length, 10);
  assert.equal(pkgDirs.every(d => d.startsWith('dsh-better-')), true, `All workspace folders must use dsh-better-*: ${pkgDirs.join(', ')}`);

  const suitePkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  for (const mod of SUITE_MODULES) {
    assert.equal(typeof suitePkg.dependencies[mod.packageName], 'string', `Missing dependency ${mod.packageName}`);
  }
  assert.equal(suitePkg.bundledDependencies.length, 9);
  for (const bundledName of suitePkg.bundledDependencies) {
    await access(path.join(pkgRoot, 'node_modules', ...bundledName.split('/'), 'package.json'));
  }

  const distTarballs = [
    'dsh-better-grill-0.2.0.tgz',
    'dsh-better-view-0.1.2.tgz',
    'dsh-better-plan-0.1.14.tgz',
    'dsh-better-ssh-0.6.3.tgz',
    'dsh-better-git-0.4.6.tgz',
    'dsh-better-notice-0.1.0.tgz',
    'dsh-better-presets-1.0.0.tgz',
    'dsh-better-toolkit-0.2.0.tgz',
    'dsh-better-automation-0.2.10.tgz',
    'dsh-better-experience-0.2.10.tgz',
  ];
  for (const tgz of distTarballs) {
    const full = path.join(repoRoot, 'dist', tgz);
    await access(full);
    const { stdout } = await execFileAsync('tar', ['-tzf', full]);
    assert.match(stdout, /package\/package\.json/);
    assert.match(stdout, /package\/cordis\.patch\.yml/);
    if (tgz === 'dsh-better-experience-0.2.10.tgz') {
      for (const sub of [
        'dsh-better-grill',
        'dsh-better-view',
        'dsh-better-plan',
        'dsh-better-ssh',
        'dsh-better-git',
        'dsh-better-notice',
        'dsh-better-presets',
        'dsh-better-toolkit',
        'dsh-better-automation',
      ]) {
        assert.match(stdout, new RegExp(`package/node_modules/@local/${sub}/package\\.json`));
      }
    }
  }
});

test('built suite client bundle loads via __ModuleLoader__ and renders settings dashboard + compact SuiteComposerHub', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    console,
  });
  assert.equal(captured.id, '@local/dsh-better-experience');

  const exportsObj = captured.factory((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  });

  const html = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      initialModules: SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
    }),
  );
  assert.match(html, /12\/12/);
  assert.match(html, /@local\/dsh-better-grill/);
  assert.match(html, /@local\/dsh-better-toolkit/);
  assert.match(html, /@local\/dsh-better-automation/);
  assert.match(html, /@local\/dsh-better-git/);
  assert.match(html, /@local\/dsh-better-notice/);
  assert.match(html, /@local\/dsh-better-presets/);

  const idleHubHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteComposerHub, {
      sessionId: 'sess-hub-1',
      useProjection: () => ({ active: false, pending: false }),
    }),
  );
  assert.match(idleHubHtml, /dbe-hub-combo/);
  assert.match(idleHubHtml, /dbe-hub-more/);
  assert.doesNotMatch(idleHubHtml, /dbe-hub-boost/);
  assert.doesNotMatch(idleHubHtml, /dbe-hub-supervise/);

  const openedTabs = [];
  let registeredHubSlot = null;
  let delayedInjectCb = null;
  exportsObj.apply({
    effect(fn) { fn(); },
    locale: {
      register() { return () => {}; },
      bind: () => (k => k),
    },
    slots: {
      inject(_name, cb) { cb(); },
      register(meta, comp) {
        if (meta.name === 'conversation.input.right') registeredHubSlot = { meta, comp };
      },
    },
    inject(deps, cb) {
      if (deps.includes('betterSidebar')) delayedInjectCb = cb;
    },
  });
  assert.ok(registeredHubSlot);

  // Simulate betterSidebar mounting AFTER SuiteComposerHub's slot inject already ran
  const injectedProps = registeredHubSlot.meta.inject('sess-hub-open');
  assert.equal(typeof injectedProps.openDebateWorkbench, 'function');
  assert.ok(delayedInjectCb);
  delayedInjectCb({
    betterSidebar: {
      isTabEnabled: () => true,
      openTab(seed, scope) { openedTabs.push([seed, scope]); },
    },
    effect() {},
  });
  assert.equal(injectedProps.openDebateWorkbench(), null);
  assert.deepEqual(
    JSON.parse(JSON.stringify(openedTabs)),
    [[{ type: 'agents-debate:workbench' }, { sessionId: 'sess-hub-open' }]],
  );

  const activeHubHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteComposerHub, {
      sessionId: 'sess-hub-1',
      useProjection: key => (key === 'boost' ? { active: true, pending: false } : { active: false, pending: false }),
      initialSuperviseState: { active: true, lastVerdict: 'CRITICAL' },
      initialDebateState: { running: true, phase: 'free_debate' },
      openDebateWorkbench: injectedProps.openDebateWorkbench,
      defaultMenuOpen: true,
    }),
  );
  assert.match(activeHubHtml, /dbe-hub-boost/);
  assert.match(activeHubHtml, /dbe-hub-debate/);
  assert.match(activeHubHtml, /title="更好的自动化"/);
  assert.match(activeHubHtml, /dbe-hub-supervise/);
  assert.match(activeHubHtml, /data-verdict="CRITICAL"/);
  assert.match(activeHubHtml, /dbe-hub-popover/);
  assert.match(activeHubHtml, />会话模式</);
  assert.match(activeHubHtml, /独立执行督导/);
  assert.match(activeHubHtml, />打开更好的自动化</);
  assert.doesNotMatch(activeHubHtml, /打开科研群聊/);
  assert.match(activeHubHtml, /\/boost/);
  assert.match(activeHubHtml, /<span class="dbe-hub-item-meta">CRITICAL<\/span>/);
});
