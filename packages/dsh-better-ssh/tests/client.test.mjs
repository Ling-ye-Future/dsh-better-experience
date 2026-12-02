import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createLinkCodec } from '../link-codec.js';

const source = await readFile(new URL('../client-src.js', import.meta.url), 'utf8');
const dictionaries = Object.fromEntries(await Promise.all(['en', 'zh'].map(async name => [name,
  JSON.parse(await readFile(new URL(`../locale/${name}.json`, import.meta.url), 'utf8'))])));
// Match scripts/build.mjs substitutions in memory. An actual build writes lib/client.js;
// release/integration must run it separately, then exercise the desktop slots and bridge.
const artifact = source.replace('/* @link-codec */', createLinkCodec.toString())
  .replace('/* @locales */ {}', () => JSON.stringify(dictionaries));
const seam = "    return {\n      inject: ['betterSidebar', 'locale', 'slots', 'layout', 'configForms', 'sidebarRight'],";
assert.ok(artifact.includes(seam));
const internals = ['createApi', 'createRuntime', 'readPage', 'saveDraft', 'draftKey', 'editorPath', 'parseEditorPath',
  'directoryTrail', 'listedEntries', 'visibleTree', 'keepEndings', 'grantRoot', 'revokeRoot', 'RootGrant', 'updateWorkspaceHosts', 'updateSessionHosts', 'toggleSessionHost',
  'unlockAndGrantRoot', 'HostAccessPanel', 'QuickRootGrant', 'createRemoteNativeLauncher', 'parseSshLink', 'parseNativeFileAddress',
  'matchRemotePath', 'canOpenRemoteAddress', 'handleInAppLinkClick', 'placeContextMenu', 'copyTargetPath',
  'renameDestination', 'matchingResourceTabs', 'createPreviewStore', 'createPreviewClient', 'previewFailure',
  'linkAction', 'previewIssues', 'RemoteTree', 'TextEditor', 'measureEditorMetrics', 'scrollEditorTo',
  'createRemoteCard', 'createEditor', 'createInbox',
  'resolveConfigForm', 'isPreviewablePath', 'stopTakenOverLinkClick'];
const scoped = { alias: 'dev', root: '/home/dev/work', path: '/home/dev/work/报告 #1.md' };
const config = {
  available: true, bridgeAvailable: true, desktopLinkPort: 48765,
  hosts: [{ alias: scoped.alias, roots: [scoped.root] }],
  access: {
    sessionId: 's1', valid: true, workspaceKey: 'ws-1', workspaceLabel: 'Workspace 1', policyValid: true,
    allHosts: ['dev', 'prod'], workspaceHosts: ['dev'], sessionHosts: ['dev'], effectiveHosts: ['dev'],
  },
};
const opResult = value => Response.json({ ok: true, result: value });
const opError = code => Response.json({ ok: false, code }, { status: 409 });

function sandbox(fetch = () => { throw Error('unexpected request'); }, clipboard, react = {}, globals = {}) {
  let module;
  let exports;
  const window = { __ModuleLoader__: { load(value) { module = value; } }, location: new URL('dsh-app://app/'),
    addEventListener() {}, removeEventListener() {}, ...globals.window };
  const env = { URL, URLSearchParams, AbortController, TextEncoder, crypto, fetch, setTimeout, clearTimeout, queueMicrotask, navigator: { clipboard },
    ...globals, window };
  // Execute the real production factory without a browser; expose only private logic in the test VM.
  vm.runInNewContext(artifact.replace(seam, `    Object.assign(testExports,{${internals.join(',')}});\n${seam}`), { ...env, testExports: exports = {} });
  const plugin = module.factory(name => { assert.equal(name, 'react'); return react; });
  return { plugin, ...exports };
}
const service = () => ({ hostRouteUrl: path => 'dsh-app://app/prefix' + path });
const json = value => JSON.parse(JSON.stringify(value));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = hex => { const s = hex.repeat(32).slice(0, 32); return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A web-storage double: the preview identity and its claims live here, not on the Host.
function storageStub() {
  const map = new Map();
  return { map, getItem: key => map.get(key) ?? null, setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); } };
}

// The right sidebar's public tab list, the editor kind switch and the file open a
// preview relies on — and nothing else.
function previewWindow(extra = {}) {
  const opened = [];
  const records = [];
  const listeners = new Set();
  const inventory = {
    getSnapshot: () => records,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) { records.length = 0; records.push(...next); for (const listener of [...listeners]) listener(); },
  };
  const service = {
    hostRouteUrl: path => 'dsh-app://app/prefix' + path,
    openFile(scope, path) { opened.push([path, scope]); },
    ...extra,
  };
  return { opened, inventory, service, sidebarRight: { openTabs: inventory } };
}
// Claim timers are live handles: compare the readable part, never the whole record.
const claimStates = client => json(client.claims().map(claim => claim.state));
// The DSH file address: every segment encoded, an absolute path keeping its leading
// empty segment — exactly the tab the sidebar opens for a local preview copy.
const addressFor = (sessionId, path) => 'dsh-resource://file/session/' + encodeURIComponent(sessionId) + '/' +
  path.split('/').map(encodeURIComponent).join('/');

function ready(runtime) {
  return new Promise(resolve => {
    const off = runtime.subscribe(() => {
      if (!runtime.snapshot().config && !runtime.snapshot().error) return;
      off();
      resolve(runtime.snapshot());
    });
    runtime.loadConfig();
  });
}

test('build substitutions, dual-language keys and real client registrations', async () => {
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort());
  for (const [, key] of artifact.matchAll(/\bt\('([\w]+)'\)/g)) assert.ok(dictionaries.en[key], key);
  // Parse the untouched artifact too, not only the test seam version.
  new vm.Script(artifact);
  // Parsing/confirmation remains reachable for the proof link even when no SSH host is available.
  const { plugin } = sandbox(async () => Response.json({ ...config, available: false, hosts: [] }));
  const tabs = new Map();
  const disposers = [];
  let overlay;
  const ctx = {
    locale: { bind: () => text => text, register(ns, dict) {
      assert.equal(ns, '@local/dsh-better-ssh');
      assert.equal(dict.zh.title, '远程文件');
      return () => {};
    } },
    betterSidebar: { ...service(), registerTab(tab) { tabs.set(tab.id, tab); return () => tabs.delete(tab.id); } },
    slots: { inject(name, fn) { assert.equal(name, 'shell.overlay'); fn(); }, register(_, view) { overlay = view; } },
    effect(fn) { disposers.push(fn()); },
    layout: { selectPanel() { throw Error('should only select on user action'); } },
  };
  plugin.apply(ctx);
  const card = tabs.get('dsh-better-ssh:remote-files');
  const editor = tabs.get('dsh-better-ssh:remote-editor');
  assert.equal(card.hidden, undefined);
  assert.equal(editor.hidden, true);
  assert.equal(editor.single, true);
  assert.equal(editor.bottomOnly, undefined);
  assert.equal(typeof overlay, 'function');
  const codec = createLinkCodec();
  assert.equal(card.urlTarget(new URL(codec.format(scoped, config.desktopLinkPort))), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(card.urlTarget(new URL(codec.format(scoped, config.desktopLinkPort))), true);
  assert.equal(card.urlTarget(new URL(codec.format(scoped))), false);
  for (const dispose of disposers.reverse()) dispose();
  assert.equal(tabs.size, 0);
});

test('uses prefix-safe API, exact resolve schema and lexical/authorized result validation', async () => {
  const calls = [];
  let resolved = { ...scoped, kind: 'file' };
  const { createApi } = sandbox(async (url, opts) => {
    calls.push([url, opts]);
    return url.includes('/config') ? Response.json(config) : opResult(resolved);
  });
  const api = createApi(service());
  assert.deepEqual(json(await api.config('s1')), config);
  assert.equal(calls[0][0], 'dsh-app://app/prefix/api/dsh-better-ssh/v1/config?sessionId=s1');
  assert.equal((await api.resolve({ ...scoped, sessionId: 's1' }, config)).path, scoped.path);
  assert.deepEqual(JSON.parse(calls[1][1].body), { action: 'resolve', sessionId: 's1', alias: scoped.alias, path: scoped.path });
  assert.equal(calls[1][0], 'dsh-app://app/prefix/api/dsh-better-ssh/v1/ops');
  assert.equal(calls[1][1].credentials, 'same-origin');
  assert.equal(calls[1][1].redirect, 'error');
  resolved = { ...scoped, path: scoped.root + '-escape/a', kind: 'file' };
  await assert.rejects(api.resolve({ ...scoped, sessionId: 's1' }, config), /denied/);
  resolved = { ...scoped, root: '/other', path: '/other/a', kind: 'dir' };
  await assert.rejects(api.resolve({ ...scoped, sessionId: 's1' }, config), /denied/);
});

test('add and remove roots and update workspace/session SSH host locks through revisioned settings form', async () => {
  const { grantRoot, revokeRoot, updateWorkspaceHosts, updateSessionHosts } = sandbox();
  const stored = { dev: ['/home/dev/work', '/home/dev/notes'], other: ['/srv/project'] };
  const calls = [];
  const form = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 7, value: { roots: stored } }),
    mutate: async (ops, revision) => { calls.push([json(ops), revision]); return true; },
  };
  await grantRoot(form, 'dev', '/home/dev/项目');
  assert.deepEqual(calls, [[[{ op: 'set', path: ['roots', 'dev'], value: ['/home/dev/work', '/home/dev/notes', '/home/dev/项目'] }], 7]]);
  await grantRoot(form, 'dev', '/home/dev/work');
  for (const path of ['/', '/home/user/', '/home/../etc', '/home/.dsh-better-ssh', 'home/work'])
    await assert.rejects(grantRoot(form, 'dev', path), /invalid/);
  assert.equal(calls.length, 1);
  await assert.rejects(grantRoot({ ...form, mutate: async () => false }, 'dev', '/home/dev/extra'), /conflict/);
  assert.deepEqual(stored, { dev: ['/home/dev/work', '/home/dev/notes'], other: ['/srv/project'] });

  calls.length = 0;
  await revokeRoot(form, 'dev', '/home/dev/notes');
  assert.deepEqual(calls, [[[{ op: 'set', path: ['roots', 'dev'], value: ['/home/dev/work'] }], 7]]);
  await revokeRoot(form, 'dev', '/home/dev/missing');
  assert.equal(calls.length, 1);
  await assert.rejects(revokeRoot(form, 'bad\x00alias', '/home/dev/work'), /invalid/);
  await assert.rejects(revokeRoot({ ...form, mutate: async () => false }, 'dev', '/home/dev/work'), /conflict/);

  calls.length = 0;
  await updateWorkspaceHosts(form, 'ws-1', ['prod', 'dev', 'dev']);
  assert.deepEqual(calls, [[[{ op: 'set', path: ['workspaceHosts', 'ws-1'], value: ['dev', 'prod'] }], 7]]);
  await assert.rejects(updateWorkspaceHosts(form, '', ['dev']), /invalid/);
  await assert.rejects(updateWorkspaceHosts(form, 'ws-1', ['bad\x00alias']), /invalid/);

  calls.length = 0;
  await updateSessionHosts(form, 's1', ['prod', 'prod']);
  assert.deepEqual(calls, [[[{ op: 'set', path: ['sessionHosts', 's1'], value: ['prod'] }], 7]]);
  // When legacy sessionExcludedHosts contains entries for this session, updateSessionHosts clears them atomically.
  calls.length = 0;
  const legacyForm = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 9, value: { roots: stored, sessionExcludedHosts: { s1: ['dev'] } } }),
    mutate: async (ops, revision) => { calls.push([json(ops), revision]); return true; },
  };
  await updateSessionHosts(legacyForm, 's1', ['dev']);
  assert.deepEqual(calls, [[
    [{ op: 'set', path: ['sessionHosts', 's1'], value: ['dev'] }, { op: 'set', path: ['sessionExcludedHosts', 's1'], value: [] }],
    9,
  ]]);
  await assert.rejects(updateSessionHosts(form, 'bad session!', ['prod']), /invalid/);
  await assert.rejects(updateSessionHosts({ ...form, mutate: async () => false }, 's1', ['prod']), /conflict/);
});

