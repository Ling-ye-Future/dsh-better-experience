import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  API_PREFIX,
  CapabilityEnforcer,
  createControlRouteHandler,
  registerControlRoutes,
  RulesStore,
} from '../lib/index.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadClientBundle(extraSandbox = {}) {
  const clientCode = readFileSync(join(pkgRoot, 'lib', 'client.js'), 'utf8');
  const panelCode = readFileSync(join(pkgRoot, 'lib', 'client.panel.js'), 'utf8');
  let captured;
  let capturedPanel;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          if (spec.chunk === 'client.panel.js') {
            capturedPanel = spec;
          } else {
            captured = spec;
          }
        },
      },
      location: { href: 'http://127.0.0.1:3000/' },
    },
    URL,
    URLSearchParams,
    console,
    ...extraSandbox,
  };
  let loadedPanelExports;
  const requireClient = Object.assign((modName) => {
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
    async: Object.assign(
      async (spec) => loadChunkSync(spec),
      { getSync: (spec) => loadChunkSync(spec) },
    ),
  });
  function loadChunkSync(spec) {
    if (spec === './client.panel.js') {
      if (!loadedPanelExports) {
        vm.runInNewContext(panelCode, sandbox);
        loadedPanelExports = capturedPanel.factory(requireClient);
      }
      return loadedPanelExports;
    }
    return undefined;
  }
  vm.runInNewContext(clientCode, sandbox);
  assert.equal(captured.id, '@local/dsh-better-tools-ctrl');
  return { exports: captured.factory(requireClient), sandbox };
}

function createRawMockRequest(method, subPath, rawPayload = '', headers = {}) {
  const buf = rawPayload ? Buffer.from(rawPayload, 'utf8') : null;
  let paused = false;
  return {
    method,
    url: `${API_PREFIX}${subPath}`,
    headers: { host: '127.0.0.1:3000', ...headers },
    get paused() {
      return paused;
    },
    pause() {
      paused = true;
    },
    async *[Symbol.asyncIterator]() {
      if (buf) {
        yield buf;
      }
    },
  };
}

function createMockRequest(method, subPath, body, headers = {}) {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  return createRawMockRequest(method, subPath, payload, headers);
}

async function invoke(handler, req) {
  let status = 200;
  let raw = '';
  await handler(req, {
    writeHead(code) {
      status = code;
    },
    end(text) {
      raw = text ?? '';
    },
  });
  return { status, body: raw ? JSON.parse(raw) : null };
}

test('HTTP API routes enforce checkAdmission and serve state/rule/batch/workspace/export/import endpoints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-routes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new RulesStore(join(dir, 'rules.json'));
  const host = {
    get(name) {
      if (name === 'tools') {
        return {
          schemas: () => [
            { name: 'read_file', description: 'Read file' },
            { name: 'mcp__docs__search', description: 'Search docs' },
          ],
        };
      }
      if (name === 'skills') {
        return { list: async () => [{ name: 'reviewer', description: 'Code review' }] };
      }
      return undefined;
    },
    on: () => () => { /* noop */ },
    effect: () => { /* noop */ },
  };

  let admissionResult = { peer: { id: 'local' } };
  const enforcer = new CapabilityEnforcer(host, store);
  const handler = createControlRouteHandler(store, enforcer, () => ({
    admit: () => admissionResult,
  }));

  // 1. Rejected by connection admission
  admissionResult = { rejection: 401 };
  const unauth = await invoke(handler, createMockRequest('GET', '/state?scope=global'));
  assert.equal(unauth.status, 401);

  // 2. Missing connection fails closed with 503
  const closedHandler = createControlRouteHandler(store, enforcer, () => undefined);
  const failClosed = await invoke(closedHandler, createMockRequest('GET', '/state?scope=global'));
  assert.equal(failClosed.status, 503);

  // 3. Admitted requests succeed across endpoints
  admissionResult = { peer: { id: 'local' } };
  const putRes = await invoke(
    handler,
    createMockRequest('PUT', '/rule', {
      scope: 'global',
      kind: 'tool',
      name: 'read_file',
      state: 'deny',
    }),
  );
  assert.equal(putRes.status, 200);

  const stateRes = await invoke(handler, createMockRequest('GET', '/state?scope=global'));
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.counts.tools.enabled, 0);
  assert.equal(stateRes.body.counts.tools.total, 1);
  assert.equal(stateRes.body.mcpServers.length, 1);
  assert.equal(stateRes.body.skills.length, 1);

  const wsAdd = await invoke(handler, createMockRequest('POST', '/workspaces', { path: '/workspace/demo' }));
  assert.equal(wsAdd.status, 200);
  assert.equal(wsAdd.body.key, '/workspace/demo');

  const exp = await invoke(handler, createMockRequest('GET', '/export'));
  assert.equal(exp.status, 200);
  assert.equal(exp.body.global.tools.read_file, 'deny');

  const imp = await invoke(handler, createMockRequest('POST', '/import', {
    version: 1,
    global: { tools: { read_file: 'allow' } },
  }));
  assert.equal(imp.status, 200);
  assert.equal(store.getDocument().global.tools.read_file, 'allow');

  // 4. Prototype-key injection in /import is rejected with 400
  const protoImport = await invoke(
    handler,
    createRawMockRequest(
      'POST',
      '/import',
      '{"version":1,"workspaces":{"__proto__":{"tools":{"read_file":"deny"}}}}',
    ),
  );
  assert.equal(protoImport.status, 400);
  assert.match(protoImport.body.error, /forbidden key/i);
  assert.equal(store.getDocument().global.tools.read_file, 'allow');

  // 5. Oversized payload (> 1 MiB) is rejected with 413 and pauses request stream
  const hugePayload = JSON.stringify({
    version: 1,
    global: { tools: { big: 'a'.repeat(1024 * 1024 + 64) } },
  });
  const hugeReq = createRawMockRequest('POST', '/import', hugePayload);
  const tooLarge = await invoke(handler, hugeReq);
  assert.equal(tooLarge.status, 413);
  assert.equal(hugeReq.paused, true);
});

