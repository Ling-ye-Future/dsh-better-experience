import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, access } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import { apply, Config } from '../index.js';
import { createInbox } from '../desktop-link.js';
import { createRoutes } from '../host/routes.js';
import { normalizeConfig, failure } from '../host/policy.js';
import { makeLinkTool } from '../host/tool.js';

const config = normalizeConfig({
  roots: { lab: ['/srv/a', '/srv/a/nested'], other: ['/srv/b'] },
  workspaceHosts: { 'ws-1': ['lab', 'no-roots'], 'ws-2': ['other'] },
  sessionHosts: { 's-1': ['lab', 'no-roots'], 's-narrow': ['no-roots'], 's-2': ['other'] },
  desktopLinkPort: 45989,
});
const path = '/srv/a/中文 report #1.md';
const sessionId = 's-1';
const target = { sessionId, alias: 'lab', root: '/srv/a', path };
const stagePath = (root, operationId, stage) => root + '/.dsh-better-ssh/' + stage + '-' + createHash('sha256').update(operationId).digest('hex');
const id = () => randomUUID();
const scopes = new Map([
  ['s-1', { valid: true, sessionId: 's-1', workspaceKey: 'ws-1', workspaceLabel: 'Workspace 1', lineageSessionIds: [] }],
  ['s-narrow', { valid: true, sessionId: 's-narrow', workspaceKey: 'ws-1', workspaceLabel: 'Workspace 1', lineageSessionIds: [] }],
  ['s-2', { valid: true, sessionId: 's-2', workspaceKey: 'ws-2', workspaceLabel: 'Workspace 2', lineageSessionIds: [] }],
  ['s-locked', { valid: true, sessionId: 's-locked', workspaceKey: 'ws-locked', workspaceLabel: 'Locked', lineageSessionIds: [] }],
]);
const resolveScope = {
  resolveSession: async sid => scopes.get(sid) ?? { valid: false, sessionId: sid },
  resolveExecution: async exec => scopes.get(exec?.agent?.sessionId) ?? { valid: false },
};

function harness(overrides = {}) {
  const calls = [];
  const bridge = { active: true };
  const inbox = createInbox();
  const ssh = {
    apiVersion: 1,
    hosts: { list: () => [{ alias: 'lab', password: 'never-send' }, { alias: 'other' }, { alias: 'no-roots' }], find: alias => alias === 'lab' || alias === 'other' },
    upload: async (alias, local, remote) => {
      calls.push({ action: 'SFTP upload', alias, local, remote, data: await readFile(local, 'utf8') });
      return { bytes: (await readFile(local)).byteLength };
    },
    download: async (alias, remote, local) => {
      calls.push({ action: 'SFTP download', alias, local, remote });
      await writeFile(local, 'hello');
      return { bytes: 5 };
    },
  };
  const run = async (_ssh, alias, input, signal) => {
    assert.equal(_ssh, ssh);
    assert.ok(signal instanceof AbortSignal);
    calls.push({ alias, ...input });
    const override = overrides[input.action];
    if (override) return override(input);
    if (input.action === 'prepareUpload') return { remotePath: stagePath(input.root, input.operationId, 'upload') };
    if (input.action === 'prepareDownload') return { remotePath: stagePath(input.root, input.operationId, 'download'), size: 5, version: 'v1' };
    if (input.action === 'commitUpload') return { path, version: 'v2' };
    if (input.action === 'stat') return { kind: 'file', size: 5, version: 'v1' };
    if (input.action === 'discardStage') return { path: input.path };
    return { entries: [] };
  };
  const getSsh = () => ssh;
  const api = createRoutes({ config, getSsh, inbox, bridge, run, resolveScope });
  const base = 'http://localhost/api/dsh-better-ssh/v1/';
  const call = (route, opts) => api.routes.find(entry => entry.path.endsWith('/' + route.split('?')[0])).fetch(new Request(base + route, opts));
  const op = (action, params = {}) => call('ops', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...target, ...params }),
  });
  return { calls, call, op, close: () => { api.close(); inbox.close(); }, getSsh, bridge };
}