test('runtime isolates per-session SSH host configs and invalidates sibling sessions on update', async () => {
  const { createRuntime } = sandbox(async url => {
    const sid = new URL(url).searchParams.get('sessionId');
    if (sid === 's1') return Response.json(config);
    if (sid === 's2') return Response.json({ ...config, hosts: [], access: { ...config.access, sessionId: 's2', sessionHosts: [], effectiveHosts: [] } });
    return Response.json({ ...config, hosts: [], access: null });
  });
  const sidebar = { ...service(), isTabEnabled: () => true, openTab() {}, nativePathTabs: () => [], activateTab() {} };
  const runtime = createRuntime(sidebar);
  runtime.loadConfig('s1');
  runtime.loadConfig('s2');
  await sleep(10);
  assert.deepEqual(json(runtime.sessionSnapshot('s1').config.hosts), [{ alias: 'dev', roots: [scoped.root] }]);
  assert.deepEqual(json(runtime.sessionSnapshot('s2').config.hosts), []);
  assert.equal(runtime.sessionSnapshot('s1').loading, false);
  // s1 can open editor on dev; s2 is denied because dev is not enabled in s2.
  runtime.openEditor({ sessionId: 's1' }, scoped);
  assert.throws(() => runtime.openEditor({ sessionId: 's2' }, scoped), /denied/);
  runtime.invalidateSessions('s1');
  assert.equal(runtime.sessionSnapshot('s1').config.hosts.length, 1);
  assert.equal(runtime.sessionSnapshot('s2').config, undefined);
  runtime.dispose();
});

test('inbox confirmation receipt is one-shot and bound to exact URL, token and session', () => {
  const runtime = sandbox().createRuntime(service());
  const href = createLinkCodec().format(scoped, config.desktopLinkPort);
  const receipt = { id: 'one-shot', href };
  runtime.receipts.set('s1', receipt);
  assert.equal(runtime.linkReceipt('s2', href, receipt.id), undefined);
  assert.equal(runtime.linkReceipt('s1', href, 'wrong'), undefined);
  assert.equal(runtime.linkReceipt('s1', href + '-other', receipt.id), undefined);
  assert.equal(runtime.linkReceipt('s1', href, receipt.id), receipt);
  assert.equal(runtime.claimReceipt('s1', receipt), true);
  assert.equal(runtime.claimReceipt('s1', receipt), false);
  assert.equal(runtime.linkReceipt('s1', href, receipt.id), undefined);
});

test('context menu opens at the cursor and stays inside the viewport', () => {
  const { placeContextMenu } = sandbox();
  assert.deepEqual(json(placeContextMenu(200, 180, 160, 170, 800, 600)), { left: 200, top: 180 });
  assert.deepEqual(json(placeContextMenu(793, 594, 160, 170, 800, 600)), { left: 634, top: 424 });
  assert.deepEqual(json(placeContextMenu(0, 1, 160, 170, 800, 600)), { left: 6, top: 6 });
});

test('preview addresses pair a native resource with the exact initiating session and path', () => {
  const { matchingResourceTabs } = sandbox();
  const cwd = 'C:/Temp';
  const names = ['原生 1 #.md', '原生 2 #.pdf'];
  const files = names.map(name => cwd + '/' + name);
  const [md, pdf] = names.map(encodeURIComponent);
  const address = 'dsh-resource://file/session/hello/';
  const records = [
    { sessionId: 'hello', kind: 'editor', contentId: address + md },
    { sessionId: 'hello', kind: 'text', contentId: address + 'C:/Temp/' + pdf },
    { sessionId: 'other', kind: 'text', contentId: address + 'C:/Temp/' + pdf },
    { sessionId: 'hello', kind: 'other', contentId: address + 'C:/Temp/else/' + pdf },
    // A tab of another session that shows this session's file is not this session's tab.
    { sessionId: 'elsewhere', kind: 'text', contentId: address + 'C:/Temp/' + pdf },
  ];
  assert.deepEqual(json([...matchingResourceTabs(records, { sessionId: 'hello', cwd, files })]), [[files[0], 'editor'], [files[1], 'text']]);
  assert.equal(matchingResourceTabs([records[2]], { sessionId: 'hello', cwd, files }).size, 0);
  assert.equal(matchingResourceTabs(undefined, { sessionId: 'hello', cwd, files }).size, 0);
  // A relative address is resolved against the session cwd it was opened from.
  assert.equal(matchingResourceTabs([{ sessionId: 'hello', kind: 'editor', contentId: address + 'docs/a.md' }],
    { sessionId: 'hello', cwd: 'C:/Temp', files: ['C:/Temp/docs/a.md'] }).size, 1);
});

test('view id and claims survive a refresh in this window only, and never store remote content', () => {
  const { createPreviewStore } = sandbox();
  const storage = storageStub();
  const store = createPreviewStore(storage);
  const first = store.viewId();
  assert.match(first, UUID);
  assert.equal(store.viewId(), first);
  assert.equal(createPreviewStore(storage).viewId(), first);
  const claim = { sessionId: 's1', previewId: uuid('a'), localPath: '/tmp/copy.md', state: 'open', cwd: 'C:/w' };
  store.save([claim]);
  assert.deepEqual(json(createPreviewStore(storage).claims()), [claim]);
  assert.deepEqual([...storage.map.keys()].sort(), ['dsh-better-ssh:preview-claims-v1', 'dsh-better-ssh:preview-view-v1']);
  // Only ids and local paths are persisted: nothing read from the remote file is here.
  assert.deepEqual(Object.keys(JSON.parse(storage.map.get('dsh-better-ssh:preview-claims-v1'))[0]).sort(),
    ['cwd', 'localPath', 'previewId', 'sessionId', 'state']);
  store.save([]);
  assert.equal(storage.map.has('dsh-better-ssh:preview-claims-v1'), false);
  // Junk is dropped instead of being replayed at the Host.
  storage.setItem('dsh-better-ssh:preview-claims-v1', JSON.stringify([claim, { previewId: 'nope' }, null,
    { ...claim, previewId: uuid('b'), state: 'gone' }]));
  assert.deepEqual(json(createPreviewStore(storage).claims()).map(entry => entry.previewId), [claim.previewId]);
  // A restricted storage degrades to this page: same id in memory, nothing persisted.
  const blocked = { getItem() { throw Error('denied'); }, setItem() { throw Error('denied'); }, removeItem() { throw Error('denied'); } };
  const restricted = createPreviewStore(blocked);
  assert.match(restricted.viewId(), UUID);
  restricted.save([claim]);
  assert.deepEqual(json(restricted.claims()), [claim]);
  // A live claim carries a timer handle, which is not serializable: the projection
  // must keep only what a refresh can replay, or the save silently loses every claim.
  const live = { ...claim, version: 'v9', timer: setTimeout(() => {}, 1000), restored: true };
  store.save([live]);
  clearTimeout(live.timer);
  assert.deepEqual(JSON.parse(storage.map.get('dsh-better-ssh:preview-claims-v1')), [claim]);
  assert.deepEqual(json(createPreviewStore(storage).claims()), [claim]);
});

test('a preview claim survives hiding and other sessions but releases after the last close', async () => {
  const id = uuid('a');
  const calls = [];
  const { createPreviewClient, createPreviewStore } = sandbox(async (url, options) => {
    calls.push([url.slice(url.indexOf('api/')), JSON.parse(options.body)]);
    return url.endsWith('/preview/open')
      ? Response.json({ ok: true, result: { previewId: id, localPath: '/tmp/copy #1.md', version: 'v1' } })
      : Response.json({ ok: true, result: { active: [id] } });
  });
  const window = previewWindow({});
  const store = createPreviewStore(storageStub());
  const scope = { sessionId: 's1', cwd: 'C:/work' };
  const client = createPreviewClient(window.service, window.sidebarRight, { store, claimTimeout: 5_000 });
  assert.equal(client.enabled, true);
  const claim = await client.open(scope, scoped);
  assert.deepEqual(calls, [['api/dsh-better-ssh/v1/preview/open',
    { sessionId: 's1', viewId: store.viewId(), alias: scoped.alias, path: scoped.path }]]);
  assert.deepEqual(window.opened, [['/tmp/copy #1.md', scope]]);
  assert.equal(claim.state, 'pending');
  const record = { sessionId: 's1', kind: 'editor', contentId: addressFor('s1', '/tmp/copy #1.md') };
  window.inventory.set([record]);
  assert.equal(calls.length, 1);
  assert.deepEqual(claimStates(client), ['open']);
  // A tab the sidebar did not hand back yet is not a close: no lease traffic at all.
  window.inventory.set([record, { ...record, kind: 'text' }]);
  assert.equal(calls.length, 1);
  // Another session's tab showing the same copy is not this session's tab.
  window.inventory.set([{ ...record, sessionId: 's2' }]);
  // The release is posted on the window's lease queue, never synchronously.
  await sleep(5);
  assert.deepEqual(json(calls[1]), ['api/dsh-better-ssh/v1/preview/leases',
    { viewId: store.viewId(), leases: [{ sessionId: 's1', previewId: id, action: 'release' }] }]);
  assert.deepEqual(json(client.claims()), []);
  assert.equal(calls.length, 2);
  client.dispose();
});

test('a duplicated preview focuses the tab it already has and mints no second copy', async () => {
  const id = uuid('b');
  const calls = [];
  const { createPreviewClient, createPreviewStore } = sandbox(async (url, options) => {
    calls.push([url.slice(url.indexOf('preview/')), JSON.parse(options.body)]);
    return url.endsWith('/preview/open')
      ? Response.json({ ok: true, result: { previewId: id, localPath: '/tmp/same.pdf', version: 'v2' } })
      : Response.json({ ok: true, result: { active: [id] } });
  });
  const window = previewWindow({});
  const client = createPreviewClient(window.service, window.sidebarRight, { store: createPreviewStore(storageStub()) });
  const scope = { sessionId: 's1' };
  await client.open(scope, scoped);
  await client.open(scope, scoped);
  // Same file, same version: the Host answers one id, and the second open only focuses it.
  assert.deepEqual(window.opened.map(([path]) => path), ['/tmp/same.pdf', '/tmp/same.pdf']);
  assert.equal(client.claims().length, 1);
  assert.deepEqual(calls.map(([path]) => path), ['preview/open', 'preview/open']);
  client.dispose();
});

test('a claim the sidebar never shows expires, is released, and says why', async () => {
  const id = uuid('c');
  const leases = [];
  const { createPreviewClient, createPreviewStore } = sandbox(async (url, options) => {
    if (url.endsWith('/preview/open')) return Response.json({ ok: true, result: { previewId: id, localPath: '/tmp/late.docx', version: 'v1' } });
    leases.push(JSON.parse(options.body));
    return Response.json({ ok: true, result: { active: [] } });
  });
  const window = previewWindow({});
  const client = createPreviewClient(window.service, window.sidebarRight, { store: createPreviewStore(storageStub()), claimTimeout: 20 });
  await client.open({ sessionId: 's1' }, scoped);
  assert.equal(client.snapshot().error, null);
  await sleep(60);
  assert.deepEqual(json(client.snapshot().error), { sessionId: 's1', code: 'previewTimeout' });
  assert.deepEqual(json(client.claims()), []);
  assert.equal(leases.length, 1);
  assert.deepEqual(leases[0].leases, [{ sessionId: 's1', previewId: id, action: 'release' }]);
  client.dispose();
});