test('registerControlRoutes works safely under strict Cordis proxy and binds disposer via webCtx.effect', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new RulesStore(join(dir, 'rules.json'));
  const registeredRoutes = [];
  const injectedDeps = [];
  const webEffects = [];
  let routeDisposed = 0;
  let injectCallbackReturn;

  const makeStrictProxy = (target, forbiddenProps) => new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === 'string' && forbiddenProps.includes(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(obj, prop, receiver);
    },
  });

  const webCtx = {
    get(name) {
      if (name === 'webServer') {
        return {
          register(spec) {
            registeredRoutes.push(spec.path);
            return () => {
              routeDisposed += 1;
            };
          },
        };
      }
      if (name === 'connection') {
        return { admit: () => ({ peer: {} }) };
      }
      return undefined;
    },
    on: () => () => { /* noop */ },
    effect(factory, label) {
      webEffects.push({ factory, label });
    },
  };

  const hostBase = {
    get(name) {
      return webCtx.get(name);
    },
    on: () => () => { /* noop */ },
    effect: () => { /* noop */ },
    inject(deps, cb) {
      injectedDeps.push(deps);
      if (deps.includes('webServer') && deps.includes('connection')) {
        injectCallbackReturn = cb(webCtx);
      }
      return undefined;
    },
  };

  const strictHost = makeStrictProxy(hostBase, ['webServer', 'connection', 'tools', 'skills', 'agents']);
  const enforcer = new CapabilityEnforcer(strictHost, store);
  assert.doesNotThrow(() => registerControlRoutes(strictHost, store, enforcer));
  assert.deepEqual(registeredRoutes, [API_PREFIX]);
  assert.deepEqual(injectedDeps, [['webServer', 'connection']]);
  assert.equal(injectCallbackReturn, undefined, 'inject callback must bind disposer via webCtx.effect instead of returning it');
  assert.equal(webEffects.length, 1);
  assert.equal(webEffects[0].label, 'dsh-better-tools-ctrl: routes');
  const cleanup = webEffects[0].factory();
  assert.equal(typeof cleanup, 'function');
  assert.equal(routeDisposed, 0);
  cleanup();
  assert.equal(routeDisposed, 1);
});