test('config returns only unlocked hosts for the session without secrets; resolve picks most-specific root', async () => {
  const h = harness();
  const globalCfg = await (await h.call('config')).json();
  assert.equal(globalCfg.desktopLinkPort, 45989);
  assert.deepEqual(globalCfg.hosts, []);
  assert.equal(globalCfg.access, null);
  const cfg = await (await h.call('config?sessionId=s-1')).json();
  assert.equal(cfg.desktopLinkPort, 45989);
  assert.equal(JSON.stringify(cfg).includes('password'), false);
  assert.deepEqual(cfg.hosts, [{ alias: 'lab', roots: ['/srv/a/nested', '/srv/a'] }, { alias: 'no-roots', roots: [] }]);
  assert.deepEqual(cfg.access.allHosts, ['lab', 'no-roots', 'other']);
  assert.deepEqual(cfg.access.workspaceHosts, ['lab', 'no-roots']);
  assert.deepEqual(cfg.access.sessionHosts, ['lab', 'no-roots']);
  assert.deepEqual(cfg.access.effectiveHosts, ['lab', 'no-roots']);
  const narrow = await (await h.call('config?sessionId=s-narrow')).json();
  assert.deepEqual(narrow.hosts, [{ alias: 'no-roots', roots: [] }]);
  assert.deepEqual(narrow.access.sessionHosts, ['no-roots']);
  assert.deepEqual(narrow.access.effectiveHosts, ['no-roots']);
  const locked = await (await h.call('config?sessionId=s-locked')).json();
  assert.deepEqual(locked.hosts, []);
  const nested = '/srv/a/nested/文.md';
  const res = await h.op('resolve', { path: nested, root: undefined });
  assert.deepEqual(await res.json(), { ok: true, result: { alias: 'lab', root: '/srv/a/nested', path: nested, kind: 'file', size: 5, version: 'v1' } });
  assert.deepEqual(h.calls, [{ action: 'stat', alias: 'lab', root: '/srv/a/nested', path: nested }]);
  h.close();
});

test('an invalid or locked request never reaches the SSH engine', async () => {
  const h = harness();
  for (const [action, fields, code] of [
    ['list', { path: '/srv/ab' }, 'denied'], ['list', { path: '/srv/a/..' }, 'invalid'],
    ['list', { path: '/srv/a/.dsh-better-ssh' }, 'invalid'], ['list', { alias: '__proto__' }, 'host_locked'],
    ['list', { alias: 'other', root: '/srv/b', path: '/srv/b/file' }, 'host_locked'],
    ['list', { sessionId: 's-narrow' }, 'host_locked'],
    ['list', { sessionId: 's-locked' }, 'host_locked'],
    ['list', { sessionId: 'missing-session' }, 'host_locked'],
    ['list', { sessionId: undefined }, 'invalid'],
    ['move', { destination: '/srv/b/x', expectedVersion: 'v1', operationId: id() }, 'invalid'],
    ['trash', { path: '/srv/a', expectedVersion: 'v1', operationId: id() }, 'invalid'],
    ['deletePermanent', { path: '/srv/a', expectedVersion: 'v1', operationId: id() }, 'invalid'],
    ['deletePermanent', { path: '/srv/b/file', expectedVersion: 'v1', operationId: id() }, 'denied'],
    ['deletePermanent', { operationId: id() }, 'invalid'],
    ['save', { text: 's'.repeat(1048577), expectedVersion: 'v1', operationId: id() }, 'too_large'],
    ['list', { command: 'not a valid input' }, 'invalid'], ['prepareUpload', {}, 'invalid'],
  ]) assert.equal((await (await h.op(action, fields)).json()).code, code, `${action} ${JSON.stringify(fields)}`);
  assert.deepEqual(h.calls, []);
  h.close();
});