test('a periodic keep renews open claims and drops the ones the Host no longer holds', async () => {
  const kept = uuid('d');
  const gone = uuid('e');
  const bodies = [];
  let issued = 0;
  const { createPreviewClient, createPreviewStore } = sandbox(async (url, options) => {
    const body = JSON.parse(options.body);
    bodies.push([url.slice(url.indexOf('preview/')), body]);
    if (url.endsWith('/preview/open')) {
      const previewId = issued++ === 0 ? kept : gone;
      return Response.json({ ok: true, result: { previewId, localPath: '/tmp/' + previewId + '.md', version: 'v1' } });
    }
    return Response.json({ ok: true, result: { active: [kept] } });
  });
  const window = previewWindow({});
  const client = createPreviewClient(window.service, window.sidebarRight, { store: createPreviewStore(storageStub()), keepInterval: 25 });
  await client.open({ sessionId: 's1' }, scoped);
  await client.open({ sessionId: 's1' }, { ...scoped, path: scoped.root + '/报告 2.md' });
  window.inventory.set([kept, gone].map(previewId => ({ sessionId: 's1', kind: 'editor',
    contentId: addressFor('s1', '/tmp/' + previewId + '.md') })));
  assert.equal(client.claims().length, 2);
  await sleep(90);
  const keep = bodies.filter(([path]) => path === 'preview/leases').map(([, body]) => body)
    .find(body => body.leases.some(lease => lease.action === 'keep'));
  assert.deepEqual(keep.leases.map(lease => lease.action), ['keep', 'keep']);
  assert.ok(keep.leases.every(lease => UUID.test(lease.previewId)));
  assert.deepEqual(json(client.claims().map(claim => claim.previewId)), [kept]);
  client.dispose();
});

test('a refreshed window re-claims what it opened instead of reopening tabs', async () => {
  const id = uuid('f');
  const bodies = [];
  const { createPreviewClient, createPreviewStore } = sandbox(async (url, options) => {
    bodies.push([url.slice(url.indexOf('preview/')), JSON.parse(options.body)]);
    return Response.json({ ok: true, result: { active: [id] } });
  });
  const window = previewWindow({});
  const storage = storageStub();
  const store = createPreviewStore(storage);
  store.save([{ sessionId: 's1', previewId: id, localPath: '/tmp/restored.md', state: 'open', cwd: 'C:/work' }]);
  const client = createPreviewClient(window.service, window.sidebarRight, { store, restoreTimeout: 5_000 });
  await sleep(10);
  assert.deepEqual(bodies[0], ['preview/leases', { viewId: store.viewId(),
    leases: [{ sessionId: 's1', previewId: id, action: 'claim' }] }]);
  assert.equal(client.claims().length, 1);
  assert.deepEqual(window.opened, []);
  window.inventory.set([{ sessionId: 's1', kind: 'editor', contentId: addressFor('s1', '/tmp/restored.md') }]);
  assert.deepEqual(claimStates(client), ['open']);
  client.dispose();
});

test('a disabled editor type is refused instead of opening a silent no-op tab', async () => {
  let requested = 0;
  const { createPreviewClient, createPreviewStore } = sandbox(async () => {
    requested++;
    return Response.json({ ok: true, result: {} });
  });
  const window = previewWindow({ isTabEnabled: () => false });
  const client = createPreviewClient(window.service, window.sidebarRight, { store: createPreviewStore(storageStub()) });
  assert.equal(client.enabled, true);
  await assert.rejects(client.open({ sessionId: 's1' }, scoped), /editor_disabled/);
  assert.equal(requested, 0);
  assert.deepEqual(window.opened, []);
  client.dispose();
});

test('a window without the native tab list falls back to a plain failure, not a blind open', async () => {
  const { createPreviewClient, createPreviewStore } = sandbox();
  const client = createPreviewClient({ hostRouteUrl: path => 'dsh-app://app' + path, openFile() {} }, undefined,
    { store: createPreviewStore(storageStub()) });
  assert.equal(client.enabled, false);
  await assert.rejects(client.open({ sessionId: 's1' }, scoped), /unavailable/);
  client.dispose();
});

test('an authorized preview the native viewer cannot show offers a download, never the editor', () => {
  const { previewFailure, linkAction, previewIssues } = sandbox();
  for (const code of ['unsupported', 'too_large', 'unavailable', 'binary']) {
    assert.equal(previewIssues.has(code), true);
    assert.equal(previewFailure(Error(code)), 'download');
  }
  assert.equal(previewFailure(Error('editor_disabled')), 'editorDisabled');
  assert.equal(previewFailure(Error('denied')), 'error_denied');
  assert.equal(previewFailure(Error('conflict')), 'error_conflict');
  assert.equal(linkAction({ kind: 'file' }), 'preview');
  assert.equal(linkAction({ kind: 'dir' }), 'locate');
});


test('remote tree double-click uses the same native preview client; original editing is a separate menu action', async t => {
  const fetches = [];
  const edits = [];
  const id = uuid('a');
  const localPath = 'C:/Temp/preview/报告 #1.md';
  const scope = { sessionId: 's1' };
  const ui = previewWindow();
  const actions = [];
  let states = [];
  let stateIndex = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useMemo: make => make(), useEffect: effect => actions.push(effect), useRef: current => ({ current }),
    useState(initial) {
      const index = stateIndex++;
      return [index in states ? states[index] : typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useSyncExternalStore: (_, snapshot) => snapshot(),
  };
  const { createRemoteCard, createPreviewClient, createPreviewStore, RemoteTree } = sandbox(async (url, options) => {
    fetches.push([new URL(url).pathname.split('/v1/').at(-1), JSON.parse(options.body)]);
    return opResult({ previewId: id, localPath, version: 'v1' });
  }, undefined, react);
  const preview = createPreviewClient(ui.service, ui.sidebarRight, { store: createPreviewStore(storageStub()) });
  t.after(() => preview.dispose());
  const runtime = { subscribe() {}, snapshot: () => ({ config }), parseLink: () => null,
    trash: new Map(), api: { url: () => '/not-used' }, openEditor: (...args) => edits.push(args), };
  const tKey = key => key;
  const card = createRemoteCard(runtime, ui.service, tKey, () => {}, undefined, preview)({ scope, tab: { path: '' } });
  function find(element, predicate) {
    if (Array.isArray(element)) {
      for (const child of element) { const hit = find(child, predicate); if (hit) return hit; }
    } else if (element && typeof element === 'object') {
      if (predicate(element)) return element;
      return find(element.children, predicate);
    }
  }
  states = [{ ...scoped, path: scoped.root }];
  const tree = find(card.type(card.props), node => node.type === RemoteTree);
  assert.equal(typeof tree.props.onPreview, 'function');
  stateIndex = 0;
  actions.length = 0;
  const name = scoped.path.split('/').pop();
  const node = { name, kind: 'file', version: 'v1', path: scoped.path };
  states = [new Set([scoped.root]), { [scoped.root]: { entries: [node] } }, scoped.path, { node, x: 40, y: 50 }];
  const view = tree.type(tree.props);
  t.after(actions[0]()); // first tree effect owns the request's AbortSignal
  const row = find(view, element => typeof element.props?.onDoubleClick === 'function' && element.props?.title === scoped.path);
  assert.ok(row);
  row.props.onDoubleClick();
  await sleep(0);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0][0], 'preview/open');
  assert.deepEqual(fetches[0][1], { sessionId: 's1', viewId: fetches[0][1].viewId, alias: scoped.alias, path: scoped.path });
  assert.deepEqual(ui.opened, [[localPath, scope]]);
  assert.deepEqual(edits, []);
  const edit = find(view, element => element.props?.role === 'menuitem' && element.children[0] === 'editRemoteFile');
  assert.ok(edit);
  edit.props.onClick();
  assert.deepEqual(json(edits), [[scope, scoped]]);
  assert.equal(fetches.length, 1);
  assert.equal(find(view, element => element.type === 'button' && element.children?.[0] === 'actions'), undefined);
});

test('copy paths without losing characters or including the authorization root in the relative path', async () => {
  const copied = [];
  const { copyTargetPath } = sandbox(undefined, { async writeText(value) { copied.push(value); } });
  const nested = { ...scoped, path: scoped.root + '/笔记/报告 #1.md' };
  await copyTargetPath(nested, true);
  await copyTargetPath(nested, false);
  await copyTargetPath({ ...scoped, root: '/' }, true);
  await copyTargetPath({ ...scoped, path: scoped.root }, true);
  await assert.rejects(copyTargetPath({ ...scoped, path: scoped.root + '-outside' }, true), /invalid/);
  assert.deepEqual(copied, ['笔记/报告 #1.md', nested.path, scoped.path.slice(1), '.']);
  const blocked = sandbox(undefined, { async writeText() { throw Error('clipboard blocked'); } });
  await assert.rejects(blocked.copyTargetPath(scoped, false), /clipboard blocked/);
});

test('rename resolves only a sibling destination, with a basename input', () => {
  const { renameDestination } = sandbox();
  const nested = { ...scoped, path: scoped.root + '/docs/报告 #1.md' };
  assert.equal(renameDestination(nested, '更新 2.md'), scoped.root + '/docs/更新 2.md');
  assert.equal(renameDestination(nested, '报告 #1.md'), nested.path);
  for (const name of ['', '.', '..', '../moved', 'sub/file', '/tmp/file', '.dsh-better-ssh', '\0bad']) {
    assert.throws(() => renameDestination(nested, name), /invalid/);
  }
  assert.throws(() => renameDestination({ ...scoped, path: scoped.root }, 'rename-root'), /invalid/);
});

test('mutations carry UUIDs; upload streams the exact File without version, download is URL only', async () => {
  const calls = [];
  const uploadFile = new File(['é'], '报告 #1.md');
  const { createApi } = sandbox(async (url, options) => { calls.push([url, options]); return opResult({ path: scoped.path }); });
  const api = createApi(service());
  await api.mutate('create', scoped, { kind: 'file' });
  await api.mutate('move', scoped, { destination: scoped.root + '/new', expectedVersion: 'v1' });
  await api.mutate('trash', scoped, { expectedVersion: 'v2' });
  await api.mutate('restore', scoped, { trashId: 'gone' });
  await api.mutate('deletePermanent', scoped, { expectedVersion: 'v3' });
  await api.upload(scoped, uploadFile);
  const ops = calls.slice(0, 5).map(([, req]) => JSON.parse(req.body));
  assert.deepEqual(ops.map(op => op.action), ['create', 'move', 'trash', 'restore', 'deletePermanent']);
  assert.deepEqual(ops.map(op => op.path), Array(5).fill(scoped.path));
  assert.equal(ops[4].expectedVersion, 'v3');
  assert.equal(ops[1].destination, scoped.root + '/new');
  assert.equal(ops[2].expectedVersion, 'v2');
  assert.equal(ops[3].trashId, 'gone');
  const [uploadUrl, uploaded] = calls.at(-1);
  assert.equal(uploaded.body, uploadFile);
  assert.equal(uploaded.method, 'POST');
  assert.equal(uploaded.headers, undefined);
  const params = new URL(uploadUrl).searchParams;
  assert.equal(params.get('size'), '2');
  assert.equal(params.get('path'), scoped.path);
  assert.equal(params.has('expectedVersion'), false);
  const ids = [...ops.map(op => op.operationId), params.get('operationId')];
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => /^[0-9a-f-]{36}$/i.test(id)));
  assert.equal(new URL(api.url('download', scoped)).searchParams.get('path'), scoped.path);
  assert.equal(calls.length, 6);
});

test('search passes mode and abort signal to Host fetch', async () => {
  const controller = new AbortController();
  const { createApi } = sandbox((_, options) => {
    assert.deepEqual(JSON.parse(options.body), { action: 'search', ...scoped, query: '报告', searchMode: 'content' });
    assert.equal(options.signal, controller.signal);
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  });
  const active = createApi(service()).op('search', scoped, { query: '报告', searchMode: 'content' }, controller.signal);
  controller.abort();
  await assert.rejects(active, { name: 'AbortError' });
});

