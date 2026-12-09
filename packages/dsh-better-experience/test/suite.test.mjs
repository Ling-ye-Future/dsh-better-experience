import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import z from '@deepseek-ai/schemastery';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import YAML from 'yaml';
import { AUTOMATION_ORBIT_MINI_SPEC } from '@local/dsh-better-shared/client';
import en from '../locale/en.json' with { type: 'json' };
import zh from '../locale/zh.json' with { type: 'json' };
import { SUITE_CATEGORIES, SUITE_MODULES } from '../src/catalog.js';
import {
  apply as applyHost,
  buildModuleConfigView,
  collectBooleanFields,
  inspectSuiteEntries,
  inspectSuiteEntriesAsync,
  invalidateSuiteStatusCache,
} from '../src/host.js';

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
  assert.equal(
    insertItems.some(row => row.get('name') === 'dsh-capability-panel' || row.get('id') === 'exp-capability-panel'),
    false,
    'dsh-capability-panel must not be mounted by the suite',
  );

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
    { disabled: false, options: { id: 'better-latex', name: 'dsh-better-latex', version: '0.3.1' } },
    { disabled: false, options: { id: 'local-dsh-better-ssh', name: '@local/dsh-better-ssh' } },
    { disabled: false, options: { id: 'git-scm', name: '@local/dsh-git-scm', version: '0.9.1' } },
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
    'exp-better-toolkit',
    'exp-better-tools-ctrl',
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
  const byPkg = Object.fromEntries(hybridStatus.map(m => [m.packageName, m]));
  assert.equal(byPkg['@local/dsh-better-plan'].state, 'standalone');
  assert.equal(byPkg['@local/dsh-better-toolkit'].state, 'bundled');
  assert.equal(byPkg['@local/dsh-better-tools-ctrl'].state, 'bundled');
  assert.equal(byPkg['@local/dsh-better-automation'].state, 'bundled');
  assert.equal(byPkg['@local/dsh-better-view'].state, 'bundled');
  assert.equal(byPkg['@local/dsh-better-latex'].state, 'standalone');
  assert.equal(byPkg['@local/dsh-better-latex'].version, '0.3.1');
  assert.equal(byPkg['@local/dsh-better-git'].state, 'standalone');
  assert.equal(byPkg['@local/dsh-better-git'].version, '0.9.1', 'Standalone entry.options.version should be reported when present');
  assert.equal(byPkg['@local/dsh-better-notice'].state, 'standalone');
  assert.equal(byPkg['@local/dsh-better-presets'].state, 'standalone');

  // 3. Post-insert mutual-evaluation regression check across ALL 10 workspace sub-packages:
  const standaloneSpecs = [
    'dsh-better-toolkit',
    'dsh-better-tools-ctrl',
    'dsh-better-automation',
    'dsh-better-view',
    'dsh-better-latex',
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
      '@local/dsh-better-toolkit',
      '@local/dsh-better-tools-ctrl',
      '@local/dsh-better-automation',
      '@local/dsh-better-view',
      '@local/dsh-better-latex',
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

test('catalog categories, locales, manifest optional sidebar, and workspace/dist integrity checks', async () => {
  const stageScript = await readFile(path.join(repoRoot, 'scripts', 'stage-vendors.mjs'), 'utf8');
  assert.doesNotMatch(stageScript, /[A-Za-z]:[\\/]+(?:Users|workspace|tools)[\\/]/i, 'stage-vendors.mjs must be 100% self-contained');

  const pkgDirs = (await readdir(path.join(repoRoot, 'packages'), { withFileTypes: true }))
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();
  const pluginDirs = pkgDirs.filter(d => d !== 'dsh-better-shared');
  assert.equal(pluginDirs.length, 11);
  assert.equal(pkgDirs.every(d => d.startsWith('dsh-better-')), true, `All workspace folders must use dsh-better-*: ${pkgDirs.join(', ')}`);

  // Validate 4 categories and complete zh/en locale keys across all 12 catalog modules
  assert.equal(SUITE_MODULES.length, 12);
  assert.equal(SUITE_MODULES.some(m => m.packageName === 'dsh-capability-panel'), false);
  assert.deepEqual(SUITE_CATEGORIES, ['planning', 'automation', 'workspace', 'context']);
  for (const cat of SUITE_CATEGORIES) {
    assert.equal(typeof zh.ui[`category_${cat}`], 'string');
    assert.equal(typeof en.ui[`category_${cat}`], 'string');
  }
  for (const mod of SUITE_MODULES) {
    assert.equal(SUITE_CATEGORIES.includes(mod.category), true, `Invalid category on ${mod.entryId}: ${mod.category}`);
    assert.equal(typeof zh.ui[mod.titleKey], 'string', `Missing zh title key ${mod.titleKey}`);
    assert.equal(typeof zh.ui[mod.descKey], 'string', `Missing zh desc key ${mod.descKey}`);
    assert.equal(typeof en.ui[mod.titleKey], 'string', `Missing en title key ${mod.titleKey}`);
    assert.equal(typeof en.ui[mod.descKey], 'string', `Missing en desc key ${mod.descKey}`);
  }

  const suitePkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  const rootPkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(suitePkg.version, rootPkg.version);
  assert.equal(
    suitePkg.dsh.client.inject.includes('dsh-better-sidebar'),
    false,
    'dsh-better-sidebar must be optional and NOT hard-injected in dsh.client.inject',
  );
  assert.equal(suitePkg.dependencies['dsh-capability-panel'], undefined, 'dsh-capability-panel must not be a suite dependency');
  for (const mod of SUITE_MODULES) {
    assert.equal(typeof suitePkg.dependencies[mod.packageName], 'string', `Missing dependency ${mod.packageName}`);
  }
  assert.equal(suitePkg.bundledDependencies.length, 10);
  for (const bundledName of suitePkg.bundledDependencies) {
    await access(path.join(pkgRoot, 'node_modules', ...bundledName.split('/'), 'package.json'));
  }

  const distFiles = (await readdir(path.join(repoRoot, 'dist'))).filter(f => f.endsWith('.tgz')).sort();
  for (const prefix of pluginDirs) {
    const manifest = JSON.parse(await readFile(path.join(repoRoot, 'packages', prefix, 'package.json'), 'utf8'));
    const currentArchive = `${prefix}-${manifest.version}.tgz`;
    assert.ok(distFiles.includes(currentArchive), `Expected current release archive ${currentArchive}`);
    const full = path.join(repoRoot, 'dist', currentArchive);
    const { stdout } = await execFileAsync('tar', ['-tzf', full]);
    assert.match(stdout, /package\/package\.json/);
    assert.match(stdout, /package\/cordis\.patch\.yml/);
    if (prefix === 'dsh-better-experience') {
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-view\/skills\/flow-diagram\/SKILL\.md/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-view\/skills\/flow-diagram\/resources\/workflow_template\.html/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-view\/lib\/client\.flow\.js/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-plan\/lib\/client\.flow\.js/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-latex\/lib\/client-workbench\.js/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-latex\/lib\/client-editor\.js/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-latex\/lib\/client-pdf\.js/);
      assert.doesNotMatch(stdout, /package\/node_modules\/@local\/dsh-better-latex\/lib\/pdf\.worker\.js/);
      assert.match(stdout, /package\/node_modules\/@local\/dsh-better-latex\/lib\/THIRD-PARTY-NOTICES\.txt/);
      for (const sub of [
        'dsh-better-view',
        'dsh-better-latex',
        'dsh-better-plan',
        'dsh-better-ssh',
        'dsh-better-git',
        'dsh-better-notice',
        'dsh-better-presets',
        'dsh-better-toolkit',
        'dsh-better-tools-ctrl',
        'dsh-better-automation',
      ]) {
        assert.match(stdout, new RegExp(`package/node_modules/@local/${sub}/package\\.json`));
      }
    }
  }
});