test('permanent deletion uses the engine only for an authorized versioned path', async () => {
  const h = harness({ deletePermanent: input => ({ path: input.path }) });
  const operationId = id();
  const response = await h.op('deletePermanent', { expectedVersion: 'v1', operationId });
  assert.deepEqual(await response.json(), { ok: true, result: { path } });
  assert.deepEqual(h.calls, [{ action: 'deletePermanent', alias: 'lab', root: '/srv/a', path, expectedVersion: 'v1', operationId }]);
  h.close();
});

test('save goes through bounded SFTP staging and preserves conflict codes', async () => {
  const h = harness({ commitUpload: () => { throw failure('conflict'); } });
  const result = await h.op('save', { operationId: id(), expectedVersion: 'v1', text: '你好' });
  assert.equal(result.status, 409);
  assert.deepEqual(await result.json(), { ok: false, code: 'conflict' });
  assert.deepEqual(h.calls.map(row => row.action), ['prepareUpload', 'SFTP upload', 'commitUpload', 'discardStage']);
  assert.equal(h.calls[0].size, 6);
  assert.equal(h.calls[1].data, '你好');
  assert.equal(h.calls[2].expectedVersion, 'v1');
  await assert.rejects(access(h.calls[1].local), { code: 'ENOENT' });
  h.close();
});

test('stream upload verifies caller length; download uses an encoded filename and snapshot', async () => {
  const h = harness();
  const q = '?' + new URLSearchParams(target);
  const bad = await h.call('upload' + q + '&operationId=' + id() + '&size=1', { method: 'POST', body: '12345' });
  assert.equal(bad.status, 413);
  assert.equal(h.calls.length, 0);
  const good = await h.call('upload' + q + '&operationId=' + id() + '&size=5', { method: 'POST', body: '12345' });
  assert.equal(good.status, 200);
  assert.equal(h.calls[1].data, '12345');
  const download = await h.call('download' + q);
  assert.match(download.headers.get('content-disposition'), /%E4%B8%AD%E6%96%87%20report%20%231.md/);
  assert.equal(await download.text(), 'hello');
  assert.deepEqual(h.calls.slice(-3).map(row => row.action), ['prepareDownload', 'SFTP download', 'discardStage']);
  h.close();
});

test('errors redact internals; unexpected staging paths never reach SFTP', async () => {
  const h = harness({ prepareUpload: () => ({ remotePath: '/wrong' }), read: () => { throw new Error('secret'); } });
  const save = await h.op('save', { operationId: id(), expectedVersion: 'v1', text: 'hello' });
  assert.equal(save.status, 503);
  assert.deepEqual(h.calls.map(row => row.action), ['prepareUpload', 'discardStage']);
  assert.deepEqual(await (await h.op('read', { offset: 108 * 1024 * 1024 })).json(), { ok: false, code: 'unavailable' });
  assert.equal(h.calls.at(-1).action, 'read');
  h.close();
});