test('checks byte-page progress and version; compare-and-swap errors keep isolated drafts', async () => {
  const doc = { text: 'a\n新', version: 'v1' };
  let code = 'conflict';
  const { createApi, readPage, saveDraft, draftKey, keepEndings } = sandbox(async (_, options) => {
    const input = JSON.parse(options.body);
    assert.equal(input.expectedVersion, 'v1');
    if (input.action === 'read') return opResult(input.offset === 0
      ? { offset: 0, nextOffset: 3, eof: false, size: 1048580, text: '新', version: 'v1' }
      : { offset: 3, nextOffset: 3, eof: false, size: 1048580, text: '', version: 'v1' });
    assert.equal(input.action, 'save');
    assert.equal(input.text, doc.text);
    assert.match(input.operationId, /^[0-9a-f-]{36}$/i);
    if (code) return opError(code);
    return opResult({ path: scoped.path, version: 'v2' });
  });
  const api = createApi(service());
  assert.equal((await readPage(api, scoped, 0, 'v1')).nextOffset, 3);
  await assert.rejects(readPage(api, scoped, 3, 'v1'), /unavailable/);
  const first = draftKey('s1', scoped);
  const otherSession = draftKey('s2', scoped);
  const otherRoot = draftKey('s1', { ...scoped, root: '/home/dev' });
  const drafts = new Map([[first, { doc }], [otherSession, { doc }], [otherRoot, { doc }]]);
  await assert.rejects(saveDraft(api, drafts, first, scoped, { ...doc, text: '新'.repeat(350000) }), /too_large/);
  await assert.rejects(saveDraft(api, drafts, first, scoped, doc), /conflict/);
  assert.equal(drafts.get(first).doc, doc);
  code = null;
  assert.deepEqual(json(await saveDraft(api, drafts, first, scoped, doc)), { ...doc, version: 'v2', size: 5 });
  assert.deepEqual([...drafts.keys()], [otherSession, otherRoot]);
  assert.equal(keepEndings('a\r\nb\nc\r\n', 'a\nB\nc\n'), 'a\r\nB\nc\r\n');
  assert.equal(keepEndings('a\r\nb\r\n', 'a\nx\nb\n'), 'a\r\nx\r\nb\r\n');
});

test('native editor container focuses once and holds distinct per-scope remote editor tabs', async () => {
  const { createRuntime, editorPath, parseEditorPath } = sandbox(async () => Response.json({ ...config,
    hosts: [{ alias: scoped.alias, roots: [scoped.root, '/home/dev'] }] }));
  const opened = [];
  const activated = [];
  const native = [];
  const sidebar = { ...service(), isTabEnabled: () => true,
    openTab(seed, scope) { opened.push([seed, scope]); }, nativePathTabs: () => native,
    activateTab(id, scope) { activated.push([id, scope]); },
    openFile() { throw Error('must not use local file API'); },
  };
  const runtime = createRuntime(sidebar);
  await ready(runtime);
  const scope = { sessionId: 's1' };
  runtime.openEditor(scope, scoped);
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0].target, 'right');
  assert.equal(opened[0][0].meta, undefined);
  assert.deepEqual(json(parseEditorPath(opened[0][0].path)), scoped);
  native.push({ sessionId: 's1', scopeSessionId: 's2', id: 'wrong', path: editorPath(scoped) },
    { sessionId: 's1', scopeSessionId: 's1', id: 's1-tab', path: editorPath(scoped) });
  runtime.openEditor(scope, scoped);
  assert.deepEqual(activated, [['s1-tab', scope]]);
  runtime.openEditor({ sessionId: 's2' }, scoped);
  const second = { ...scoped, root: '/home/dev' };
  runtime.openEditor(scope, second, 47);
  assert.equal(opened.length, 2);
  assert.equal(runtime.editorSnapshot('s1').landing.line, 47);
  assert.equal(runtime.editorSnapshot('s1').tabs.length, 2);
  assert.equal(runtime.editorSnapshot('s2').tabs.length, 1);
  assert.equal(runtime.editorSnapshot('s1').path, editorPath(second));
  runtime.selectEditor('s1', editorPath(scoped));
  assert.equal(runtime.editorSnapshot('s1').path, editorPath(scoped));
  runtime.closeEditor('s1', editorPath(scoped));
  assert.equal(runtime.editorSnapshot('s1').path, editorPath(second));
  assert.equal(runtime.editorSnapshot('s2').path, editorPath(scoped));
  assert.equal(parseEditorPath('/a/local/file'), null);
  assert.equal(parseEditorPath(editorPath({ ...scoped, path: '/unauthorized' })), null);
  runtime.dispose();
});

test('tree expands only visible dirs and can place a confirmed path omitted by a listing', () => {
  const { directoryTrail, listedEntries, visibleTree } = sandbox();
  const picked = scoped.root + '/missing/nested';
  assert.throws(() => directoryTrail(scoped.root, '/wrong'), /invalid/);
  const dirs = directoryTrail(scoped.root, picked);
  const rootList = { entries: listedEntries(scoped.alias, scoped.root, [
    { name: 'b', kind: 'file' }, { name: 'folder', kind: 'dir' }, { name: '../forged', kind: 'file' },
  ]), truncated: true };
  const lists = { [scoped.root]: rootList, [scoped.root + '/folder']: { entries: [{ name: 'hidden', kind: 'file' }] } };
  assert.deepEqual(json(dirs), [scoped.root, scoped.root + '/missing', picked]);
  const rows = visibleTree(scoped.root, lists, new Set(dirs), dirs);
  assert.deepEqual(json(rows.map(row => row.name)), ['work', 'folder', 'b', 'missing', 'nested']);
  assert.deepEqual(json(visibleTree(scoped.root, lists, new Set(), dirs).map(row => row.name)), ['work']);
});

test('taken-over remote_file_link clicks stop propagation before MarkdownAnchor opens a browser tab', async () => {
  function node(extra = {}) {
    const capture = new Map();
    const bubble = new Map();
    return {
      ...extra,
      addEventListener(type, fn, useCapture) {
        const map = useCapture ? capture : bubble;
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn, useCapture) {
        (useCapture ? capture : bubble).get(type)?.delete(fn);
      },
      listeners(type, useCapture) { return [...((useCapture ? capture : bubble).get(type) ?? [])]; },
    };
  }
  const documentNode = node();
  const documentElement = node({ parent: documentNode });
  const root = node({ parent: documentElement });
  documentNode.documentElement = documentElement;

  let tabEnabled = true;
  let suspended = false;
  const opened = [];
  const tabs = new Map();
  const disposers = [];
  const { plugin } = sandbox(async () => Response.json(config), undefined, {}, { document: documentNode });
  const ctx = {
    locale: { bind: () => text => text, register: () => () => {} },
    betterSidebar: {
      ...service(),
      isTabEnabled: () => tabEnabled,
      registerTab(tab) { tabs.set(tab.id, tab); return () => tabs.delete(tab.id); },
    },
    slots: { inject: () => {}, register: () => {} },
    effect(fn) { disposers.push(fn()); },
    layout: { selectPanel() {} },
  };
  plugin.apply(ctx);
  await new Promise(resolve => setImmediate(resolve));

  const card = tabs.get('dsh-better-ssh:remote-files');
  // Simulate dsh-better-sidebar's document-capture listener (preventDefault without stopPropagation).
  documentNode.addEventListener('click', event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.defaultPrevented || suspended || !tabEnabled) return;
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor || !card.urlTarget(new URL(anchor.href))) return;
    event.preventDefault();
    opened.push(['sidebar', anchor.href]);
  }, true);
  // Simulate DSH MarkdownAnchor (iK) in React's #root bubble listener ignoring defaultPrevented.
  root.addEventListener('click', event => {
    const anchor = event.target?.closest?.('a[href]');
    if (anchor) opened.push(['browser', anchor.href, event.defaultPrevented]);
  }, false);

  function clickAnchor(href, init = {}) {
    const anchor = node({ parent: root, href, closest: sel => sel === 'a[href]' ? anchor : null });
    const span = node({ parent: anchor, closest: sel => sel === 'a[href]' ? anchor : null });
    const chain = [documentNode, documentElement, root, anchor, span];
    let propagationStopped = false;
    const event = {
      button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
      ...init,
      target: span,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { propagationStopped = true; },
    };
    for (const current of chain) {
      if (propagationStopped) break;
      for (const fn of current.listeners('click', true)) fn(event);
    }
    for (const current of [...chain].reverse()) {
      if (propagationStopped) break;
      for (const fn of current.listeners('click', false)) fn(event);
    }
    return { event, propagationStopped };
  }

  const remoteHref = createLinkCodec().format(scoped, config.desktopLinkPort);
  const plain = clickAnchor(remoteHref);
  assert.equal(plain.event.defaultPrevented, true);
  assert.equal(plain.propagationStopped, true);
  assert.deepEqual(opened.splice(0), [['sidebar', remoteHref]]);

  const modified = clickAnchor(remoteHref, { ctrlKey: true });
  assert.equal(modified.event.defaultPrevented, false);
  assert.equal(modified.propagationStopped, false);
  assert.deepEqual(opened.splice(0), [['browser', remoteHref, false]]);

  const externalHref = 'https://example.com/docs';
  const external = clickAnchor(externalHref);
  assert.equal(external.propagationStopped, false);
  assert.deepEqual(opened.splice(0), [['browser', externalHref, false]]);

  suspended = true;
  const whileSuspended = clickAnchor(remoteHref);
  assert.equal(whileSuspended.event.defaultPrevented, false);
  assert.equal(whileSuspended.propagationStopped, false);
  assert.deepEqual(opened.splice(0), [['browser', remoteHref, false]]);
  suspended = false;

  tabEnabled = false;
  const whileDisabled = clickAnchor(remoteHref);
  assert.equal(whileDisabled.propagationStopped, false);
  assert.deepEqual(opened.splice(0), [['browser', remoteHref, false]]);
  tabEnabled = true;

  for (const dispose of disposers.reverse()) dispose();
  assert.equal(documentElement.listeners('click', true).length, 0);

  // Non-desktop Web sessions never run stopTakenOverLinkClick's Electron propagation guard.
  const webDoc = node();
  webDoc.documentElement = node({ parent: webDoc });
  const web = sandbox(async () => Response.json(config), undefined, {}, {
    document: webDoc,
    window: { location: new URL('http://127.0.0.1:61750/') },
  });
  const webDisposers = [];
  web.plugin.apply({
    ...ctx,
    effect(fn) { webDisposers.push(fn()); },
  });
  assert.equal(webDoc.documentElement.listeners('click', true).length, 1);
  let webStopped = false;
  assert.equal(web.stopTakenOverLinkClick({
    button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    defaultPrevented: true,
    target: { closest: () => ({ href: remoteHref }) },
    stopPropagation() { webStopped = true; },
  }, web.createRuntime(service()), ctx.betterSidebar), false);
  assert.equal(webStopped, false);
  for (const dispose of webDisposers.reverse()) dispose();
  assert.equal(webDoc.documentElement.listeners('click', true).length, 0);
});