test('host /better-experience/api/status reports showSettingsOverview, showComposerHub, and standalone version metadata', async () => {
  let statusHandler = null;
  let showOverview = false;
  let showHub = false;
  const mockCtx = {
    loader: {
      entries: () => [
        { disabled: false, options: { id: 'custom-plan', name: '@local/dsh-better-plan' }, manifest: { version: '0.8.8' } },
      ],
    },
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      register(route) {
        if (route.path === '/better-experience/api/status') statusHandler = route.handler;
        return () => {};
      },
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };

  applyHost(mockCtx, {
    showSettingsOverview: { get: () => showOverview },
    showComposerHub: { get: () => showHub },
  });
  assert.equal(typeof statusHandler, 'function');

  let code = 200;
  let body = '';
  await statusHandler(
    { method: 'GET', headers: {} },
    { writeHead(s) { code = s; }, end(str) { body = str ?? ''; } },
  );
  assert.equal(code, 200);
  const parsed = JSON.parse(body);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.config, { showSettingsOverview: false, showComposerHub: false });
  const planMod = parsed.modules.find(m => m.packageName === '@local/dsh-better-plan');
  assert.equal(planMod.state, 'standalone');
  assert.equal(planMod.version, '0.8.8');
});

test('host /better-experience/api/module-config exposes only boolean fields and refuses everything else', async () => {
  const schema = z.object({
    enableGrill: z.boolean().default(true).volatile().description('Enable grill'),
    count: z.number().default(3).volatile(),
    map: z.dict(z.boolean()).default({}).volatile(),
  });

  // Unit level: the walker selects boolean leaves only and skips dict keys.
  const fields = collectBooleanFields(schema.toJSON(), { enableGrill: false, count: 3, map: {} });
  assert.deepEqual(fields.map(f => f.key), ['enableGrill']);
  assert.equal(fields[0].value, false);

  // Disabled and unknown entries never expose a writable surface.
  const view = buildModuleConfigView(
    [
      { entryId: 'exp-better-plan', state: 'bundled', activeEntryId: 'exp-better-plan' },
      { entryId: 'exp-better-git', state: 'disabled', activeEntryId: null },
      { entryId: 'exp-absent', state: 'bundled', activeEntryId: 'exp-absent' },
    ],
    [{ ns: 'exp-better-plan', schema: schema.toJSON(), value: { enableGrill: true }, revision: 4 }],
  );
  assert.equal(view.available, true);
  assert.equal(view.modules[0].writable, true);
  assert.equal(view.modules[0].revision, 4);
  assert.equal(view.modules[1].writable, false);
  assert.deepEqual(view.modules[1].fields, []);
  assert.equal(view.modules[2].writable, false);

  // Route level: writes are restricted to the schema's own boolean leaves.
  let configHandler = null;
  let written = null;
  let conflictNext = false;
  let currentValue = { enableGrill: true };
  let revision = 4;
  const mockCtx = {
    loader: {
      entries: () => [
        { disabled: false, options: { id: 'exp-better-plan', name: '@local/dsh-better-plan' }, manifest: { version: '0.3.1' } },
      ],
    },
    connection: { admit: () => ({ peer: {} }) },
    settings: {
      describe: () => [{
        ns: 'exp-better-plan',
        schema: schema.toJSON(),
        value: currentValue,
        revision,
        applies: 'live',
      }],
      async update(ns, patch, expected) {
        if (conflictNext) {
          const err = new Error('settings namespace changed since it was read');
          err.code = 'SETTINGS_CONFLICT';
          throw err;
        }
        written = { ns, patch, expected };
        currentValue = { ...currentValue, ...patch };
        revision += 1;
      },
    },
    webServer: {
      register(route) {
        if (route.path === '/better-experience/api/module-config') configHandler = route.handler;
        return () => {};
      },
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };

  applyHost(mockCtx, {});
  assert.equal(typeof configHandler, 'function');

  const call = async (method, body) => {
    let code = 200;
    let text = '';
    await configHandler(
      {
        method,
        headers: {},
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) yield Buffer.from(JSON.stringify(body));
        },
      },
      { writeHead(status) { code = status; }, end(payload) { text = payload ?? ''; } },
    );
    return { code, data: JSON.parse(text) };
  };

  const read = await call('GET');
  assert.equal(read.code, 200);
  assert.equal(read.data.available, true);
  assert.deepEqual(read.data.modules[0].fields.map(f => f.key), ['enableGrill']);

  const write = await call('POST', { entryId: 'exp-better-plan', key: 'enableGrill', value: false });
  assert.equal(write.code, 200);
  assert.deepEqual(written, { ns: 'exp-better-plan', patch: { enableGrill: false }, expected: 4 });
  assert.equal(write.data.modules[0].fields[0].value, false);

  // A non-boolean field, an unknown module, and a malformed body are all refused.
  const notBoolean = await call('POST', { entryId: 'exp-better-plan', key: 'count', value: true });
  assert.equal(notBoolean.code, 400);
  assert.equal(notBoolean.data.error, 'field-not-writable');

  const unknownModule = await call('POST', { entryId: 'exp-absent', key: 'enableGrill', value: true });
  assert.equal(unknownModule.code, 404);
  assert.equal(unknownModule.data.error, 'module-not-configurable');

  const malformed = await call('POST', { entryId: 'exp-better-plan', key: 'enableGrill', value: 'yes' });
  assert.equal(malformed.code, 400);
  assert.equal(malformed.data.error, 'invalid-request');

  // A concurrent edit surfaces as a conflict rather than an overwrite.
  conflictNext = true;
  const conflict = await call('POST', { entryId: 'exp-better-plan', key: 'enableGrill', value: true });
  assert.equal(conflict.code, 409);
  assert.equal(conflict.data.error, 'settings-conflict');
});