test('link tool enforces workspace/session host locks, reports root authorization, and formats filename labels', async () => {
  const h = harness();
  const tool = makeLinkTool(config, h.getSsh, h.bridge, resolveScope);
  const exec = sid => ({ agent: { sessionId: sid } });
  const result = await tool.execute({ alias: 'lab', path: '/srv/a/report (draft).md' }, exec('s-1'));
  assert.ok(result.url.startsWith('http://127.0.0.1:45989/open#v=1'));
  assert.equal(result.authorized, true);
  assert.match(result.markdown, /^\[report \(draft\)\.md\]\(/);
  assert.match(result.markdown, /%28draft%29/);
  const custom = await tool.execute({ alias: 'lab', path: '/srv/a/report.md', label: '验收报告 [v1]' }, exec('s-1'));
  assert.match(custom.markdown, /^\[验收报告 \\\[v1\\\]\]\(/);
  const ungranted = await tool.execute({ alias: 'lab', path: '/etc/passwd' }, exec('s-1'));
  assert.equal(ungranted.authorized, false);
  await assert.rejects(tool.execute({ alias: 'lab', path: '/srv/../etc/passwd' }, exec('s-1')), /absolute POSIX path/);
  await assert.rejects(tool.execute({ alias: 'other', path: '/srv/b/doc.md' }, exec('s-1')), /locked/);
  await assert.rejects(tool.execute({ alias: 'lab', path: '/srv/a/doc.md' }, exec('s-narrow')), /locked/);
  await assert.rejects(tool.execute({ alias: 'lab', path: '/srv/a/doc.md' }, exec('s-locked')), /locked/);
  h.bridge.active = false;
  await assert.rejects(tool.execute({ alias: 'lab', path }, exec('s-1')), /unavailable/);
  assert.deepEqual(h.calls, []);
  h.close();
});

test('Host applies typed config, registers monotonic SSH tool guards, and fails closed on invalid volatile settings', async t => {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const routes = new Map();
  const tools = new Map();
  const guards = new Set();
  const preHooks = new Set();
  const effects = [];
  const sessions = new Map([
    ['s-1', { header: { id: 's-1', cwd: '/ws/one' } }],
    ['s-2', { header: { id: 's-2', cwd: '/ws/one' } }],
  ]);
  const workspaces = [{ id: 'ws-one', title: 'One', path: '/ws/one', sessions: ['s-1', 's-2'] }];
  const ctx = {
    dshSsh: { apiVersion: 1, hosts: { list: () => [{ alias: 'lab' }, { alias: 'prod' }], find: alias => alias === 'lab' || alias === 'prod' } },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } },
    tools: {
      register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); },
      get: name => tools.get(name),
      guard(fn) { guards.add(fn); return () => guards.delete(fn); },
    },
    on(event, fn) {
      if (event === 'tools/pre-execute') { preHooks.add(fn); return () => preHooks.delete(fn); }
      return () => {};
    },
    get(name) {
      if (name === 'sessions') return sessions;
      if (name === 'workspaceRegistry') return { list: () => workspaces };
      return ctx[name];
    },
    systemPrompt: {
      section(section) {
        assert.match(section.text({}), /SSH/);
        assert.match(section.text({ agent: { sessionId: 's-1' } }), /Unlocked SSH hosts for this session: lab/);
        assert.equal(section.text({ agent: { sessionId: 's-2' } }), '');
        return () => {};
      },
    },
    logger: () => ({ warn() {} }),
    inject(names, fn) {
      if (!names.every(name => ctx[name])) return () => {};
      const nested = [];
      fn({ ...ctx, effect: callback => nested.push(callback()) });
      const stop = () => { for (const remove of nested.splice(0).reverse()) remove?.(); };
      effects.push(stop);
      return stop;
    },
    effect(callback) { effects.push(callback()); },
  };
  const candidate = Config({
    desktopLinkPort: port,
    roots: { lab: ['/srv/a'] },
    workspaceHosts: { 'ws-one': ['lab'] },
    sessionHosts: { 's-1': ['lab'] },
    sessionExcludedHosts: { 's-2': ['lab'] },
  });
  assert.deepEqual(candidate.roots.get(), { lab: ['/srv/a'] });
  assert.deepEqual(candidate.workspaceHosts.get(), { 'ws-one': ['lab'] });
  assert.deepEqual(candidate.sessionHosts.get(), { 's-1': ['lab'] });
  assert.deepEqual(candidate.sessionExcludedHosts.get(), { 's-2': ['lab'] });
  assert.throws(() => Config({ roots: { lab: ['/srv/../etc'] } }));
  assert.throws(() => Config({ roots: { lab: ['/srv/a/'] } }));
  let liveRoots = candidate.roots.get();
  let liveWorkspaceHosts = candidate.workspaceHosts.get();
  let liveSessionHosts = candidate.sessionHosts.get();
  let liveSessionExcluded = candidate.sessionExcludedHosts.get();
  apply(ctx, {
    ...candidate,
    roots: { get: () => liveRoots },
    workspaceHosts: { get: () => liveWorkspaceHosts },
    sessionHosts: { get: () => liveSessionHosts },
    sessionExcludedHosts: { get: () => liveSessionExcluded },
  });
  t.after(async () => { for (const remove of effects.reverse()) await remove?.(); });
  assert.equal(routes.size, 7);
  assert.equal(tools.size, 1);
  assert.equal(guards.size, 1);
  assert.equal(preHooks.size, 1);
  const endpoint = routes.get('/api/dsh-better-ssh/v1/config');
  const value = await (await endpoint.fetch(new Request('http://localhost' + endpoint.path + '?sessionId=s-1'))).json();
  assert.equal(value.desktopLinkPort, port);
  assert.deepEqual(value.hosts, [{ alias: 'lab', roots: ['/srv/a'] }]);
  const s2Value = await (await endpoint.fetch(new Request('http://localhost' + endpoint.path + '?sessionId=s-2'))).json();
  assert.deepEqual(s2Value.hosts, []);

  // Registered monotonic guard blocks locked hosts and allows unlocked hosts.
  const [guardFn] = [...guards];
  const [preHook] = [...preHooks];
  assert.equal(guardFn({ name: 'ssh_exec', arguments: { alias: 'lab', command: 'id' }, agent: { sessionId: 's-1' } }), undefined);
  assert.match(guardFn({ name: 'ssh_exec', arguments: { alias: 'prod', command: 'id' }, agent: { sessionId: 's-1' } }), /prod/);
  assert.match(guardFn({ name: 'ssh_exec', arguments: { alias: 'lab', command: 'id' }, agent: { sessionId: 's-2' } }), /locked/);
  const preDenied = await preHook({ name: 'ssh_exec', arguments: { alias: 'lab', command: 'id' }, agent: { sessionId: 's-2' } }, async () => ({ kind: 'allow' }));
  assert.equal(preDenied.kind, 'deny');

  const link = tools.get('remote_file_link');
  for (let attempts = 5; attempts > 0; attempts--) {
    if ((await (await endpoint.fetch(new Request('http://localhost' + endpoint.path))).json()).bridgeAvailable) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok((await link.execute({ alias: 'lab', path: '/srv/a/doc.md' }, { agent: { sessionId: 's-1' } })).url);
  await assert.rejects(link.execute({ alias: 'lab', path: '/srv/a/doc.md' }, { agent: { sessionId: 's-2' } }), /locked/);

  liveRoots = { lab: ['/srv/b'] };
  const updated = await (await endpoint.fetch(new Request('http://localhost' + endpoint.path + '?sessionId=s-1'))).json();
  assert.deepEqual(updated.hosts, [{ alias: 'lab', roots: ['/srv/b'] }]);
  assert.equal((await link.execute({ alias: 'lab', path: '/srv/a/doc.md' }, { agent: { sessionId: 's-1' } })).authorized, false);
  const authorizedLink = await link.execute({ alias: 'lab', path: '/srv/b/doc.md' }, { agent: { sessionId: 's-1' } });
  assert.ok(authorizedLink.url);
  assert.equal(authorizedLink.authorized, true);

  // Invalid sessionHosts must fail closed (zero hosts open for every session, including s-1).
  liveSessionHosts = { 'bad session!': ['lab'] };
  const failClosedSession = await (await endpoint.fetch(new Request('http://localhost' + endpoint.path + '?sessionId=s-1'))).json();
  assert.deepEqual(failClosedSession.hosts, []);
  assert.equal(failClosedSession.access.policyValid, false);
  assert.match(guardFn({ name: 'ssh_exec', arguments: { alias: 'lab', command: 'id' }, agent: { sessionId: 's-1' } }), /locked/);
  liveSessionHosts = { 's-1': ['lab'] };

  // Invalid legacy sessionExcludedHosts must also fail closed.
  liveSessionExcluded = { 'bad session!': ['lab'] };
  const failClosed = await (await endpoint.fetch(new Request('http://localhost' + endpoint.path + '?sessionId=s-1'))).json();
  assert.deepEqual(failClosed.hosts, []);
  assert.equal(failClosed.access.policyValid, false);
  assert.match(guardFn({ name: 'ssh_exec', arguments: { alias: 'lab', command: 'id' }, agent: { sessionId: 's-1' } }), /locked/);

  // Restoring valid exclusions immediately restores s-1 access.
  liveSessionExcluded = { 's-2': ['lab'] };
  liveRoots = { lab: ['/srv/../etc'] };
  assert.deepEqual((await (await endpoint.fetch(new Request('http://localhost' + endpoint.path + '?sessionId=s-1'))).json()).hosts, [{ alias: 'lab', roots: [] }]);

  const stop = effects.pop();
  await stop();
  assert.equal(routes.size, 0);
  assert.equal(tools.size, 0);
  assert.equal(guards.size, 0);
  assert.equal(preHooks.size, 0);
});