test('HostAccessPanel exposes workspace allowlist and strict-subset session narrowing toggles', async () => {
  const mutations = [];
  let updated = 0;
  let stateIndex = 0;
  let states = [];
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useMemo: make => make(),
    useEffect: () => {},
    useRef: current => ({ current }),
    useState(initial) {
      const index = stateIndex++;
      return [index in states ? states[index] : typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useSyncExternalStore: (_, snapshot) => snapshot(),
  };
  const { HostAccessPanel, RootGrant } = sandbox(undefined, undefined, react);
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 3, value: { roots: { dev: ['/home/dev/work', '/home/dev/extra'] } } }),
    mutate: async (ops, revision) => { mutations.push([json(ops), revision]); return true; },
  };
  function collect(element, predicate, out = []) {
    if (Array.isArray(element)) {
      for (const child of element) collect(child, predicate, out);
    } else if (element && typeof element === 'object') {
      if (predicate(element)) out.push(element);
      collect(element.children, predicate, out);
    }
    return out;
  }

  const access = {
    sessionId: 's1', valid: true, workspaceKey: 'ws-1', workspaceLabel: 'Workspace 1', policyValid: true,
    allHosts: ['dev', 'gpu', 'prod'], workspaceHosts: ['dev', 'gpu'], sessionHosts: ['dev'], effectiveHosts: ['dev'],
  };
  // Collapsed header keeps hostAccessTitle itself as the single aria-expanded toggle button (no separate manageHosts button).
  stateIndex = 0;
  states = [false];
  const collapsedTree = HostAccessPanel({ form, access, t: key => key, onUpdated: () => { updated++; } });
  assert.equal(collect(collapsedTree, node => node.props?.role === 'group').length, 0);
  const headerToggle = collect(collapsedTree, node => node.type === 'button' && node.props?.['aria-expanded'] === false);
  assert.equal(headerToggle.length, 1);
  assert.ok(collect(headerToggle[0], node => node.type === 'strong' && node.children?.[0] === 'hostAccessTitle').length === 1);
  assert.equal(collect(collapsedTree, node => node.type === 'button' && ['manageHosts', 'hideHosts'].includes(node.children?.[0])).length, 0);

  // Expanded panel shows primary session open hosts (with one-click workspace+session unlock) and workspace allowlist.
  stateIndex = 0;
  states = [true];
  const tree = HostAccessPanel({ form, access, t: key => key, onUpdated: () => { updated++; } });
  const groups = collect(tree, node => node.props?.role === 'group');
  assert.equal(groups.length, 2);
  assert.equal(collect(tree, node => node.type === 'button' && node.props?.['aria-expanded'] !== undefined).length, 1);
  const sessionGroup = groups.find(g => g.props?.['aria-label'] === 'sessionAccessTitle');
  const wsGroup = groups.find(g => g.props?.['aria-label'] === 'workspaceAccessTitle');
  assert.ok(sessionGroup);
  assert.ok(wsGroup);
  const labelText = label => typeof label.children[1] === 'string' ? label.children[1] : label.children[1]?.children?.[0];
  const wsLabels = collect(wsGroup, node => node.type === 'label').map(labelText);
  const sessionLabels = collect(sessionGroup, node => node.type === 'label').map(labelText);
  assert.deepEqual(wsLabels, ['dev', 'gpu', 'prod']);
  assert.deepEqual(sessionLabels, ['dev', 'gpu', 'prod']);

  // Toggle 'prod' on in workspace allowlist independently.
  const wsInputs = collect(wsGroup, node => node.type === 'input');
  assert.deepEqual(wsInputs.map(input => input.props.checked), [true, true, false]);
  wsInputs[2].props.onChange();
  await sleep(0);
  assert.deepEqual(mutations.shift(), [[{ op: 'set', path: ['workspaceHosts', 'ws-1'], value: ['dev', 'gpu', 'prod'] }], 3]);

  // Toggle 'gpu' on in current session (already in workspaceHosts -> updates sessionHosts only).
  const sessionInputs = collect(sessionGroup, node => node.type === 'input');
  assert.deepEqual(sessionInputs.map(input => input.props.checked), [true, false, false]);
  sessionInputs[1].props.onChange();
  await sleep(0);
  assert.deepEqual(mutations.shift(), [[{ op: 'set', path: ['sessionHosts', 's1'], value: ['dev', 'gpu'] }], 3]);

  // Toggle 'prod' on in current session (not yet in workspaceHosts -> atomically unlocks both workspaceHosts and sessionHosts!).
  sessionInputs[2].props.onChange();
  await sleep(0);
  assert.deepEqual(mutations.shift(), [[
    { op: 'set', path: ['workspaceHosts', 'ws-1'], value: ['dev', 'gpu', 'prod'] },
    { op: 'set', path: ['sessionHosts', 's1'], value: ['dev', 'prod'] },
  ], 3]);

  // Toggle 'dev' off in current session.
  sessionInputs[0].props.onChange();
  await sleep(0);
  assert.deepEqual(mutations.shift(), [[{ op: 'set', path: ['sessionHosts', 's1'], value: [] }], 3]);

  // Click lockAllSession button to clear session open hosts.
  const lockSession = collect(tree, node => node.type === 'button' && node.children[0] === 'lockAllSession')[0];
  assert.ok(lockSession);
  lockSession.props.onClick();
  await sleep(0);
  assert.deepEqual(mutations.shift(), [[{ op: 'set', path: ['sessionHosts', 's1'], value: [] }], 3]);
  assert.equal(updated, 5);

  // RootGrant offers removeRoot when currentRoot is selected, avoids flex-crushing .brssh-stack, and resets remove mode when currentRoot changes.
  assert.match(artifact, /\.brssh > :not\(\.brssh-child\):not\(\.brssh-editor\)\{flex-shrink:0\}/);
  const revoked = [];
  stateIndex = 0;
  states = [null];
  const rootBar = RootGrant({ form, alias: 'dev', currentRoot: '/home/dev/extra', t: key => key, onRevoked: p => revoked.push(p) });
  assert.ok(collect(rootBar, node => node.type === 'button' && node.children?.[0] === 'addRoot').length === 1);
  assert.ok(collect(rootBar, node => node.type === 'button' && node.children?.[0] === 'removeRoot').length === 1);
  stateIndex = 0;
  states = ['remove'];
  const confirmForm = RootGrant({ form, alias: 'dev', currentRoot: '/home/dev/extra', t: key => key, onRevoked: p => revoked.push(p) });
  assert.equal(confirmForm.props.className, 'brssh-box');
  let escaped = false;
  confirmForm.props.onKeyDown({ key: 'Escape', preventDefault() { escaped = true; } });
  assert.equal(escaped, true);
  await confirmForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(mutations.shift(), [[{ op: 'set', path: ['roots', 'dev'], value: ['/home/dev/work'] }], 3]);
  assert.deepEqual(revoked, ['/home/dev/extra']);
});

test('native DSH file addresses and ssh:// links parse safely without hijacking local Windows or POSIX files', async () => {
  const { parseNativeFileAddress, parseSshLink, matchRemotePath, canOpenRemoteAddress, createRuntime, handleInAppLinkClick } = sandbox(
    async url => url.includes('sessionId=s1') ? Response.json(config) : Response.json({ ...config, hosts: [], access: null }),
  );

  // Native file addresses: remote POSIX paths are parsed; local Windows, relative, UNC, and preview cache paths are ignored.
  assert.deepEqual(json(parseNativeFileAddress('dsh-resource://file/session/s1//home/dev/work/report.md')),
    { scope: 'session', sessionId: 's1', path: '/home/dev/work/report.md' });
  assert.deepEqual(json(parseNativeFileAddress('dsh-resource://file/session/s1//home/dev/work/app.py%3A42')),
    { scope: 'session', sessionId: 's1', path: '/home/dev/work/app.py', line: 42 });
  assert.deepEqual(json(parseNativeFileAddress('dsh-resource://file/session/s1//home/dev/work/app.py#L18')),
    { scope: 'session', sessionId: 's1', path: '/home/dev/work/app.py', line: 18 });
  assert.deepEqual(json(parseNativeFileAddress('dsh-resource://file/absolute/srv/exp/out.pdf')),
    { scope: 'absolute', path: '/srv/exp/out.pdf' });
  assert.equal(parseNativeFileAddress('dsh-resource://file/session/s1/docs/local.md'), null);
  assert.equal(parseNativeFileAddress('dsh-resource://file/session/s1/D:/proj/local.md'), null);
  assert.equal(parseNativeFileAddress('dsh-resource://file/session/s1///server/share/file.md'), null);
  assert.equal(parseNativeFileAddress('dsh-resource://file/absolute/C:/Users/alice/report.pdf'), null);
  assert.equal(parseNativeFileAddress('dsh-resource://file/session/s1//tmp/dsh-better-ssh-preview-v1/run-1/a/x.md'), null);
  assert.equal(parseNativeFileAddress('dsh-resource://file/session/s1//srv/../etc/passwd'), null);

  // ssh:// links preserve host alias case and reject credentials/traversal.
  assert.deepEqual(json(parseSshLink('ssh://Lab-1/srv/project/report.md#L12')), { alias: 'Lab-1', path: '/srv/project/report.md', line: 12 });
  assert.deepEqual(json(parseSshLink('ssh://gpu-node.example.com/home/user/out.pdf')), { alias: 'gpu-node.example.com', path: '/home/user/out.pdf' });
  assert.equal(parseSshLink('ssh://root:pass@lab/srv/a'), null);
  assert.equal(parseSshLink('ssh://lab/srv/../etc/passwd'), null);

  // matchRemotePath classifies authorized matches vs unlocked hosts needing root grant.
  assert.deepEqual(json(matchRemotePath(config, '/home/dev/work/sub/a.md')), {
    authorizedMatches: [{ alias: 'dev', root: '/home/dev/work', path: '/home/dev/work/sub/a.md' }],
    unlockedHosts: ['dev'],
    defaultRoot: '/home/dev/work/sub',
  });
  assert.deepEqual(json(matchRemotePath(config, '/home/dev/other/a.md')), {
    authorizedMatches: [],
    unlockedHosts: ['dev'],
    defaultRoot: '/home/dev/other',
  });

  // canOpenRemoteAddress claims POSIX absolute paths on Windows without touching Windows paths, and stays conservative on POSIX hosts.
  const openedTabs = [];
  const sidebar = { ...service(), getSnapshot: () => ({ sessionId: 's1' }), isTabEnabled: () => true, openTab: (s, sc) => openedTabs.push([s, sc]) };
  const runtime = createRuntime(sidebar);
  runtime.loadConfig('s1');
  await sleep(10);
  const remoteAddr = 'dsh-resource://file/session/s1//home/dev/work/report.md';
  const ungrantedAddr = 'dsh-resource://file/session/s1//home/dev/other/report.md';
  const localWinAddr = 'dsh-resource://file/session/s1/D:/proj/report.md';
  const localPosixInCwd = 'dsh-resource://file/session/s1//Users/me/proj/report.md';
  assert.equal(canOpenRemoteAddress(remoteAddr, runtime, sidebar, true, () => 'D:\\proj'), true);
  assert.equal(canOpenRemoteAddress(ungrantedAddr, runtime, sidebar, true, () => 'D:\\proj'), true);
  assert.equal(canOpenRemoteAddress(localWinAddr, runtime, sidebar, true, () => 'D:\\proj'), false);
  // On macOS/Linux: claims only paths outside local cwd that match an authorized remote root.
  assert.equal(canOpenRemoteAddress(remoteAddr, runtime, sidebar, false, () => '/Users/me/proj'), true);
  assert.equal(canOpenRemoteAddress(ungrantedAddr, runtime, sidebar, false, () => '/Users/me/proj'), false);
  assert.equal(canOpenRemoteAddress(localPosixInCwd, runtime, sidebar, false, () => '/Users/me/proj'), false);

  // In-app ssh:// click intercepts and dispatches autoOpen=true even when clicked repeatedly.
  let prevented = false, stopped = false;
  const sshEvent = {
    button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false,
    target: { closest: () => ({ href: 'ssh://dev/home/dev/work/report.md' }) },
    preventDefault() { prevented = true; this.defaultPrevented = true; },
    stopPropagation() { stopped = true; },
  };
  assert.equal(handleInAppLinkClick(sshEvent, runtime, sidebar), true);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  const firstPending = runtime.pendingLink('s1');
  assert.equal(firstPending.autoOpen, true);
  assert.equal(firstPending.alias, 'dev');
  assert.equal(firstPending.path, '/home/dev/work/report.md');
  assert.equal(runtime.consumeLink('s1', firstPending.seq), true);
  // Repeated click on the exact same link generates a fresh seq and dispatches again.
  sshEvent.defaultPrevented = false;
  assert.equal(handleInAppLinkClick(sshEvent, runtime, sidebar), true);
  assert.ok(runtime.pendingLink('s1').seq > firstPending.seq);
  assert.equal(openedTabs.length, 2);
  runtime.dispose();
});