test('built client bundle handles betterSidebar priority, native fallback, locale detection, shared URL resolution, and SSR', async () => {
  const fetchCalls = [];
  const { exports: client } = loadClientBundle({
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          scope: 'global',
          parentSessionIds: [],
          toolGroups: [],
          mcpServers: [],
          skills: [],
          workspaces: [],
          counts: {
            tools: { enabled: 0, total: 0, overrides: 0 },
            mcpServers: { enabled: 0, total: 0, overrides: 0 },
            mcpTools: { enabled: 0, total: 0, overrides: 0 },
            skills: { enabled: 0, total: 0, overrides: 0 },
          },
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      };
    },
  });

  assert.equal(client.SIDEBAR_TAB_ID, 'dsh-better-tools-ctrl');
  assert.equal(client.LOCALE_NAMESPACE, 'dsh-better-tools-ctrl');

  // 1. betterSidebar priority prevents duplicate native tab
  const betterCalls = [];
  const nativeCalls = [];
  const ctxWithBetter = {
    betterSidebar: { registerTab: (desc) => { betterCalls.push(desc); return () => { /* noop */ }; } },
    sidebarRightTabs: { register: (desc) => { nativeCalls.push(desc); return () => { /* noop */ }; } },
    slots: { inject: (_n, fn) => fn(), register: () => () => { /* noop */ } },
    get(name) { return this[name]; },
    inject(deps, cb) {
      if (deps.includes('betterSidebar') || deps.includes('sidebarRightTabs')) return cb(ctxWithBetter);
      return undefined;
    },
  };
  const disposeBetter = client.registerSidebarBridge(ctxWithBetter, () => 'zh', () => null);
  assert.equal(betterCalls.length, 1);
  assert.equal(betterCalls[0].id, 'dsh-better-tools-ctrl');
  assert.equal(betterCalls[0].single, true);
  assert.equal(nativeCalls.length, 0);
  disposeBetter();

  // 2. Native fallback yields cleanly when betterSidebar mounts later
  let nativeDisposed = 0;
  let betterMounted = 0;
  let triggerBetterMount;
  const ctxFallback = {
    sidebarRightTabs: { register: () => () => { nativeDisposed += 1; } },
    slots: { inject: (_n, fn) => fn(), register: () => () => { /* noop */ } },
    get(name) { return this[name]; },
    inject(deps, cb) {
      if (deps.includes('betterSidebar')) {
        triggerBetterMount = cb;
        return undefined;
      }
      if (deps.includes('sidebarRightTabs')) return cb(ctxFallback);
      return undefined;
    },
  };
  const disposeFallback = client.registerSidebarBridge(ctxFallback, () => 'en', () => null);
  assert.equal(nativeDisposed, 0);
  assert.equal(betterMounted, 0);
  triggerBetterMount({
    get(name) {
      if (name === 'betterSidebar') {
        return { registerTab: () => { betterMounted += 1; return () => { /* noop */ }; } };
      }
      return ctxFallback.get(name);
    },
  });
  assert.equal(nativeDisposed, 1);
  assert.equal(betterMounted, 1);
  disposeFallback();

  // 3. Locale detection handles object & snapshot shapes safely
  assert.equal(client.detectUiLang({ value: 'en-US' }), 'en');
  assert.equal(client.detectUiLang({ active: 'zh-CN' }), 'zh');
  assert.equal(client.detectUiLang(() => 'en'), 'zh');
  assert.equal(client.readLangFromCtx({
    get(name) {
      if (name === 'locale') {
        return { current: () => 'ignored', getSnapshot: () => ({ active: 'en-US' }) };
      }
      return undefined;
    },
  }), 'en');

  // 4. Shared URL resolution & same-origin credentials
  const api = client.createControlApiClient({
    get(name) {
      if (name === 'betterSidebar') {
        return { hostRouteUrl: (p) => `dsh-app://host/${p}` };
      }
      return undefined;
    },
  });
  await api.getState({ scope: 'global' });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'dsh-app://host/api/dsh-better-tools-ctrl/state?scope=global');
  assert.equal(fetchCalls[0].init.credentials, 'same-origin');

  // 5. apply() publishes the settings panel for the Better Experience page and
  //    no longer claims its own settings.section seat.
  const settingsSlots = [];
  const provided = new Map();
  client.apply({
    get(name) {
      if (name === 'locale') {
        return {
          getSnapshot: () => ({ active: 'zh-CN' }),
          register: () => () => { /* noop */ },
        };
      }
      if (name === 'slots') {
        return {
          inject: (_n, fn) => fn(),
          register: (spec, render) => {
            if (spec.name === 'settings.section') settingsSlots.push({ spec, render });
            return () => { /* noop */ };
          },
        };
      }
      return undefined;
    },
    provide(name, value) { provided.set(name, value); },
    effect() { /* noop */ },
  });
  assert.equal(settingsSlots.length, 0, 'Tools Ctrl must not claim a standalone settings section');
  assert.equal(provided.has(client.SETTINGS_PANEL_SERVICE), true);
  assert.equal(typeof provided.get(client.SETTINGS_PANEL_SERVICE)?.SettingsRoot, 'function');

  // 6. SSR rendering of CapabilityPanel and SettingsSection
  const sampleSnapshot = {
    scope: 'session',
    sessionId: 'sess-1',
    parentSessionIds: ['parent-0'],
    workspaceKey: '/workspace/demo',
    workspaceDisplayName: 'demo',
    toolGroups: [
      {
        pluginId: 'dsh-builtin',
        pluginLabelZh: 'DSH 内置工具',
        pluginLabelEn: 'DSH Built-in Tools',
        pluginBuiltin: true,
        pluginOrder: 10,
        enabledCount: 1,
        totalCount: 2,
        overrideCount: 1,
        purposes: [
          {
            purposeId: 'exec-terminal',
            enabledCount: 0,
            totalCount: 1,
            overrideCount: 1,
            tools: [
              {
                name: 'bash',
                description: 'Execute a shell command',
                classification: {
                  pluginId: 'dsh-builtin',
                  pluginLabelZh: 'DSH 内置工具',
                  pluginLabelEn: 'DSH Built-in Tools',
                  pluginBuiltin: true,
                  pluginOrder: 10,
                  purposeId: 'exec-terminal',
                },
                state: { effective: false, localState: 'deny', origin: 'session' },
              },
            ],
          },
          {
            purposeId: 'file-search',
            enabledCount: 1,
            totalCount: 1,
            overrideCount: 0,
            tools: [
              {
                name: 'read',
                description: 'Read a file',
                classification: {
                  pluginId: 'dsh-builtin',
                  pluginLabelZh: 'DSH 内置工具',
                  pluginLabelEn: 'DSH Built-in Tools',
                  pluginBuiltin: true,
                  pluginOrder: 10,
                  purposeId: 'file-search',
                },
                state: { effective: true, localState: 'inherit', origin: 'default' },
              },
            ],
          },
        ],
      },
      {
        pluginId: 'other-plugins',
        pluginLabelZh: '第三方 / 其他插件工具',
        pluginLabelEn: 'Third-Party / Other Plugins',
        pluginBuiltin: false,
        pluginOrder: 900,
        enabledCount: 1,
        totalCount: 1,
        overrideCount: 0,
        purposes: [
          {
            purposeId: 'collab-plan',
            enabledCount: 1,
            totalCount: 1,
            overrideCount: 0,
            tools: [
              {
                name: 'custom_alpha',
                description: 'A third-party helper',
                classification: {
                  pluginId: 'other-plugins',
                  pluginLabelZh: '第三方 / 其他插件工具',
                  pluginLabelEn: 'Third-Party / Other Plugins',
                  pluginBuiltin: false,
                  pluginOrder: 900,
                  purposeId: 'collab-plan',
                },
                state: { effective: true, localState: 'inherit', origin: 'default' },
              },
            ],
          },
        ],
      },
    ],
    mcpServers: [],
    skills: [],
    workspaces: [
      { key: '/workspace/demo', displayName: 'demo', rawPath: '/workspace/demo', hasRules: true, overrideCount: 1, active: true },
    ],
    counts: {
      tools: { enabled: 0, total: 1, overrides: 1 },
      mcpServers: { enabled: 0, total: 0, overrides: 0 },
      mcpTools: { enabled: 0, total: 0, overrides: 0 },
      skills: { enabled: 0, total: 0, overrides: 0 },
    },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(client.CapabilityPanel, {
      api,
      mode: 'sidebar',
      lang: 'zh',
      sessionId: 'sess-1',
      workspacePath: '/workspace/demo',
      initialSnapshot: sampleSnapshot,
    }),
  );
  assert.match(sidebarHtml, /DSH 内置工具/);
  assert.match(sidebarHtml, /继承自父会话/);
  // Groups start collapsed: only headers render, no tool rows or subgroup headers.
  assert.match(sidebarHtml, /dtc-group-head" data-collapsed="true"/);
  assert.doesNotMatch(sidebarHtml, /data-collapsed="false"/);
  assert.doesNotMatch(sidebarHtml, /dtc-row/);
  assert.doesNotMatch(sidebarHtml, /执行与终端/);
  assert.doesNotMatch(sidebarHtml, /文件与检索/);
  assert.doesNotMatch(sidebarHtml, /bash/);

  // Collapse rule: explicit toggles win, otherwise search/filter auto-expands.
  assert.equal(client.resolveGroupOpen({}, 'plugin:dsh-builtin', false), false);
  assert.equal(client.resolveGroupOpen({}, 'plugin:dsh-builtin', true), true);
  assert.equal(client.resolveGroupOpen({ 'plugin:dsh-builtin': true }, 'plugin:dsh-builtin', false), true);
  assert.equal(client.resolveGroupOpen({ 'plugin:dsh-builtin': false }, 'plugin:dsh-builtin', true), false);

  const settingsHtml = renderToStaticMarkup(
    React.createElement(client.SettingsSection, {
      api,
      lang: 'en',
      initialSnapshot: sampleSnapshot,
    }),
  );
  assert.match(settingsHtml, /Global &amp; Workspace Capability Control/);
  assert.match(settingsHtml, /Export JSON/);
  assert.match(settingsHtml, /demo/);
  // Settings chrome: batch actions and workspace rows carry their own hooks so the
  // settings-only stylesheet can quiet them without touching the sidebar.
  assert.match(settingsHtml, /dtc-batch-actions/);
  assert.match(settingsHtml, /dtc-ws-name/);
  assert.match(settingsHtml, /dtc-ws-list/);
  assert.match(settingsHtml, /dtc-settings-grid/);
  // The sidebar keeps its current look: no settings-only hooks leak into it.
  assert.doesNotMatch(sidebarHtml, /dtc-ws-name/);
  assert.doesNotMatch(sidebarHtml, /dtc-settings-grid/);

  // 7. resolveEffectiveWorkspace prevents stale workspace fallback on session switch
  assert.equal(
    client.resolveEffectiveWorkspace('/workspace/b', 'sess-2', { sessionId: 'sess-1', workspaceKey: '/workspace/a' }),
    '/workspace/b',
  );
  assert.equal(
    client.resolveEffectiveWorkspace(undefined, 'sess-2', { sessionId: 'sess-1', workspaceKey: '/workspace/a' }),
    undefined,
  );
  assert.equal(
    client.resolveEffectiveWorkspace(undefined, 'sess-1', { sessionId: 'sess-1', workspaceKey: '/workspace/a' }),
    '/workspace/a',
  );
  assert.equal(
    client.resolveEffectiveWorkspace(undefined, undefined, { sessionId: 'sess-1', workspaceKey: '/workspace/a' }),
    undefined,
  );
});