test('Phase 1: inspectSuiteEntriesAsync caches async manifest reads with TTL and invalidates on entry change or explicit invalidation', async () => {
  invalidateSuiteStatusCache();
  let readCalls = 0;
  const fakeReadFile = async (manifestPath) => {
    readCalls += 1;
    if (String(manifestPath).includes('dsh-better-plan')) {
      return JSON.stringify({ version: '9.1.0' });
    }
    return JSON.stringify({ version: '1.2.3' });
  };

  const entries = [
    { disabled: false, options: { id: 'exp-better-plan', name: '@local/dsh-better-plan' } },
  ];

  const first = await inspectSuiteEntriesAsync(entries, { readFileFn: fakeReadFile, now: 1000, ttlMs: 15_000 });
  const readsAfterFirst = readCalls;
  assert.ok(readsAfterFirst > 0, 'First async status probe reads package manifests');
  assert.equal(first.find(m => m.packageName === '@local/dsh-better-plan')?.version, '9.1.0');

  // Second call within TTL with identical entries hits cache with ZERO additional fs reads
  const second = await inspectSuiteEntriesAsync(entries, { readFileFn: fakeReadFile, now: 5000, ttlMs: 15_000 });
  assert.equal(readCalls, readsAfterFirst, 'Cached status probe must perform zero additional readFile calls');
  assert.equal(second, first);

  // Entry mutation (plugin toggled disabled) invalidates snapshot cache immediately
  const toggledEntries = [
    { disabled: true, options: { id: 'exp-better-plan', name: '@local/dsh-better-plan' } },
  ];
  const third = await inspectSuiteEntriesAsync(toggledEntries, { readFileFn: fakeReadFile, now: 6000, ttlMs: 15_000 });
  assert.equal(third.find(m => m.packageName === '@local/dsh-better-plan')?.state, 'disabled');

  // Explicit invalidation forces fresh async reads
  invalidateSuiteStatusCache();
  const beforeInvalidated = readCalls;
  await inspectSuiteEntriesAsync(entries, { readFileFn: fakeReadFile, now: 7000, ttlMs: 15_000 });
  assert.ok(readCalls > beforeInvalidated, 'invalidateSuiteStatusCache must force fresh manifest reads');
  invalidateSuiteStatusCache();
});