test('RemoteNativeLauncher auto-previews authorized paths and offers one-click root grant for ungranted paths', async t => {
  const closedTabs = [];
  const previewCalls = [];
  const mutations = [];
  const effects = [];
  let stateIndex = 0;
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useMemo: make => make(),
    useEffect: effect => effects.push(effect),
    useRef: current => ({ current }),
    useState(initial) {
      stateIndex++;
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useSyncExternalStore: (_, snapshot) => snapshot(),
  };
  const { createRemoteNativeLauncher, QuickRootGrant } = sandbox(undefined, undefined, react);
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 9, value: { roots: { dev: ['/home/dev/work'] } } }),
    mutate: async (ops, revision) => { mutations.push([json(ops), revision]); return true; },
  };
  const runtime = {
    subscribe: () => () => {},
    sessionSnapshot: () => ({ config }),
    snapshot: () => ({ config }),
    loadConfig() {},
    invalidateSessions() {},
    api: {
      resolve: async target => ({ alias: target.alias, root: '/home/dev/work', path: target.path, kind: 'file' }),
      url: () => '/download',
    },
  };
  const preview = {
    open: async (scope, target) => { previewCalls.push([scope, target]); return { previewId: uuid('a'), localPath: 'C:/tmp/a.md' }; },
  };
  const sidebarRight = { close: id => closedTabs.push(id) };
  const Launcher = createRemoteNativeLauncher(runtime, service(), key => key, form, preview, sidebarRight);

  // 1) Authorized path triggers immediate preview and closes the launcher tab.
  stateIndex = 0;
  effects.length = 0;
  Launcher({
    sessionId: 's1',
    useTabInfo: () => ({ tab: { id: 'tab-1', contentId: 'dsh-resource://file/session/s1//home/dev/work/report.md', visible: true } }),
  });
  for (const fn of effects) fn();
  await sleep(10);
  assert.deepEqual(json(previewCalls), [[{ sessionId: 's1' }, { alias: 'dev', root: '/home/dev/work', path: '/home/dev/work/report.md', kind: 'file' }]]);
  assert.deepEqual(closedTabs, ['tab-1']);

  // 2) Ungranted path on unlocked host renders QuickRootGrant; submitting grants parent dir.
  function find(element, predicate) {
    if (Array.isArray(element)) {
      for (const child of element) { const hit = find(child, predicate); if (hit) return hit; }
    } else if (element && typeof element === 'object') {
      if (predicate(element)) return element;
      return find(element.children, predicate);
    }
  }
  stateIndex = 0;
  effects.length = 0;
  const ungrantedTree = Launcher({
    sessionId: 's1',
    useTabInfo: () => ({ tab: { id: 'tab-2', contentId: 'dsh-resource://file/session/s1//home/dev/other/report.md', visible: true } }),
  });
  const grantEl = find(ungrantedTree, node => node.type === QuickRootGrant);
  assert.ok(grantEl);
  assert.equal(grantEl.props.path, '/home/dev/other/report.md');
  assert.deepEqual(json(grantEl.props.hosts), ['dev']);
  stateIndex = 0;
  const grantForm = grantEl.type(grantEl.props);
  await grantForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(mutations, [[[{ op: 'set', path: ['roots', 'dev'], value: ['/home/dev/work', '/home/dev/other'] }], 9]]);
});

test('RemoteCard reloads session config when becoming visible or after sibling invalidation', () => {
  const loaded = [];
  const effects = [];
  const prevDeps = [];
  let effectIndex = 0;
  let stateIndex = 0;
  const states = [];
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useEffect: (fn, deps) => {
      const idx = effectIndex++;
      const prev = prevDeps[idx];
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((v, i) => !Object.is(v, prev[i]));
      prevDeps[idx] = deps;
      if (changed) effects.push(fn);
    },
    useSyncExternalStore: (_, snapshot) => snapshot(),
  };
  const { createRemoteCard } = sandbox(undefined, undefined, react);
  let snapshot = { config, loading: false };
  const runtime = {
    subscribe: () => () => {},
    sessionSnapshot: () => snapshot,
    pendingLink: () => null,
    parseLink: () => null,
    linkReceipt: () => undefined,
    loadConfig: sid => { loaded.push(sid); snapshot = { ...snapshot, loading: true }; },
    invalidateSessions() {},
  };
  const preview = { subscribe: () => () => {}, snapshot: () => ({ busy: 0 }) };
  const RemoteCard = createRemoteCard(runtime, service(), key => key, () => {}, null, preview);
  function render(visible) {
    stateIndex = 0;
    effectIndex = 0;
    effects.length = 0;
    const outer = RemoteCard({ tab: { id: 't1', path: '' }, scope: { sessionId: 's1' }, visible });
    outer.type(outer.props);
    for (const fn of effects.splice(0)) fn();
  }

  // Hidden mount does not fetch immediately.
  render(false);
  assert.deepEqual(loaded, []);

  // Becoming visible triggers config fetch once.
  render(true);
  assert.deepEqual(loaded, ['s1']);
  snapshot = { config, loading: false };

  // Re-render while visible with loaded config does not re-fetch.
  render(true);
  assert.deepEqual(loaded, ['s1']);

  // After sibling invalidation clears config (and loading is false), visible card re-fetches automatically.
  snapshot = {};
  render(true);
  assert.deepEqual(loaded, ['s1', 's1']);
});

