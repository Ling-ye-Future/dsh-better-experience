import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { createInbox } from '../desktop-link.js';
import { failure, normalizeConfig } from '../host/policy.js';
import { createRoutes } from '../host/routes.js';
import { createPreviewStore } from '../host/preview.js';

const root = '/srv/work';
const path = root + '/中文 #1.md';
const bytes = Buffer.from('# Remote\n\n![do not read](file:///local.png)');
const previewArgs = { sessionId: 'session-1', viewId: randomUUID(), alias: 'lab', path };

async function fixture(t, { discard = async () => {} } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-preview-tests-'));
  const base = join(temp, 'dsh-better-ssh-preview-v1');
  await mkdir(base, { mode: 0o700 });
  const stale = join(base, 'run-2147483647-a123bc');
  await mkdir(stale, { mode: 0o700 });
  const sentinel = join(base, 'unowned');
  await mkdir(sentinel, { mode: 0o700 });
  const config = normalizeConfig({ roots: { lab: [root] }, workspaceHosts: { 'ws-1': ['lab'] }, sessionHosts: { [previewArgs.sessionId]: ['lab'] } });
  const inbox = createInbox();
  const calls = [];
  let version = 'sha:one';
  let remoteSize = bytes.length;
  const ssh = { apiVersion: 1, hosts: { list: () => [{ alias: 'lab' }], find: alias => alias === 'lab' },
    async download(alias, remote, local) {
      calls.push(['sftp', alias, remote]);
      await writeFile(local, bytes);
      return { bytes: bytes.length };
    },
  };
  const resolveScope = async id => id === previewArgs.sessionId
    ? { valid: true, sessionId: id, workspaceKey: 'ws-1', workspaceLabel: 'ws-1', lineageSessionIds: [] }
    : { valid: false, sessionId: id };
  const routes = createRoutes({ config, inbox, bridge: {}, getSsh: () => ssh,
    hasSession: async id => id === previewArgs.sessionId, resolveScope, cacheDirectory: temp,
    async run(_ssh, alias, input, signal) {
      calls.push([input.action, input.path]);
      assert.equal(alias, 'lab');
      assert.ok(signal instanceof AbortSignal);
      if (input.action === 'stat') return { kind: 'file', size: remoteSize, version };
      if (input.action === 'prepareDownload') {
        assert.equal(input.maxBytes, 2 * 1024 * 1024);
        if (remoteSize > input.maxBytes) throw failure('too_large');
        const sum = createHash('sha256').update(input.operationId).digest('hex');
        return { remotePath: `${root}/.dsh-better-ssh/download-${sum}`, size: remoteSize, version };
      }
      assert.equal(input.action, 'discardStage');
      assert.equal(input.stage, 'download');
      await discard();
      return { path: input.path };
    },
  });
  t.after(async () => { inbox.close(); await routes.close(); await rm(temp, { recursive: true, force: true }); });
  function post(resource, payload) {
    const route = routes.routes.find(item => item.path.endsWith('/' + resource));
    return route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    }));
  }
  const open = (patch = {}) => post('preview/open', { ...previewArgs, ...patch });
  const lease = (previewId, action, { viewId = previewArgs.viewId, sessionId = previewArgs.sessionId } = {}) =>
    post('preview/leases', { viewId, leases: [{ sessionId, previewId, action }] });
  return { base, config, calls, lease, open, post, sentinel, stale, update(next) { version = next; }, grow(size) { remoteSize = size; } };
}

async function unwrap(response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.result;
}