test('built suite client bundle renders grouped settings, loading/error/disabled states, localized opener, and minimalist SuiteComposerHub', async () => {
  const [clientCode, settingsCode, cssText, latexManifest, planManifest, toolsCtrlManifest] = await Promise.all([
    readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'lib', 'client.settings.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'suite.css'), 'utf8'),
    readFile(path.join(repoRoot, 'packages', 'dsh-better-latex', 'package.json'), 'utf8'),
    readFile(path.join(repoRoot, 'packages', 'dsh-better-plan', 'package.json'), 'utf8'),
    readFile(path.join(repoRoot, 'packages', 'dsh-better-tools-ctrl', 'package.json'), 'utf8'),
  ]);
  const { name: latexName, version: latexVersion } = JSON.parse(latexManifest);
  const { name: planName, version: planVersion } = JSON.parse(planManifest);
  const { name: toolsCtrlName, version: toolsCtrlVersion } = JSON.parse(toolsCtrlManifest);
  assert.doesNotMatch(cssText, /#7c3aed|#2563eb|#d97706|#16a34a|#1f2328/, 'suite.css must not use flashy tinted or mismatched hardcoded hexes');

  let captured;
  const eventsDispatched = [];
  const sandbox = {
    window: {
      __ModuleLoader__: { load(spec) { captured = spec; } },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent(ev) { eventsDispatched.push(ev); },
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    AbortController,
    AbortSignal,
    URL,
    console,
  };
  vm.runInNewContext(clientCode, sandbox);
  assert.equal(captured.id, '@local/dsh-better-experience');

  const clientFactory = captured.factory;
  const requireClient = (modName) => {
    if (modName === 'react') return React;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  };
  const chunkRequests = [];
  let loadedSettingsChunk;
  const loadSettingsSync = (specifier) => {
    if (specifier !== './client.settings.js') return undefined;
    if (!loadedSettingsChunk) {
      let settingsSpec;
      const prevLoad = sandbox.window.__ModuleLoader__.load;
      sandbox.window.__ModuleLoader__.load = (spec) => { settingsSpec = spec; };
      try {
        vm.runInNewContext(settingsCode, sandbox);
      } finally {
        sandbox.window.__ModuleLoader__.load = prevLoad;
      }
      loadedSettingsChunk = settingsSpec.factory(requireClient);
    }
    return loadedSettingsChunk;
  };
  requireClient.async = Object.assign(async (specifier) => {
    if (specifier === './client.settings.js') return loadSettingsSync(specifier);
    chunkRequests.push(specifier);
    assert.equal(specifier, './client.math.js');
    const mathCode = await readFile(path.join(pkgRoot, 'lib', 'client.math.js'), 'utf8');
    vm.runInNewContext(mathCode, sandbox);
    assert.equal(captured.id, '@local/dsh-better-experience');
    assert.equal(captured.chunk, 'client.math.js');
    return captured.factory(requireClient);
  }, { getSync: loadSettingsSync });
  const exportsObj = clientFactory(requireClient);
  assert.deepEqual(chunkRequests, [], 'The client factory must not eagerly load preview chunks');

  // 1. Initial loading state (no optimistic 12/12 flash!)
  exportsObj.resetSuiteStatusStore();
  const loadingHtml = renderToStaticMarkup(React.createElement(exportsObj.SuiteSettingsSection, {}));
  assert.doesNotMatch(loadingHtml, /12\/12/);
  assert.match(loadingHtml, /正在读取模块状态/);

  // 2. Honest error banner with retry button when fetch fails
  const errorHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, { initialError: 'HTTP 503' }),
  );
  assert.doesNotMatch(errorHtml, /12\/12/);
  assert.match(errorHtml, /role="alert"/);
  assert.match(errorHtml, /HTTP 503/);
  assert.match(errorHtml, />重试</);

  // 3. showSettingsOverview: false hides the module list
  const hiddenOverviewHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      initialModules: SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
      initialConfig: { showSettingsOverview: false },
    }),
  );
  assert.match(hiddenOverviewHtml, /data-overview-disabled="true"/);
  assert.doesNotMatch(hiddenOverviewHtml, /12\/12/);
  assert.doesNotMatch(hiddenOverviewHtml, /dbe-group/);

  // 4. Grouped 4-category rendering with inline descriptions, workspace version injection, and sidebarMissing tag
  const modulesWithDisabledSidebar = SUITE_MODULES.map(m => ({
    ...m,
    state: m.packageName === 'dsh-better-sidebar' ? 'disabled' : 'bundled',
  }));
  const zhHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      initialModules: modulesWithDisabledSidebar,
    }),
  );
  assert.match(zhHtml, /11\/12 已生效/);
  assert.match(zhHtml, />规划与澄清</);
  assert.match(zhHtml, />自动化与工具</);
  assert.match(zhHtml, />文档与工作区</);
  assert.match(zhHtml, />上下文与通知</);
  assert.ok(zhHtml.includes(`${planName}@${planVersion}`), 'Suite overview shows the current Plan (with Grill) version');
  assert.ok(zhHtml.includes(`${latexName}@${latexVersion}`), 'Suite overview shows the current LaTeX version');
  assert.ok(zhHtml.includes(`${toolsCtrlName}@${toolsCtrlVersion}`), 'Suite overview shows the current Tools Ctrl version');
  assert.match(zhHtml, /dbe-row-desc/);
  assert.match(zhHtml, /需 Better Sidebar/);
  assert.doesNotMatch(zhHtml, /class="dbe-row"[^>]*title=/);

  // 4b. Every module renders as a collapsed card that carries its status colour.
  assert.equal((zhHtml.match(/class="dbe-card"/g) ?? []).length, 12);
  assert.equal((zhHtml.match(/aria-expanded="false"/g) ?? []).length, 12);
  assert.match(zhHtml, /class="dbe-chevron" data-open="false"/);
  assert.match(zhHtml, /class="dsh-sdot" data-tone="pass"/);
  // A disabled module keeps the neutral (colourless) status dot.
  assert.match(zhHtml, /data-module="exp-better-sidebar" data-open="false" data-state="disabled"/);

  // 4c. Collapsed bodies stay in the DOM but hidden, so expanding needs no refetch
  // of the module list and the aria-controls target always resolves.
  assert.equal((zhHtml.match(/class="dbe-card-body"[^>]*hidden=""/g) ?? []).length, 12);
  assert.match(zhHtml, /aria-controls="dbe-body-exp-better-tools-ctrl"/);
  assert.match(zhHtml, /id="dbe-body-exp-better-tools-ctrl"/);

  // 4e. Every boolean field a bundled module exposes has a localized label, so no
  // card falls back to the raw schema key. dsh-better-sidebar declares no schema
  // descriptions, which is exactly the case that used to leak English keys.
  const sidebarBooleanKeys = [
    'autoOpenSubagent', 'autoOpenJobs', 'tasksAutoFoldSettled', 'tasksAutoFoldBranches',
    'tasksAutoFoldIdle', 'jobsAutoCollapse', 'mobileNoAutoOpen', 'mobileDefaultTree',
    'agentOpenTools', 'editorExplorer', 'editorGitGutter', 'htmlViewerNoSandbox',
    'htmlViewerDefaultUnsafe', 'guideTakeover',
  ];
  for (const key of sidebarBooleanKeys) {
    assert.ok(zh.ui[`field.${key}`], `zh locale must label sidebar field ${key}`);
    assert.ok(en.ui[`field.${key}`], `en locale must label sidebar field ${key}`);
  }

  // 4d. An expanded card renders its body: a disabled module reports why, and the
  // Tools Ctrl card asks for its panel service instead of duplicating the controls.
  const expandedDisabledHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      initialModules: modulesWithDisabledSidebar,
      initialExpanded: { 'exp-better-sidebar': true, 'exp-better-tools-ctrl': true },
    }),
  );
  assert.match(expandedDisabledHtml, /data-module="exp-better-sidebar" data-open="true"/);
  assert.match(expandedDisabledHtml, /id="dbe-body-exp-better-sidebar"><p class="dbe-body-note">未启用/);
  assert.match(
    expandedDisabledHtml,
    /id="dbe-body-exp-better-tools-ctrl"><p class="dbe-body-note">Better Tools Ctrl 尚未就绪/,
  );

  // English localization without t('refresh') === zh.ui.refresh hack
  const enHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      t: k => en.ui[k] ?? k,
      initialModules: modulesWithDisabledSidebar,
    }),
  );
  assert.match(enHtml, /11\/12 active/);
  assert.match(enHtml, />Planning &amp; Clarification</);
  assert.match(enHtml, />Automation &amp; Toolkit</);
  assert.match(enHtml, />Documents &amp; Workspace</);
  assert.match(enHtml, />Context &amp; Notifications</);
  assert.match(enHtml, /Requires Better Sidebar/);
  assert.match(enHtml, /Antigravity-style \/grill-me interviewing/);

  // 5. Localized buildWorkbenchOpener error strings (zh & en) + subTab navigation
  const missingSbZh = exportsObj.buildWorkbenchOpener({}, 's1', { current: null }, k => zh.ui[k]);
  assert.equal(missingSbZh(), '未检测到可用的侧边栏服务 (dsh-better-sidebar)');
  const missingSbEn = exportsObj.buildWorkbenchOpener({}, 's1', { current: null }, k => en.ui[k]);
  assert.equal(missingSbEn(), 'Better Sidebar service (dsh-better-sidebar) is not available');

  const disabledTabZh = exportsObj.buildWorkbenchOpener(
    {},
    's1',
    { current: { isTabEnabled: () => false } },
    k => zh.ui[k],
  );
  assert.equal(disabledTabZh(), '侧边栏“更好的自动化”标签页已在设置中停用');
  const disabledTabEn = exportsObj.buildWorkbenchOpener(
    {},
    's1',
    { current: { isTabEnabled: () => false } },
    k => en.ui[k],
  );
  assert.equal(disabledTabEn(), 'The "Better Automation" sidebar tab is disabled in settings');

  // 6. Idle & active SuiteComposerHub + live showComposerHub sync
  const idleHubHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteComposerHub, {
      sessionId: 'sess-hub-1',
      useProjection: () => ({ active: false, pending: false }),
    }),
  );
  assert.match(idleHubHtml, /dbe-hub-combo/);
  assert.match(idleHubHtml, /dbe-hub-more/);
  assert.match(idleHubHtml, /aria-haspopup="menu"/);
  assert.doesNotMatch(idleHubHtml, /dbe-hub-boost/);
  assert.doesNotMatch(idleHubHtml, /dbe-hub-supervise/);

  const openedTabs = [];
  const rpcExecCalls = [];
  let registeredHubSlot = null;
  let registeredSettingsSlot = null;
  let delayedInjectCb = null;
  exportsObj.apply({
    effect(fn) { fn(); },
    locale: {
      register() { return () => {}; },
      bind: () => (k => k),
    },
    sessions: {
      subagentAddress: id => (id === 'sub-child-1' ? { rootId: 'sess-hub-open' } : undefined),
    },
    remote: {
      commands: {
        async execute(...args) {
          if (args.length !== 3 && args.length !== 4) {
            throw new Error(`Expected 3 or 4 args, got ${args.length}`);
          }
          if (args.length === 4 && args[3] !== undefined) {
            AbortSignal.any([new AbortController().signal, args[3]]);
          }
          rpcExecCalls.push(args.slice(0, 3));
          return { ok: true, value: { commandId: 'c1', result: { kind: 'success' } } };
        },
      },
    },
    slots: {
      inject(_name, cb) { cb(); },
      register(meta, comp) {
        if (meta.name === 'conversation.input.right') registeredHubSlot = { meta, comp };
        if (meta.name === 'settings.section') registeredSettingsSlot = { meta, comp };
      },
    },
    inject(deps, cb) {
      if (deps.includes('betterSidebar')) delayedInjectCb = cb;
    },
  });
  assert.equal(registeredHubSlot?.comp, exportsObj.SuiteComposerHub);
  assert.equal(registeredSettingsSlot?.meta.id, 'better-experience');
  assert.equal(registeredSettingsSlot.comp().type, exportsObj.SuiteSettingsSection);
  assert.equal(sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__, true);

  // Verify positional DSH 0.2.2-rc.5 remote.commands.execute & subagent filtering in SuiteComposerHub slot inject
  const subProps = registeredHubSlot.meta.inject('sub-child-1');
  assert.equal(subProps.sessionId, '');
  assert.equal(subProps.executeCommand, undefined);
  assert.equal(renderToStaticMarkup(React.createElement(exportsObj.SuiteComposerHub, subProps)), '');

  // Simulate betterSidebar mounting AFTER SuiteComposerHub's slot inject already ran
  const injectedProps = registeredHubSlot.meta.inject('sess-hub-open');
  assert.equal(typeof injectedProps.executeCommand, 'function');
  assert.equal(await injectedProps.executeCommand('/grill-me'), null);
  assert.deepEqual(JSON.parse(JSON.stringify(rpcExecCalls)), [['sess-hub-open', '/grill-me', []]]);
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
  assert.equal(injectedProps.openDebateWorkbench({ subTab: 'supervise' }), null);
  assert.deepEqual(
    JSON.parse(JSON.stringify(openedTabs)),
    [
      [{ type: 'agents-debate:workbench' }, { sessionId: 'sess-hub-open' }],
      [{ type: 'agents-debate:workbench', subTab: 'supervise' }, { sessionId: 'sess-hub-open' }],
    ],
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
  assert.equal(activeHubHtml.includes(AUTOMATION_ORBIT_MINI_SPEC.orbitPath), true);
  assert.doesNotMatch(activeHubHtml, /M2\.8 4\.3 5 2\.4/);
  assert.match(activeHubHtml, /dbe-hub-supervise/);
  assert.match(activeHubHtml, /data-verdict="CRITICAL"/);
  assert.match(activeHubHtml, /dsh-sdot/);
  assert.match(activeHubHtml, /role="menuitemcheckbox"/);
  assert.match(activeHubHtml, /dbe-hub-popover/);
  assert.match(activeHubHtml, />会话模式</);
  assert.match(activeHubHtml, /独立执行督导/);
  assert.match(activeHubHtml, />查看审计详情 →</);
  assert.match(activeHubHtml, />打开更好的自动化</);
  assert.doesNotMatch(activeHubHtml, /打开科研群聊/);
  assert.match(activeHubHtml, /\/boost/);
  assert.match(activeHubHtml, /<span class="dbe-hub-item-meta">CRITICAL<\/span>/);

  // Verify live refreshSuiteStatus toggles window.__DSH_EXPERIENCE_COMPOSER_HUB__ reactively
  let fetchCount = 0;
  sandbox.fetch = async () => {
    fetchCount += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          config: { showSettingsOverview: true, showComposerHub: false },
          modules: SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
        };
      },
    };
  };
  await exportsObj.refreshSuiteStatus();
  assert.equal(sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__, false);
  const yieldedHubHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteComposerHub, {
      sessionId: 'sess-hub-1',
      useProjection: () => ({ active: true, pending: false }),
    }),
  );
  assert.equal(yieldedHubHtml, '');

  // Phase 1: Background focus refresh respects 500ms cooldown and emits zero store updates when unchanged
  let notifications = 0;
  const unsubStore = exportsObj.subscribeSuiteStore(() => { notifications += 1; });
  try {
    const beforeCooldown = fetchCount;
    await exportsObj.refreshSuiteStatus(null, { background: true });
    assert.equal(fetchCount, beforeCooldown, 'Background refresh within 500ms cooldown must skip duplicate fetch');
    assert.equal(notifications, 0, 'Skipped cooldown refresh must emit zero notifications');

    // Force a background refresh returning identical payload -> still emits zero loading:true or store updates!
    await exportsObj.refreshSuiteStatus(null, { background: true, force: true });
    assert.equal(fetchCount, beforeCooldown + 1);
    assert.equal(notifications, 0, 'Unchanged background refresh must emit zero React re-renders');
  } finally {
    unsubStore();
  }

  assert.deepEqual(chunkRequests, [], 'Settings and Composer must not eagerly load preview chunks');
  await assert.rejects(exportsObj.loadSharedPreviewChunkV1('unknown'), /Unknown shared preview chunk/);
  const [firstMath, concurrentMath] = await Promise.all([
    exportsObj.loadSharedPreviewChunkV1('math'),
    exportsObj.loadSharedPreviewChunkV1('math'),
  ]);
  assert.equal(typeof firstMath.rehypeKatex, 'function');
  assert.match(firstMath.mathCss, /\.dbp-preview, \.dbv-preview, \.dbl-hover-math\{/);
  assert.equal(concurrentMath, firstMath);
  assert.equal(await exportsObj.loadSharedPreviewChunkV1('math'), firstMath);
  assert.deepEqual(chunkRequests, ['./client.math.js']);
});