test('bundled lib/index.js and minified lib/client.js load cleanly without external AST/ZIP runtime dependencies', async () => {
  const bundledHost = await import('../lib/index.js');
  assert.equal(typeof bundledHost.apply, 'function');
  assert.equal(typeof bundledHost.Config, 'function');

  const bundledHostText = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
  for (const inlinedPkg of ['mdast-util-from-markdown', 'mdast-util-gfm', 'mdast-util-to-markdown', 'micromark-extension-gfm', 'parse5', 'saxes', 'yauzl']) {
    assert.ok(!new RegExp(`from\\s+["']${inlinedPkg}["']`).test(bundledHostText), `${inlinedPkg} must be bundled into lib/index.js`);
  }

  const vm = await import('node:vm');
  const bundledClientText = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  let loadedModule = null;
  vm.runInNewContext(bundledClientText, {
    URL, URLSearchParams, AbortController, TextEncoder, crypto, setTimeout, clearTimeout, queueMicrotask,
    navigator: { platform: 'Win32' },
    window: { __ModuleLoader__: { load(m) { loadedModule = m; } }, location: new URL('dsh-app://app/'), addEventListener() {}, removeEventListener() {} },
  });
  assert.equal(loadedModule?.id, '@local/dsh-better-ssh');
  const clientExports = loadedModule.factory(spec => {
    assert.equal(spec, 'react');
    return { createElement: () => null };
  });
  assert.ok(Array.isArray(clientExports.inject));
  assert.equal(typeof clientExports.apply, 'function');
});