test('confirmed preview checks authorization, downloads the stable snapshot, and strips local Markdown resources', async t => {
  const h = await fixture(t);
  for (const patch of [{ alias: 'unknown' }, { path: '/srv/ungranted.md' }, { sessionId: 'absent' }]) {
    assert.equal((await h.open(patch)).status, 403);
  }
  assert.equal((await h.open({ path: root + '/x.svg' })).status, 422);
  assert.equal((await h.open({ localPath: 'C:/arbitrary' })).status, 400);
  assert.deepEqual(h.calls, []);
  h.grow(2 * 1024 * 1024 + 1);
  assert.equal((await h.open()).status, 413);
  assert.deepEqual(h.calls.map(([action]) => action), ['prepareDownload', 'discardStage']);
  h.grow(bytes.length);
  const a = await unwrap(await h.open());
  assert.equal(a.version, 'sha:one');
  assert.equal(basename(a.localPath), '中文 #1.md');
  assert.doesNotMatch(await readFile(a.localPath, 'utf8'), /file:\/\/\//);
  assert.deepEqual(h.calls.slice(2).map(([action]) => action), ['prepareDownload', 'sftp', 'discardStage']);
  await assert.rejects(access(h.stale), { code: 'ENOENT' });
  await access(h.sentinel);
  const a2 = await unwrap(await h.open());
  assert.deepEqual(a, a2);
  assert.equal(h.calls.at(-1)[0], 'stat');

  assert.deepEqual(await unwrap(await h.lease(a.previewId, 'claim')), { active: [a.previewId] });
  assert.deepEqual(await unwrap(await h.lease(a.previewId, 'release', { viewId: randomUUID() })), { active: [] });
  assert.deepEqual(await unwrap(await h.lease(a.previewId, 'release', { sessionId: 'session-2' })), { active: [] });
  await access(a.localPath);
  assert.deepEqual(await unwrap(await h.lease(a.previewId, 'keep')), { active: [a.previewId] });
  h.update('sha:two');
  const b = await unwrap(await h.open());
  assert.notEqual(a.previewId, b.previewId);
  assert.deepEqual(await unwrap(await h.lease(a.previewId, 'release')), { active: [] });
  await assert.rejects(access(a.localPath), { code: 'ENOENT' });
  await access(b.localPath);
  h.config.roots.clear();
  assert.deepEqual(await unwrap(await h.lease(b.previewId, 'claim')), { active: [] });
  await assert.rejects(access(b.localPath), { code: 'ENOENT' });
  assert.ok((await readdir(h.base)).some(name => name === 'unowned'));
});

test('first open returns the preview before remote cleanup finishes, without a metadata round trip', async t => {
  const cleanup = Promise.withResolvers();
  const started = Promise.withResolvers();
  const h = await fixture(t, { discard: () => { started.resolve(); return cleanup.promise; } });
  let deadline;
  try {
    const response = h.open();
    await started.promise;
    const timeout = new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('preview waited for remote cleanup')), 1500); });
    const preview = await unwrap(await Promise.race([response, timeout]));
    assert.match(await readFile(preview.localPath, 'utf8'), /# Remote/);
    assert.deepEqual(h.calls.map(([action]) => action), ['prepareDownload', 'sftp', 'discardStage']);
    const same = await unwrap(await h.open());
    assert.deepEqual(same, preview);
    assert.deepEqual(h.calls.slice(3).map(([action]) => action), ['stat']);
    await unwrap(await Promise.race([h.open({ path: root + '/second.md' }), timeout]));
    // Delayed cleanup cannot create an unbounded number of outstanding transfers.
    assert.equal((await h.open({ path: root + '/third.md' })).status, 429);
  } finally { clearTimeout(deadline); cleanup.resolve(); }
});

test('lease expiry, bounded discovery, and concurrent deduplication use an isolated test cache', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-preview-limits-'));
  const config = normalizeConfig({ roots: { lab: [root] }, workspaceHosts: { 'ws-1': ['lab'] }, sessionHosts: { [previewArgs.sessionId]: ['lab'] } });
  const ssh = { apiVersion: 1, hosts: { find: () => true } };
  let clock = 10_000;
  let snapshots = 0;
  const resolveScope = async id => ({ valid: true, sessionId: id, workspaceKey: 'ws-1', workspaceLabel: 'ws-1', lineageSessionIds: [] });
  const store = createPreviewStore({ config, cacheDirectory: temp, hasSession: () => true, resolveScope, clock: () => clock,
    run: async () => ({ kind: 'file', size: 1, version: 'v1' }),
    format: async () => {},
    transfers: { async snapshot(_ssh, _target, _signal, { allocate }) {
      snapshots++;
      const local = await allocate({ size: 1 });
      await writeFile(local.path, 'a');
      return { ...local, version: 'v1', release() {} };
    } },
  });
  t.after(async () => { await store.close(); await rm(temp, { recursive: true, force: true }); });
  const signal = new AbortController().signal;
  const open = (suffix = '') => store.open({ ...previewArgs, path: root + '/report' + suffix + '.md' }, ssh, signal);
  const lease = (p, action) => store.leases({ viewId: previewArgs.viewId, leases: [{ sessionId: previewArgs.sessionId, previewId: p.previewId, action }] }, ssh);
  const [a, a2] = await Promise.all([open(), open()]);
  assert.deepEqual(a, a2);
  assert.equal(snapshots, 1);
  clock += 61_000;
  assert.deepEqual(await lease(a, 'claim'), { active: [] });
  await assert.rejects(access(a.localPath), { code: 'ENOENT' });
  const b = await open();
  assert.deepEqual(await lease(b, 'claim'), { active: [b.previewId] });
  clock += 100_000;
  assert.deepEqual(await lease(b, 'keep'), { active: [b.previewId] });
  for (let i = 1; i <= 7; i++) await open(String(i));
  await assert.rejects(open('over'), { code: 'busy' });
  clock += 31 * 60_000;
  await open('after');
  await assert.rejects(access(b.localPath), { code: 'ENOENT' });
});