test('client API handles non-JSON 502/504 and malformed 200 error bodies cleanly without SyntaxError', async () => {
  let mockResponse = {
    ok: false,
    status: 502,
    text: async () => '<html><body><h1>502 Bad Gateway</h1></body></html>',
  };
  const { exports: client } = loadClientBundle({
    fetch: async () => mockResponse,
  });
  const api = client.createControlApiClient(undefined, 'http://127.0.0.1:3000/api/dsh-better-tools-ctrl');

  await assert.rejects(
    () => api.getState({ scope: 'global' }),
    (err) => {
      assert.equal(err instanceof SyntaxError, false);
      assert.match(err.message, /^HTTP 502:/);
      assert.match(err.message, /502 Bad Gateway/);
      return true;
    },
  );

  mockResponse = {
    ok: false,
    status: 504,
    text: async () => 'Gateway Timeout',
  };
  await assert.rejects(
    () => api.getState({ scope: 'global' }),
    (err) => {
      assert.equal(err instanceof SyntaxError, false);
      assert.equal(err.message, 'HTTP 504: Gateway Timeout');
      return true;
    },
  );

  mockResponse = {
    ok: true,
    status: 200,
    text: async () => '<html>unexpected proxy page</html>',
  };
  await assert.rejects(
    () => api.getState({ scope: 'global' }),
    (err) => {
      assert.equal(err instanceof SyntaxError, false);
      assert.equal(err.message, 'Invalid JSON response (HTTP 200)');
      return true;
    },
  );
});