test('apply exposes its own entryId and only honors grants from the active entry', async t => {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const routes = new Map();
  const effects = [];
  const settingsUpdates = [];
  const fiber = { entry: { options: { id: 'exp-better-ssh', name: '@local/dsh-better-ssh' } } };
  const sessions = new Map([['s-1', { header: { id: 's-1', cwd: '/ws-1' } }]]);
  const workspaces = [{ id: 'ws-1', title: 'WS 1', path: '/ws-1', sessions: ['s-1'] }];
  const loaderObj = {
    await: () => Promise.resolve(),
    entries: () => [
      { fiber, disabled: false, options: { id: 'exp-better-ssh', name: '@local/dsh-better-ssh', config: {} } },
      {
        disabled: false,
        options: {
          id: 'local-dsh-better-ssh',
          name: '@local/dsh-better-ssh',
          config: {
            roots: { lab: ['/srv/a'] },
            workspaceHosts: { 'ws-1': ['lab'] },
            sessionHosts: { 's-1': ['lab'] },
          },
        },
      },
    ],
  };
  const baseCtx = {
    fiber,
    logger: () => ({ warn() {} }),
    connection: { fetch: { register(r) { routes.set(r.path, r); return () => routes.delete(r.path); } } },
    get(key) {
      if (key === 'loader') return loaderObj;
      if (key === 'sessions') return sessions;
      if (key === 'workspaceRegistry') return { list: () => workspaces };
      return undefined;
    },
    inject(deps, cb) {
      if (deps.length === 1 && deps[0] === 'dshSsh') {
        cb({
          dshSsh: { apiVersion: 1, hosts: { list: () => [{ alias: 'lab' }] } },
          effect(fn) { effects.push(fn()); },
        });
      } else if (deps.length === 1 && deps[0] === 'settings') {
        cb(new Proxy({
          settings: {
            describe: () => [{ ns: 'exp-better-ssh', revision: 3, user: {}, value: {} }],
            update: async (ns, patch, rev) => { settingsUpdates.push({ ns, patch, rev }); },
          },
          get(k) { return k === 'settings' ? this.settings : undefined; },
        }, {
          get(target, prop, receiver) {
            if (typeof prop === 'symbol' || prop === 'then' || Object.hasOwn(target, prop)) return Reflect.get(target, prop, receiver);
            throw new Error(`cannot get property "${String(prop)}" without inject`);
          },
        }));
      }
      return () => {};
    },
    effect(fn) { effects.push(fn()); },
  };
  // Wrap in strict Cordis-4-equivalent Proxy that throws on ANY uninjected property read (e.g. ctx.scope, ctx.loader, ctx.sessionPersistence)!
  const ctx = new Proxy(baseCtx, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol' || prop === 'then' || Object.hasOwn(target, prop)) return Reflect.get(target, prop, receiver);
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });

  let active = {};
  apply(ctx, {
    desktopLinkPort: port,
    roots: { get: () => active.roots },
    workspaceHosts: { get: () => active.workspaceHosts },
    sessionHosts: { get: () => active.sessionHosts },
    sessionExcludedHosts: { get: () => active.sessionExcludedHosts },
  });
  t.after(async () => { for (const stop of effects.splice(0).reverse()) await stop?.(); });

  const cfgRoute = routes.get('/api/dsh-better-ssh/v1/config');
  const readConfig = async () => (await cfgRoute.fetch(new Request('http://localhost/api/dsh-better-ssh/v1/config?sessionId=s-1'))).json();
  const payload = await readConfig();
  assert.equal(payload.entryId, 'exp-better-ssh');
  assert.deepEqual(payload.hosts, []);
  assert.deepEqual(payload.access.effectiveHosts, []);
  const opsRoute = routes.get('/api/dsh-better-ssh/v1/ops');
  const locked = await opsRoute.fetch(new Request('http://localhost' + opsRoute.path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'resolve', sessionId: 's-1', alias: 'lab', path: '/srv/a/doc.md' }),
  }));
  assert.equal(locked.status, 403);
  assert.equal((await locked.json()).code, 'host_locked');
  assert.deepEqual(settingsUpdates, []);

  active = { roots: { lab: ['/srv/new'] }, workspaceHosts: { 'ws-1': ['lab'] }, sessionHosts: { 's-1': ['lab'] } };
  assert.deepEqual((await readConfig()).hosts, [{ alias: 'lab', roots: ['/srv/new'] }]);
  active.sessionExcludedHosts = { 's-1': ['lab'] };
  assert.deepEqual((await readConfig()).hosts, []);
  active.sessionExcludedHosts = { 's-1': 'lab' };
  const invalid = await readConfig();
  assert.equal(invalid.access.policyValid, false);
  assert.deepEqual(invalid.hosts, []);
  active = {};
  assert.deepEqual((await readConfig()).hosts, []);
  assert.deepEqual(settingsUpdates, []);
});