test('locking a host at workspace or session level blocks preview open and immediately retires active leases', async t => {
  const h = await fixture(t);
  const first = await unwrap(await h.open());
  assert.deepEqual(await unwrap(await h.lease(first.previewId, 'claim')), { active: [first.previewId] });
  await access(first.localPath);

  // Locking the host in this session retires the active preview lease and deletes its copy.
  h.config.sessionHosts.set(previewArgs.sessionId, []);
  assert.deepEqual(await unwrap(await h.lease(first.previewId, 'keep')), { active: [] });
  await assert.rejects(access(first.localPath), { code: 'ENOENT' });
  const blocked = await h.open();
  assert.equal(blocked.status, 403);
  assert.deepEqual(await blocked.json(), { ok: false, code: 'host_locked' });

  // Re-opening the host in this session restores access; locking at workspace level blocks again.
  h.config.sessionHosts.set(previewArgs.sessionId, ['lab']);
  const second = await unwrap(await h.open());
  assert.deepEqual(await unwrap(await h.lease(second.previewId, 'claim')), { active: [second.previewId] });
  h.config.workspaceHosts.set('ws-1', []);
  assert.deepEqual(await unwrap(await h.lease(second.previewId, 'keep')), { active: [] });
  await assert.rejects(access(second.localPath), { code: 'ENOENT' });
  assert.equal((await h.open()).status, 403);
});

test('preview store switches cleanly between standalone sanitization and richViewerActive passthrough', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-preview-rich-toggle-'));
  const config = normalizeConfig({ roots: { lab: [root] }, workspaceHosts: { 'ws-1': ['lab'] }, sessionHosts: { [previewArgs.sessionId]: ['lab'] } });
  const richContent = Buffer.from('---\ntitle: Demo\n---\n\n```mermaid\ngraph TD; A-->B\n```\n\n[Doc](./guide.pdf)\n', 'utf8');
  let richActive = false;
  const ssh = {
    apiVersion: 1,
    hosts: { list: () => [{ alias: 'lab' }], find: alias => alias === 'lab' },
    async download(_alias, _remote, local) {
      await writeFile(local, richContent);
      return { bytes: richContent.length };
    },
  };
  const resolveScope = async id => ({ valid: true, sessionId: id, workspaceKey: 'ws-1', workspaceLabel: 'ws-1', lineageSessionIds: [] });
  const routes = createRoutes({
    config, inbox: createInbox(), bridge: {}, getSsh: () => ssh,
    hasSession: async () => true, resolveScope, cacheDirectory: temp,
    isRichViewerActive: () => richActive,
    async run(_ssh, _alias, input) {
      if (input.action === 'stat') return { kind: 'file', size: richContent.length, version: 'sha:rich1' };
      if (input.action === 'prepareDownload') {
        const sum = createHash('sha256').update(input.operationId).digest('hex');
        return { remotePath: `${root}/.dsh-better-ssh/download-${sum}`, size: richContent.length, version: 'sha:rich1' };
      }
      return { path: input.path };
    },
  });
  t.after(async () => { await routes.close(); await rm(temp, { recursive: true, force: true }); });
  const openRoute = routes.routes.find(item => item.path.endsWith('/preview/open'));
  const open = () => openRoute.fetch(new Request('http://localhost' + openRoute.path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...previewArgs, path: root + '/deck.md' }),
  }));

  const safeCopy = await unwrap(await open());
  const safeText = await readFile(safeCopy.localPath, 'utf8');
  assert.doesNotMatch(safeText, /title: Demo/);
  assert.match(safeText, /```text/);

  richActive = true;
  const richCopy = await unwrap(await open());
  assert.notEqual(richCopy.previewId, safeCopy.previewId);
  const richText = await readFile(richCopy.localPath, 'utf8');
  assert.match(richText, /title: Demo/);
  assert.match(richText, /```mermaid/);
  assert.match(richText, /127\.0\.0\.1:45877\/open#v=1&alias=lab&path=%2Fsrv%2Fwork%2Fguide\.pdf/);
});