test('Phase 1 fixes: status ?force=1 bypasses cache, setModuleBoolean does not poison configError, refreshModuleConfig recovers from configError, and settings card renders retry button', async () => {
  // 1. Host /better-experience/api/status honors ?force=1 (GET) and body.force (POST)
  invalidateSuiteStatusCache();
  let statusHandler = null;
  const mockCtx = {
    loader: {
      entries: () => [
        { disabled: false, options: { id: 'exp-better-plan', name: '@local/dsh-better-plan' } },
      ],
    },
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      register(route) {
        if (route.path === '/better-experience/api/status') statusHandler = route.handler;
        return () => {};
      },
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };
  applyHost(mockCtx, {});
  assert.equal(typeof statusHandler, 'function');

  // Prime cache with a synthetic cached entry via inspectSuiteEntriesAsync
  const entries = [...mockCtx.loader.entries()];
  const primed = await inspectSuiteEntriesAsync(entries, {
    readFileFn: async () => JSON.stringify({ version: '0.0.1-stale' }),
    now: Date.now(),
    ttlMs: 60_000,
  });
  assert.equal(primed.find(m => m.packageName === '@local/dsh-better-plan')?.version, '0.0.1-stale');

  // Normal GET hits cache
  let resBody = '';
  await statusHandler(
    { method: 'GET', url: '/better-experience/api/status', headers: {} },
    { writeHead() {}, end(s) { resBody = s ?? ''; } },
  );
  assert.equal(
    JSON.parse(resBody).modules.find(m => m.packageName === '@local/dsh-better-plan')?.version,
    '0.0.1-stale',
  );

  // GET with ?force=1 bypasses cache and reads real workspace version
  resBody = '';
  await statusHandler(
    { method: 'GET', url: '/better-experience/api/status?force=1', headers: {} },
    { writeHead() {}, end(s) { resBody = s ?? ''; } },
  );
  assert.notEqual(
    JSON.parse(resBody).modules.find(m => m.packageName === '@local/dsh-better-plan')?.version,
    '0.0.1-stale',
  );

  // Re-prime stale cache, then verify POST { force: true } bypasses cache
  await inspectSuiteEntriesAsync(entries, {
    readFileFn: async () => JSON.stringify({ version: '0.0.2-stale' }),
    now: Date.now(),
    ttlMs: 60_000,
  });
  resBody = '';
  await statusHandler(
    {
      method: 'POST',
      url: '/better-experience/api/status',
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ force: true }));
      },
    },
    { writeHead() {}, end(s) { resBody = s ?? ''; } },
  );
  assert.notEqual(
    JSON.parse(resBody).modules.find(m => m.packageName === '@local/dsh-better-plan')?.version,
    '0.0.2-stale',
  );
  invalidateSuiteStatusCache();

  // 2. Client store + UI fixes in built bundle
  const [clientCode, settingsCode] = await Promise.all([
    readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'lib', 'client.settings.js'), 'utf8'),
  ]);
  let captured;
  const fetchCalls = [];
  let nextFetchImpl = async () => ({ ok: true, status: 200, async json() { return { ok: true }; } });
  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1:4321/' },
      __ModuleLoader__: { load(spec) { captured = spec; } },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), method: init?.method || 'GET' });
      return nextFetchImpl(url, init);
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    AbortController,
    AbortSignal,
    URL,
    console,
  };
  vm.runInNewContext(clientCode, sandbox);
  let loadedSettings;
  const req2 = Object.assign((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  }, {
    async: Object.assign(async spec => loadSettings2(spec), { getSync: spec => loadSettings2(spec) }),
  });
  function loadSettings2(spec) {
    if (spec !== './client.settings.js') return undefined;
    if (!loadedSettings) {
      let s;
      const prev = sandbox.window.__ModuleLoader__.load;
      sandbox.window.__ModuleLoader__.load = (x) => { s = x; };
      try { vm.runInNewContext(settingsCode, sandbox); } finally { sandbox.window.__ModuleLoader__.load = prev; }
      loadedSettings = s.factory(req2);
    }
    return loadedSettings;
  }
  const exportsObj = captured.factory(req2);

  exportsObj.resetSuiteStatusStore();

  // 2a. refreshSuiteStatus(ctx, { force: true }) appends ?force=1
  nextFetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        config: { showSettingsOverview: true, showComposerHub: true },
        modules: SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
      };
    },
  });
  await exportsObj.refreshSuiteStatus(null, { force: false });
  assert.match(fetchCalls[fetchCalls.length - 1].url, /\/better-experience\/api\/status$/);
  await exportsObj.refreshSuiteStatus(null, { force: true });
  assert.match(fetchCalls[fetchCalls.length - 1].url, /\/better-experience\/api\/status\?force=1$/);

  // 2b. Load module config successfully, then simulate a non-conflict write error in setModuleBoolean
  nextFetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        available: true,
        modules: [
          {
            entryId: 'exp-better-plan',
            ns: 'exp-better-plan',
            revision: 1,
            writable: true,
            fields: [{ key: 'enableGrill', path: ['enableGrill'], description: 'Enable grill', value: true }],
          },
          {
            entryId: 'exp-better-git',
            ns: 'exp-better-git',
            revision: 1,
            writable: true,
            fields: [{ key: 'privacyCheckBeforeCommit', path: ['privacyCheckBeforeCommit'], description: 'Privacy', value: true }],
          },
        ],
      };
    },
  });
  await exportsObj.refreshModuleConfig(null);

  nextFetchImpl = async () => ({
    ok: false,
    status: 500,
    async json() { return { ok: false, error: 'disk-write-failed' }; },
  });
  const writeErr = await exportsObj.setModuleBoolean(null, {
    entryId: 'exp-better-plan',
    key: 'enableGrill',
    value: false,
  });
  assert.equal(writeErr.ok, false);
  assert.equal(writeErr.reason, 'error');
  assert.match(writeErr.message, /disk-write-failed/);

  // Other card MUST still render its switches (global configError must NOT be poisoned!)
  const afterWriteErrHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      initialModules: SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
      initialExpanded: { 'exp-better-git': true },
    }),
  );
  assert.match(afterWriteErrHtml, /role="switch"/);
  assert.doesNotMatch(afterWriteErrHtml, /无法读取该模块的可调节项/);

  // 2c. When refreshModuleConfig itself fails, expanded card shows Retry button, and subsequent refreshModuleConfig(ctx) WITHOUT force recovers
  nextFetchImpl = async () => ({
    ok: false,
    status: 503,
    async json() { return { ok: false, error: 'settings-offline' }; },
  });
  await exportsObj.refreshModuleConfig(null, { force: true });
  const configErrCardHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      initialModules: SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
      initialExpanded: { 'exp-better-plan': true },
    }),
  );
  assert.match(configErrCardHtml, /无法读取该模块的可调节项/);
  assert.match(configErrCardHtml, /class="dbe-retry-btn"/);
  assert.match(configErrCardHtml, />重试</);

  const callsBeforeRecover = fetchCalls.length;
  nextFetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        available: true,
        modules: [
          {
            entryId: 'exp-better-plan',
            ns: 'exp-better-plan',
            revision: 2,
            writable: true,
            fields: [{ key: 'enableGrill', path: ['enableGrill'], description: 'Enable grill', value: true }],
          },
        ],
      };
    },
  });
  await exportsObj.refreshModuleConfig(null);
  assert.equal(fetchCalls.length, callsBeforeRecover + 1, 'refreshModuleConfig must re-fetch when configError is truthy even without force:true');
  const recoveredHtml = renderToStaticMarkup(
    React.createElement(exportsObj.SuiteSettingsSection, {
      initialModules: SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
      initialExpanded: { 'exp-better-plan': true },
    }),
  );
  assert.match(recoveredHtml, /role="switch"/);
  assert.doesNotMatch(recoveredHtml, /无法读取该模块的可调节项/);

  // 2d. SuiteComposerHub imports refreshSuiteStatus (no ReferenceError in source/bundle)
  const hubSource = await readFile(path.join(pkgRoot, 'src', 'SuiteComposerHub.jsx'), 'utf8');
  assert.match(hubSource, /import\s*\{[^}]*\brefreshSuiteStatus\b[^}]*\}\s*from\s*'\.\/suite-status-store\.js'/);
});