test('RemoteTree renders centered SVG chevrons and toggles cleanly on rapid consecutive left clicks', () => {
  assert.match(artifact, /\.brssh-arrow\{display:inline-flex;align-items:center;justify-content:center;/);
  assert.match(artifact, /\.brssh-arrow\[data-open=true\] svg\{transform:rotate\(90deg\)\}/);
  assert.match(artifact, /\.brssh \.brssh-row\{[^}]*user-select:none/);
  assert.equal(artifact.includes("'⌄'"), false);

  const states = [];
  const refs = [];
  let stateIndex = 0;
  let refIndex = 0;
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: fn => fn(),
    useRef: initial => {
      const idx = refIndex++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useEffect: () => {},
    useSyncExternalStore: (_, snapshot) => snapshot(),
  };
  const { RemoteTree, HostAccessPanel } = sandbox(undefined, undefined, react);
  const subDir = scoped.root + '/.jupyter';
  const lists = { [scoped.root]: { entries: [{ name: '.jupyter', kind: 'dir', path: subDir }], loading: false }, [subDir]: { entries: [], loading: false } };
  const runtime = {
    api: { op: async () => ({ entries: [], truncated: false }), url: () => '/dl' },
    trash: new Map(),
  };
  const location = { alias: scoped.alias, root: scoped.root, path: scoped.root, located: false };
  function find(element, predicate) {
    if (Array.isArray(element)) {
      for (const child of element) { const hit = find(child, predicate); if (hit) return hit; }
    } else if (element && typeof element === 'object') {
      if (predicate(element)) return element;
      return find(element.children, predicate);
    }
  }
  function renderTree() {
    stateIndex = 0;
    refIndex = 0;
    return RemoteTree({
      runtime, service: service(), t: key => key, config, scope: { sessionId: 's1' }, visible: true,
      location, onLocation() {}, onClearTrail() {}, onPreview: async () => {},
    });
  }

  // Seed directory listing so '.jupyter' row is visible.
  states[1] = lists;
  let view = renderTree();
  let row = find(view, el => el.props?.role === 'treeitem' && el.props?.title === subDir);
  assert.ok(row);
  assert.equal(row.props['aria-expanded'], false);
  let arrow = find(row, el => el.props?.className === 'brssh-arrow');
  assert.equal(arrow.props['data-open'], undefined);
  assert.equal(arrow.children[0]?.type, 'svg');

  // Rapid click 1 (detail: 1) -> expands.
  row.props.onClick({ detail: 1 });
  view = renderTree();
  row = find(view, el => el.props?.role === 'treeitem' && el.props?.title === subDir);
  assert.equal(row.props['aria-expanded'], true);
  arrow = find(row, el => el.props?.className === 'brssh-arrow');
  assert.equal(arrow.props['data-open'], true);
  assert.equal(arrow.children[0]?.type, 'svg');

  // Rapid click 2 (detail: 2, previously ignored!) -> collapses; onDoubleClick on dir is a no-op.
  row.props.onClick({ detail: 2 });
  row.props.onDoubleClick();
  view = renderTree();
  row = find(view, el => el.props?.role === 'treeitem' && el.props?.title === subDir);
  assert.equal(row.props['aria-expanded'], false);

  // Rapid click 3 + 4 within the same frame before re-render -> expands then collapses cleanly via expandedRef.
  row.props.onClick({ detail: 3 });
  assert.equal(states[0].has(subDir), true);
  row.props.onClick({ detail: 4 });
  assert.equal(states[0].has(subDir), false);

  // HostAccessPanel header also renders centered SVG chevron with data-open.
  stateIndex = 0;
  refIndex = 0;
  states.length = 0;
  refs.length = 0;
  states[0] = true;
  const panel = HostAccessPanel({ form: null, access: config.access, t: key => key, onUpdated() {} });
  const headerArrow = find(panel, el => el.props?.className === 'brssh-arrow');
  assert.equal(headerArrow.props['data-open'], true);
  assert.equal(headerArrow.children[0]?.type, 'svg');
});

test('RemoteTree collapses locate and search bars behind icon toggles and dismisses them on Escape', () => {
  assert.match(artifact, /\.brssh :where\(button,input:not\(\[type=file\]\):not\(\[type=checkbox\]\),select\),\.brssh-action\{/);
  assert.match(artifact, /\.brssh \.brssh-primary\{/);
  assert.match(artifact, /\.brssh \.brssh-icon-btn\{/);
  assert.match(artifact, /\.brssh \.brssh-icon-btn svg\{flex:none;display:block\}/);
  assert.match(artifact, /\.brssh \.brssh-access-toggle\{width:100%;/);
  assert.doesNotMatch(artifact, /\.brssh\{[^}]*overflow-wrap:anywhere/);

  const states = [];
  const refs = [];
  let stateIndex = 0;
  let refIndex = 0;
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: fn => fn(),
    useRef: initial => {
      const idx = refIndex++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useEffect: () => {},
    useSyncExternalStore: (_, snapshot) => snapshot(),
  };
  const { RemoteTree } = sandbox(undefined, undefined, react);
  const runtime = {
    api: { op: async () => ({ entries: [], truncated: false }), url: () => '/dl' },
    trash: new Map(),
  };
  const location = { alias: scoped.alias, root: scoped.root, path: scoped.root, located: false };
  function find(element, predicate) {
    if (Array.isArray(element)) {
      for (const child of element) { const hit = find(child, predicate); if (hit) return hit; }
    } else if (element && typeof element === 'object') {
      if (predicate(element)) return element;
      return find(element.children, predicate);
    }
  }
  function renderTree() {
    stateIndex = 0;
    refIndex = 0;
    return RemoteTree({
      runtime, service: service(), t: key => key, config, scope: { sessionId: 's1' }, visible: true,
      location, onLocation() {}, onClearTrail() {}, onPreview: async () => {},
    });
  }

  // By default locate and search subbars stay hidden to keep the explorer compact.
  let view = renderTree();
  assert.equal(find(view, el => el.type === 'form' && el.props?.className === 'brssh-subbar'), undefined);
  const locateToggle = find(view, el => el.type === 'button' && el.props?.['aria-label'] === 'locate');
  const searchToggle = find(view, el => el.type === 'button' && el.props?.['aria-label'] === 'searchRoot');
  assert.equal(locateToggle.props['aria-pressed'], false);
  assert.equal(searchToggle.props['aria-pressed'], false);

  // Clicking locate opens the locate subbar; Escape dismisses it.
  locateToggle.props.onClick();
  view = renderTree();
  const locateForm = find(view, el => el.type === 'form' && el.props?.className === 'brssh-subbar');
  assert.ok(locateForm);
  let prevented = false;
  locateForm.props.onKeyDown({ key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  view = renderTree();
  assert.equal(find(view, el => el.type === 'form' && el.props?.className === 'brssh-subbar'), undefined);

  // Clicking search opens the search subbar with a primary submit button; Escape closes it.
  searchToggle.props.onClick();
  view = renderTree();
  const searchForm = find(view, el => el.type === 'form' && el.props?.className === 'brssh-subbar');
  assert.ok(searchForm);
  assert.ok(find(searchForm, el => el.type === 'button' && el.props?.className === 'brssh-primary'));
  searchForm.props.onKeyDown({ key: 'Escape', preventDefault() {} });
  view = renderTree();
  assert.equal(find(view, el => el.type === 'form' && el.props?.className === 'brssh-subbar'), undefined);
});

test('configForms resolves active entryId, writable ready forms, standalone/suite keys, and fallback by package name', () => {
  const { resolveConfigForm, toggleSessionHost } = sandbox();
  const standaloneForm = { id: 'local', name: '@local/dsh-better-ssh' };
  const suiteForm = { id: 'suite', name: '@local/dsh-better-ssh' };
  const namedForm = { id: 'custom-id', name: '@local/dsh-better-ssh' };

  assert.equal(resolveConfigForm(new Map([['local-dsh-better-ssh', standaloneForm], ['exp-better-ssh', suiteForm]])), standaloneForm);
  assert.equal(resolveConfigForm(new Map([['local-dsh-better-ssh', standaloneForm], ['exp-better-ssh', suiteForm]]), 'exp-better-ssh'), suiteForm);
  // Prefer ready+writable form when orphaned local-dsh-better-ssh is unwritable!
  const deadForm = { id: 'dead', name: '@local/dsh-better-ssh', getSnapshot: () => ({ status: 'unavailable', writable: false }) };
  const liveForm = { id: 'live', name: '@local/dsh-better-ssh', getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: {} }) };
  assert.equal(resolveConfigForm(new Map([['local-dsh-better-ssh', deadForm], ['exp-better-ssh', liveForm]])), liveForm);
  assert.equal(resolveConfigForm(new Map([['exp-better-ssh', suiteForm]])), suiteForm);
  assert.equal(resolveConfigForm(new Map([['other', { name: 'other' }], ['custom', namedForm]])), namedForm);
  assert.equal(resolveConfigForm(new Map([['other', { name: 'other' }]])), undefined);
  assert.equal(resolveConfigForm(undefined), undefined);

  // One-click session unlock atomically adds host to both workspaceHosts and sessionHosts when needed
  const mutations = [];
  const mutForm = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 4, value: {} }),
    mutate: async (ops, rev) => { mutations.push([json(ops), rev]); return true; },
  };
  return toggleSessionHost(mutForm, {
    valid: true, workspaceKey: 'ws-1', sessionId: 's1',
    allHosts: ['dev', 'prod'], workspaceHosts: ['dev'], sessionHosts: ['dev'], effectiveHosts: ['dev'],
  }, 'prod').then(async () => {
    assert.deepEqual(mutations, [[
      [
        { op: 'set', path: ['workspaceHosts', 'ws-1'], value: ['dev', 'prod'] },
        { op: 'set', path: ['sessionHosts', 's1'], value: ['dev', 'prod'] },
      ],
      4,
    ]]);
    // Unchecking in session revokes only sessionHosts while keeping workspaceHosts untouched
    mutations.length = 0;
    await toggleSessionHost(mutForm, {
      valid: true, workspaceKey: 'ws-1', sessionId: 's1',
      allHosts: ['dev', 'prod'], workspaceHosts: ['dev', 'prod'], sessionHosts: ['dev', 'prod'], effectiveHosts: ['dev', 'prod'],
    }, 'prod');
    assert.deepEqual(mutations, [[
      [{ op: 'set', path: ['sessionHosts', 's1'], value: ['dev'] }],
      4,
    ]]);
  });
});

test('head style deduplication, LinkInbox visibility pause, compact green-dot header, single-click preview, and dirty editor dot', async () => {
  const headChildren = [];
  const visibilityListeners = new Set();
  const docStub = {
    hidden: true,
    head: {
      querySelector: sel => sel.includes('dsh-better-ssh') ? headChildren[0] ?? null : null,
      appendChild(el) { headChildren.push(el); return el; },
    },
    createElement(tag) {
      return { tagName: tag, attrs: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v; } };
    },
    addEventListener(type, fn) { if (type === 'visibilitychange') visibilityListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'visibilitychange') visibilityListeners.delete(fn); },
  };

  let inboxPolls = 0;
  let stateIndex = 0;
  const states = [];
  const effects = [];
  const cleanups = [];
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useEffect: fn => { effects.push(fn); },
    useSyncExternalStore: (_, snap) => snap(),
  };

  const sessionStorageStub = storageStub();
  const localStorageStub = storageStub();
  const env = sandbox(async url => {
    if (url.includes('/inbox')) {
      inboxPolls++;
      return new Response(null, { status: 204 });
    }
    return Response.json(config);
  }, undefined, react, { document: docStub, sessionStorage: sessionStorageStub, localStorage: localStorageStub });

  // 1) CSS injected once into document.head without inline <style> duplicates.
  const find = (element, predicate) => {
    if (Array.isArray(element)) {
      for (const child of element) { const hit = find(child, predicate); if (hit) return hit; }
    } else if (element && typeof element === 'object') {
      if (predicate(element)) return element;
      return find(element.children, predicate);
    }
  };

  const runtime = {
    subscribe: () => () => {},
    snapshot: () => ({ config }),
    sessionSnapshot: () => ({ config, loading: false }),
    editorSnapshot: () => ({ tabs: [scoped], path: env.editorPath(scoped), landing: null }),
    drafts: new Map([[env.draftKey('s1', scoped), { doc: { text: 'dirty', version: 'v1' } }]]),
    trash: new Map(),
    receipts: new Map(),
    pendingLink: () => null,
    parseLink: () => null,
    linkReceipt: () => undefined,
    loadConfig() {},
    addEditor() {},
    selectEditor() {},
    closeEditor() {},
    api: { url: path => 'dsh-app://app/prefix/api/dsh-better-ssh/v1/' + path, op: async () => ({ entries: [], truncated: false }) },
  };
  const preview = { subscribe: () => () => {}, snapshot: () => ({ busy: 0 }), open: async () => {} };

  // Editor renders dirty '•' dot on modified tab and emits no inline <style> when document.head exists.
  stateIndex = 0;
  states.length = 0;
  effects.length = 0;
  const Editor = env.createEditor(runtime, k => k);
  const editorView = Editor({ scope: { sessionId: 's1' }, tab: { path: env.editorPath(scoped) } });
  assert.equal(headChildren.length, 1);
  assert.equal(headChildren[0].attrs['data-plugin-css'], 'dsh-better-ssh');
  assert.equal(find(editorView, el => el.type === 'style'), undefined);
  const dirtyDot = find(editorView, el => el.props?.className === 'brssh-dirty-dot');
  assert.ok(dirtyDot);
  assert.equal(dirtyDot.children[0], '•');

  // 2) Active Host & Root collapse RemoteCard into sleek 1-line compact header with 6.5px green dot and Access toggle.
  stateIndex = 0;
  states.length = 0;
  effects.length = 0;
  states[0] = { alias: scoped.alias, root: scoped.root, path: scoped.root };
  const Card = env.createRemoteCard(runtime, { ...service(), getSnapshot: () => ({ sessionId: 's1' }), subscribeState: () => () => {} }, k => k, () => {}, {}, preview);
  const outerCard = Card({ tab: { id: 't1', path: '' }, scope: { sessionId: 's1' }, visible: true });
  const cardTree = outerCard.type(outerCard.props);
  for (const fn of effects.splice(0)) fn();
  assert.ok(find(cardTree, el => el.props?.className === 'brssh-compact-head'));
  assert.ok(find(cardTree, el => el.props?.className === 'brssh-dot' && el.props?.['data-open'] === true));
  // Host & Root <select> selector card remains accessible even when stableLocation is active!
  assert.ok(find(cardTree, el => el.props?.className === 'brssh-card'));
  assert.ok(find(cardTree, el => el.type === 'select' && el.props?.value === scoped.alias));
  assert.equal(find(cardTree, el => el.type === env.HostAccessPanel), undefined);
  assert.ok(sessionStorageStub.getItem('dsh-better-ssh:choice:s:s1')?.includes(scoped.root));

  // 3) Single-click on previewable file triggers preview, and tree indentation uses 8 + depth * 14 px.
  let previewed = 0;
  stateIndex = 0;
  states.length = 0;
  effects.length = 0;
  const fileNode = { name: 'notes.md', kind: 'file', path: scoped.root + '/notes.md', version: 'v1' };
  states[0] = new Set([scoped.root]);
  states[1] = { [scoped.root]: { entries: [fileNode], loading: false } };
  const treeView = env.RemoteTree({
    runtime, service: service(), t: k => k, config, scope: { sessionId: 's1' }, visible: true,
    location: { alias: scoped.alias, root: scoped.root, path: scoped.root, located: false },
    onLocation() {}, onClearTrail() {}, onPreview: async () => { previewed++; },
  });
  const cleanupTree = effects[0]();
  const fileRow = find(treeView, el => el.props?.role === 'treeitem' && el.props?.title === fileNode.path);
  assert.equal(fileRow.props.style.paddingInlineStart, 'min(22px, 55%)');
  fileRow.props.onClick({ detail: 1 });
  await sleep(0);
  assert.equal(previewed, 1);
  cleanupTree?.();

  // 4) LinkInbox pauses /inbox long-polling while document.hidden === true and resumes on visibilitychange.
  stateIndex = 0;
  states.length = 0;
  effects.length = 0;
  const Inbox = env.createInbox(runtime, { ...service(), getSnapshot: () => ({ sessionId: 's1' }), subscribeState: () => () => {} }, k => k);
  Inbox();
  for (const fn of effects.splice(0)) { const c = fn(); if (c) cleanups.push(c); }
  await sleep(10);
  assert.equal(inboxPolls, 0, 'must not poll /inbox while document.hidden is true');

  docStub.hidden = false;
  for (const fn of visibilityListeners) fn();
  stateIndex = 0;
  Inbox();
  for (const fn of effects.splice(0)) { const c = fn(); if (c) cleanups.push(c); }
  await sleep(10);
  assert.ok(inboxPolls >= 1, 'must resume /inbox polling when document becomes visible');
  for (const c of cleanups) c();
});

