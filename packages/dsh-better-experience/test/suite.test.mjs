import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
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

test('aggregate cordis.patch.yml mounts all 12 modules + suite overview and backs off cleanly when standalone entries exist', async () => {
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

  // 2. Existing desktop profile where all 8 original plugins are ALREADY mounted before the suite:
  const preExistingDesktopEntries = [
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
    'exp-grill-me',
    'exp-agent-toolkit',
    'exp-agents-debate',
    'exp-better-view',
    'better-experience-suite',
  ]);
  const combinedEntries = [...preExistingDesktopEntries];
  for (const rowNode of insertItems) {
    const id = rowNode.get('id');
    const name = rowNode.get('name');
    const disabledNode = rowNode.get('disabled', true);
    const isDisabled = evalGuardExpression(disabledNode.value, combinedEntries);
    if (newIds.has(id)) {
      assert.equal(isDisabled, false, `New module ${id} must activate when not yet installed standalone`);
    } else {
      assert.equal(isDisabled, true, `Existing module ${id} must back off to avoid double-mounting`);
    }
    const configId = rowNode.getIn(['config', 'id']);
    combinedEntries.push({
      disabled: isDisabled,
      options: { id, name, ...(configId ? { config: { id: configId } } : {}) },
    });
  }

  const hybridStatus = inspectSuiteEntries(combinedEntries);
  const byPkg = Object.fromEntries(hybridStatus.map(m => [m.packageName, m.state]));
  assert.equal(byPkg['@local/dsh-grill-me'], 'bundled');
  assert.equal(byPkg['@local/dsh-agent-toolkit'], 'bundled');
  assert.equal(byPkg['@local/dsh-agents-debate'], 'bundled');
  assert.equal(byPkg['@local/dsh-better-view'], 'bundled');
  assert.equal(byPkg['dsh-better-sidebar'], 'standalone');
  assert.equal(byPkg['dsh-preset-collaboration-prompt'], 'standalone');

  // 3. Post-insert mutual-evaluation regression check (both standalone-first and suite-first):
  const grillPatch = YAML.parseDocument(await readFile(path.join(repoRoot, 'packages', 'dsh-grill-me', 'cordis.patch.yml'), 'utf8'));
  const toolkitPatch = YAML.parseDocument(await readFile(path.join(repoRoot, 'packages', 'dsh-agent-toolkit', 'cordis.patch.yml'), 'utf8'));
  const debatePatch = YAML.parseDocument(await readFile(path.join(repoRoot, 'packages', 'dsh-agents-debate', 'cordis.patch.yml'), 'utf8'));
  const viewPatch = YAML.parseDocument(await readFile(path.join(repoRoot, 'packages', 'dsh-better-view', 'cordis.patch.yml'), 'utf8'));
  const npmBetterSidebarExpr = "[...ctx.loader.entries()].some((e) => e.options.name === 'dsh-better-sidebar' && e.options.id !== 'better-sidebar' && !e.disabled)";
  const grillStandaloneExpr = grillPatch.contents.items[0].get('insert').items[0].get('disabled', true).value;
  const toolkitStandaloneExpr = toolkitPatch.contents.items[0].get('insert').items[0].get('disabled', true).value;
  const debateStandaloneExpr = debatePatch.contents.items[0].get('insert').items[0].get('disabled', true).value;
  const viewStandaloneExpr = viewPatch.contents.items[0].get('insert').items[0].get('disabled', true).value;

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

    const standaloneRows = [
      makeLiveEntry('better-sidebar', 'dsh-better-sidebar', npmBetterSidebarExpr),
      makeLiveEntry('grill-me', '@local/dsh-grill-me', grillStandaloneExpr),
      makeLiveEntry('agent-toolkit', '@local/dsh-agent-toolkit', toolkitStandaloneExpr),
      makeLiveEntry('agents-debate', '@local/dsh-agents-debate', debateStandaloneExpr),
      makeLiveEntry('better-view', '@local/dsh-better-view', viewStandaloneExpr),
    ];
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
      'dsh-better-sidebar',
      '@local/dsh-grill-me',
      '@local/dsh-agent-toolkit',
      '@local/dsh-agents-debate',
      '@local/dsh-better-view',
    ]) {
      const activeForPkg = liveEntries.filter(e => e.options.name === pkgName && !e.disabled);
      assert.equal(activeForPkg.length, 1, `Expected exactly 1 active entry for ${pkgName} in ${order}, got ${activeForPkg.length}`);
    }
  }
});

test('all 9 bundled local modules and 5 dist release tarballs exist and pass integrity checks', async () => {
  const suitePkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  for (const mod of SUITE_MODULES) {
    assert.equal(typeof suitePkg.dependencies[mod.packageName], 'string', `Missing dependency ${mod.packageName}`);
  }
  assert.equal(suitePkg.bundledDependencies.length, 9);
  for (const bundledName of suitePkg.bundledDependencies) {
    await access(path.join(pkgRoot, 'node_modules', ...bundledName.split('/'), 'package.json'));
  }

  const distTarballs = [
    'dsh-grill-me-0.1.2.tgz',
    'dsh-better-view-0.1.2.tgz',
    'dsh-agent-toolkit-0.1.2.tgz',
    'dsh-agents-debate-0.1.0.tgz',
    'dsh-better-experience-0.1.6.tgz',
  ];
  for (const tgz of distTarballs) {
    const full = path.join(repoRoot, 'dist', tgz);
    await access(full);
    const { stdout } = await execFileAsync('tar', ['-tzf', full]);
    assert.match(stdout, /package\/package\.json/);
    assert.match(stdout, /package\/cordis\.patch\.yml/);
    if (tgz === 'dsh-better-experience-0.1.6.tgz') {
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-plan\/package\.json/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-ssh\/package\.json/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-grill-me\/package\.json/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-agent-toolkit\/package\.json/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-agents-debate\/package\.json/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-view\/package\.json/);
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
  assert.doesNotMatch(html, /dbe-pill|dbe-card/);
  assert.match(html, /@local\/dsh-grill-me/);
  assert.match(html, /@local\/dsh-agent-toolkit/);
  assert.match(html, /@local\/dsh-agents-debate/);
  assert.match(html, /@local\/dsh-better-view/);
  assert.match(html, /dsh-better-sidebar/);
  assert.match(html, /dsh-preset-collaboration-prompt/);

  // 1. Idle SuiteComposerHub: compact [⚡ P&G | ▾] only — zero Boost / Supervise / single Plan/Grill clutter!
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
  assert.doesNotMatch(idleHubHtml, /dbe-hub-plan/);

  // 2. Active Boost + CRITICAL Supervision: automatically exposes inline status badges!
  const activeHubHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteComposerHub, {
      sessionId: 'sess-hub-1',
      useProjection: key => (key === 'boost' ? { active: true, pending: false } : { active: false, pending: false }),
      initialSuperviseState: { active: true, lastVerdict: 'CRITICAL' },
      defaultMenuOpen: true,
    }),
  );
  assert.match(activeHubHtml, /dbe-hub-boost/);
  assert.match(activeHubHtml, /dbe-hub-supervise/);
  assert.match(activeHubHtml, /data-verdict="CRITICAL"/);
  assert.match(activeHubHtml, /dbe-hub-popover/);
  assert.match(activeHubHtml, /\/boost/);
  assert.match(activeHubHtml, /<span class="dbe-hub-item-meta">CRITICAL<\/span>/);
});