test('first-time 1->2->3 onboarding, auto-selected zero-root host input, and one-step locked-host link unlock + line landing', async () => {
  const mutations = [];
  const editorOpens = [];
  const dispatchedLinks = [];
  let stateIndex = 0;
  const states = [];
  const effects = [];
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useEffect: fn => { effects.push(fn); },
    useSyncExternalStore: (_, snap) => snap(),
  };

  const sessionStorageStub = storageStub();
  const localStorageStub = storageStub();
  const env = sandbox(undefined, undefined, react, { sessionStorage: sessionStorageStub, localStorage: localStorageStub });

  const findAll = (element, predicate, out = []) => {
    if (Array.isArray(element)) {
      for (const child of element) findAll(child, predicate, out);
    } else if (element && typeof element === 'object') {
      if (predicate(element)) out.push(element);
      findAll(element.children, predicate, out);
    }
    return out;
  };
  const find = (el, pred) => findAll(el, pred)[0];

  let formValue = { roots: { dev: [], prod: ['/srv/already'] }, sessionExcludedHosts: { s1: ['prod'] } };
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 5, value: formValue }),
    mutate: async (ops, rev) => { mutations.push([json(ops), rev]); return true; },
  };

  // 1) Zero-unlocked state renders 1->2->3 stepper with step 1 active.
  let currentCfg = {
    available: true, bridgeAvailable: true, desktopLinkPort: 48765,
    hosts: [],
    access: {
      sessionId: 's1', valid: true, workspaceKey: 'ws-1', workspaceLabel: 'WS', policyValid: true,
      allHosts: ['dev', 'prod'], workspaceHosts: [], sessionHosts: [], effectiveHosts: [],
    },
  };
  let pending = null;
  const runtime = {
    subscribe: () => () => {},
    snapshot: () => ({ config: currentCfg }),
    sessionSnapshot: () => ({ config: currentCfg, loading: false }),
    pendingLink: () => pending,
    consumeLink: () => { pending = null; return true; },
    dispatchLink: (sid, target, opts) => { dispatchedLinks.push([sid, target, opts]); },
    parseLink: () => null,
    linkReceipt: () => undefined,
    loadConfig() {},
    invalidateSessions() {},
    openEditor: (scope, target, line) => { editorOpens.push([scope, target, line]); },
    api: {
      resolve: async target => ({ alias: target.alias, root: '/srv/app', path: target.path, kind: 'file' }),
      url: () => '/dl',
    },
  };
  const sidebar = { ...service(), isTabEnabled: () => true, updateTab() {}, openTab() {} };
  const preview = { subscribe: () => () => {}, snapshot: () => ({ busy: 0 }), open: async () => {} };
  const Card = env.createRemoteCard(runtime, sidebar, k => k, () => {}, form, preview);

  const renderCard = () => {
    stateIndex = 0;
    effects.length = 0;
    const outer = Card({ tab: { id: 't1', path: '' }, scope: { sessionId: 's1' }, visible: true });
    return outer.type(outer.props);
  };

  let view = renderCard();
  let steps = findAll(view, el => el.props?.className === 'brssh-step');
  assert.equal(steps.length, 3);
  assert.deepEqual(steps.map(s => s.props['data-state']), ['active', 'idle', 'idle']);

  // 2) Unlocking 'dev' (0 roots) advances stepper to step 2 active, auto-selects 'dev', and opens RootGrant input by default.
  currentCfg = {
    ...currentCfg,
    hosts: [{ alias: 'dev', roots: [] }],
    access: { ...currentCfg.access, workspaceHosts: ['dev'], sessionHosts: ['dev'], effectiveHosts: ['dev'] },
  };
  view = renderCard();
  for (const fn of effects.splice(0)) fn();
  view = renderCard();
  steps = findAll(view, el => el.props?.className === 'brssh-step');
  assert.deepEqual(steps.map(s => s.props['data-state']), ['done', 'active', 'idle']);
  const rootGrantNode = find(view, el => el.type === env.RootGrant);
  assert.ok(rootGrantNode, 'RootGrant must render immediately for auto-selected 0-root host');
  assert.equal(rootGrantNode.props.alias, 'dev');
  assert.equal(rootGrantNode.props.defaultOpen, true);
  stateIndex = 20;
  const rootGrantExpanded = rootGrantNode.type(rootGrantNode.props);
  assert.equal(rootGrantExpanded.type, 'form', 'RootGrant with defaultOpen=true opens add-root form directly');
  assert.ok(find(rootGrantExpanded, el => el.type === 'strong' && el.children?.[0] === 'firstRootTitle'));

  // 3) Locked-host remote link in RemoteCard offers one-step QuickRootGrant (without dropping link) and preserves #L128 line number.
  pending = { seq: 1, alias: 'dev', path: '/srv/app/worker.py', line: 128, autoOpen: true };
  currentCfg = {
    ...currentCfg,
    hosts: [],
    access: { ...currentCfg.access, workspaceHosts: [], sessionHosts: [], effectiveHosts: [] },
  };
  states.length = 0;
  view = renderCard();
  for (const fn of effects.splice(0)) fn();
  await Promise.resolve();
  view = renderCard();
  const quickNode = find(view, el => el.type === env.QuickRootGrant);
  assert.ok(quickNode, 'locked-host link must render QuickRootGrant instead of dropping into dead-end error');
  assert.equal(quickNode.props.line, 128);
  stateIndex = 30;
  const quickForm = quickNode.type(quickNode.props);
  assert.equal(quickForm.props['aria-label'], 'unlockAndGrantPreview');
  await quickForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(mutations.shift(), [[
    { op: 'set', path: ['workspaceHosts', 'ws-1'], value: ['dev'] },
    { op: 'set', path: ['sessionHosts', 's1'], value: ['dev'] },
    { op: 'set', path: ['sessionExcludedHosts', 's1'], value: [] },
    { op: 'set', path: ['roots', 'dev'], value: ['/srv/app'] },
  ], 5]);
  assert.deepEqual(json(dispatchedLinks.shift()), ['s1', { alias: 'dev', path: '/srv/app/worker.py', line: 128 }, { autoOpen: true }]);

  // When root is already configured on locked host 'prod', QuickRootGrant unlocks host without duplicating roots.
  stateIndex = 40;
  const coveredForm = env.QuickRootGrant({
    form,
    hosts: ['prod'],
    initialAlias: 'prod',
    path: '/srv/already/main.py',
    line: 19,
    access: currentCfg.access,
    t: k => k,
    onGranted() {},
  });
  assert.equal(coveredForm.props['aria-label'], 'unlockHostAndOpen');
  assert.equal(find(coveredForm, el => el.type === 'input'), undefined, 'no root input needed when root is already granted');
  await coveredForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(mutations.shift(), [[
    { op: 'set', path: ['workspaceHosts', 'ws-1'], value: ['prod'] },
    { op: 'set', path: ['sessionHosts', 's1'], value: ['prod'] },
    { op: 'set', path: ['sessionExcludedHosts', 's1'], value: [] },
  ], 5]);

  // 4) Authorized file link with #L128 opens Remote Editor at line 128; Launcher also offers QuickRootGrant when 0 hosts unlocked.
  currentCfg = {
    ...currentCfg,
    hosts: [{ alias: 'dev', roots: ['/srv/app'] }],
    access: { ...currentCfg.access, workspaceHosts: ['dev'], sessionHosts: ['dev'], effectiveHosts: ['dev'] },
  };
  pending = { seq: 2, alias: 'dev', path: '/srv/app/worker.py', line: 128, autoOpen: true };
  states.length = 0;
  view = renderCard();
  for (const fn of effects.splice(0)) fn();
  await sleep(10);
  assert.deepEqual(json(editorOpens.splice(0)), [[{ sessionId: 's1' }, { alias: 'dev', root: '/srv/app', path: '/srv/app/worker.py' }, 128]]);

  // Launcher with 0 unlocked hosts renders QuickRootGrant with allHosts and forwards #L42 to openEditor once unlocked.
  const closedTabs = [];
  const Launcher = env.createRemoteNativeLauncher(runtime, sidebar, k => k, form, preview, { close: id => closedTabs.push(id) });
  currentCfg = {
    ...currentCfg,
    hosts: [],
    access: { ...currentCfg.access, workspaceHosts: [], sessionHosts: [], effectiveHosts: [] },
  };
  states.length = 0;
  stateIndex = 0;
  effects.length = 0;
  const lockedLauncherView = Launcher({
    sessionId: 's1',
    useTabInfo: () => ({ tab: { id: 'lt-1', contentId: 'dsh-resource://file/session/s1//srv/app/worker.py#L42', visible: true } }),
  });
  const launcherQuick = find(lockedLauncherView, el => el.type === env.QuickRootGrant);
  assert.ok(launcherQuick);
  assert.deepEqual(json(launcherQuick.props.hosts), ['dev', 'prod']);
  assert.equal(launcherQuick.props.line, 42);

  currentCfg = {
    ...currentCfg,
    hosts: [{ alias: 'dev', roots: ['/srv/app'] }],
    access: { ...currentCfg.access, workspaceHosts: ['dev'], sessionHosts: ['dev'], effectiveHosts: ['dev'] },
  };
  states.length = 0;
  stateIndex = 0;
  effects.length = 0;
  Launcher({
    sessionId: 's1',
    useTabInfo: () => ({ tab: { id: 'lt-2', contentId: 'dsh-resource://file/session/s1//srv/app/worker.py#L42', visible: true } }),
  });
  for (const fn of effects.splice(0)) fn();
  await sleep(10);
  assert.deepEqual(json(editorOpens.splice(0)), [[{ sessionId: 's1' }, { alias: 'dev', root: '/srv/app', path: '/srv/app/worker.py' }, 42]]);
  assert.deepEqual(closedTabs, ['lt-2']);
});

test('TextEditor uses single-scroller synced gutter, measured DPI line height, horizontal column scroll, and header dirty pill', async () => {
  // Single-scroller CSS invariants: outer .brssh-editor and gutter <pre> clip overflow; only <textarea> scrolls.
  assert.match(artifact, /.brssh-editor{[^}]*overflow:hidden/);
  assert.match(artifact, /.brssh-editor pre{[^}]*overflow:hidden/);

  let stateIndex = 0;
  const states = [];
  const effects = [];
  const refs = [];
  let refIndex = 0;
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useMemo: fn => fn(),
    useRef: initial => {
      const idx = refIndex++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useEffect: fn => { effects.push(fn); },
    useSyncExternalStore: (_, snap) => snap(),
  };

  let computedStyle = { lineHeight: '24px', paddingTop: '8px', paddingBottom: '24px', fontSize: '14px' };
  const env = sandbox(undefined, undefined, react, {
    getComputedStyle: () => computedStyle,
  });

  // 1) Direct unit check on measureEditorMetrics & scrollEditorTo under scaled DPI (24px lineHeight, 240px viewport).
  const fakeGutter = { scrollTop: 0, scrollHeight: 0 };
  let scrolledArgs = null;
  const fakeArea = {
    clientHeight: 240,
    clientWidth: 320,
    scrollTop: 0,
    scrollLeft: 0,
    focus() {},
    setSelectionRange() {},
    scrollTo(left, top) {
      scrolledArgs = [left, top];
      this.scrollLeft = left;
      this.scrollTop = top;
    },
  };
  const metrics = env.measureEditorMetrics(fakeArea, fakeGutter, 100);
  assert.equal(metrics.lineHeight, 24);
  assert.equal(metrics.paddingTop, 8);
  // Row 50 (0-based): 8 + 50*24 - (240-24)*0.25 = 1208 - 54 = 1154 (NOT hardcoded 50*20 = 1000!)
  const landed = env.scrollEditorTo(fakeArea, fakeGutter, null, 50, 0, 100);
  assert.equal(landed.top, 1154);
  assert.equal(landed.left, 0);
  assert.equal(fakeGutter.scrollTop, 1154);

  // Horizontal column scroll when match is far right on a long unwrapped line (col 120 * 8.4px = 1008px > 320 - 64)
  const colScroll = env.scrollEditorTo(fakeArea, fakeGutter, null, 10, 120, 100);
  assert.ok(colScroll.left > 600, `expected positive horizontal scroll for far column, got ${colScroll.left}`);
  assert.equal(fakeGutter.scrollTop, colScroll.top);

  // 2) Full TextEditor render: dirty header pill, landing effect, onScroll 1:1 gutter sync, and Ctrl+F find column scroll.
  const sampleLines = Array.from({ length: 80 }, (_, i) =>
    i === 11 ? 'prefix_' + 'x'.repeat(130) + '_TARGET_TOKEN' : `line_${i + 1}`
  );
  const docText = sampleLines.join('\n');
  const key = env.draftKey('s1', scoped);
  const runtime = {
    api: {
      op: async action => action === 'stat' ? { kind: 'file', version: 'v1' } : { text: docText, offset: 0, size: docText.length, nextOffset: docText.length, eof: true, version: 'v1' },
      url: () => '/dl',
    },
    drafts: new Map([[key, { doc: { text: docText, offset: 0, size: docText.length, nextOffset: docText.length, eof: true, version: 'v1', large: false, line: 1 } }]]),
    touchDrafts() {},
  };

  const find = (element, predicate) => {
    if (Array.isArray(element)) {
      for (const child of element) { const hit = find(child, predicate); if (hit) return hit; }
    } else if (element && typeof element === 'object') {
      if (predicate(element)) return element;
      return find(element.children, predicate);
    }
  };

  const landingObj = { line: 51 };
  const renderEditor = () => {
    stateIndex = 0;
    refIndex = 0;
    effects.length = 0;
    return env.TextEditor({ runtime, t: k => k, scope: { sessionId: 's1' }, target: scoped, landing: landingObj });
  };

  let tree = renderEditor();
  // Attach mock DOM elements to area (ref 2) and gutterRef (ref 3)
  refs[2].current = fakeArea;
  refs[3].current = fakeGutter;
  const textareaEl = find(tree, el => el.type === 'textarea');
  assert.ok(textareaEl);
  assert.equal(textareaEl.props.style, undefined, 'textarea must not carry hardcoded lines*20+24 height');
  assert.ok(find(tree, el => el.props?.className === 'brssh-dirty-pill'), 'dirty draft renders unsaved pill in header');

  // Run effects (load + landing)
  for (const fn of effects.splice(0)) fn();
  assert.deepEqual(scrolledArgs, [0, 1154]);

  // Rerender to verify activeLine updated to 51 in header meta
  tree = renderEditor();
  const metaEl = find(tree, el => el.props?.className === 'brssh-editor-meta');
  assert.equal(metaEl.children[0], 'editorLineStatus 51 / 80');

  // Verify textarea onScroll syncs gutterRef.current.scrollTop 1:1
  const nextTextarea = find(tree, el => el.type === 'textarea');
  nextTextarea.props.onScroll({ currentTarget: { scrollTop: 377 } });
  assert.equal(fakeGutter.scrollTop, 377);

  // Verify find() locates TARGET_TOKEN on line 12 at far column and scrolls both top and left
  const searchInput = find(tree, el => el.type === 'input');
  searchInput.props.onChange({ target: { value: 'TARGET_TOKEN' } });
  tree = renderEditor();
  const searchForm = find(tree, el => el.type === 'form');
  searchForm.props.onSubmit({ preventDefault() {} });
  assert.ok(scrolledArgs[0] > 600, 'find() on long line scrolls horizontally to matched column');
  tree = renderEditor();
  assert.equal(find(tree, el => el.props?.className === 'brssh-editor-meta').children[0], 'editorLineStatus 12 / 80');
});

