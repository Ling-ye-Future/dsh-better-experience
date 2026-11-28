import assert from 'node:assert/strict';
import test from 'node:test';
import { createSshToolGuard, classifySshTool } from '../host/guard.js';
import { authorizeHost, effectiveHosts, normalizeConfig } from '../host/policy.js';
import { canonicalCwd, createScopeResolver } from '../host/scope.js';

test('canonicalCwd normalizes slashes, trailing separators, and Windows case consistently', () => {
  assert.equal(canonicalCwd('D:\\Proj\\App\\', 'win32'), 'd:/proj/app');
  assert.equal(canonicalCwd('d:/proj//app/', 'win32'), 'd:/proj/app');
  assert.equal(canonicalCwd('C:\\', 'win32'), 'c:/');
  assert.equal(canonicalCwd('/srv/work/', 'linux'), '/srv/work');
  assert.equal(canonicalCwd('/', 'linux'), '/');
  assert.equal(canonicalCwd('   ', 'linux'), null);
  assert.equal(canonicalCwd('/bad\x00path', 'linux'), null);
});

test('default zero-open, workspace isolation, per-session isolation, and subagent inheritance', () => {
  const config = normalizeConfig({
    roots: { lab: ['/srv/a'], gpu: ['/srv/g'], prod: ['/srv/p'] },
    workspaceHosts: {
      'ws-a': ['lab', 'gpu'],
      'ws-b': ['prod'],
    },
    sessionHosts: {
      's-a1': ['lab'],
      's-a2': ['gpu', 'prod'], // 'prod' is outside ws-a and must never be granted
      's-b1': ['prod', 'lab'],
      's-parent': ['lab'],
      's-child-narrow': [],
    },
    sessionExcludedHosts: {
      's-legacy': ['gpu'],
    },
  });

  const wsNone = { valid: true, sessionId: 's-empty', workspaceKey: 'ws-unconfigured' };
  assert.deepEqual([...effectiveHosts(config, wsNone)], []);
  assert.throws(() => authorizeHost(config, wsNone, 'lab'), { code: 'host_locked' });

  // Unconfigured session inside an unlocked workspace still defaults to zero-open.
  const sNew = { valid: true, sessionId: 's-new', workspaceKey: 'ws-a' };
  assert.deepEqual([...effectiveHosts(config, sNew)], []);
  assert.throws(() => authorizeHost(config, sNew, 'lab'), { code: 'host_locked' });

  // Sessions within Workspace A are isolated from each other.
  const sA1 = { valid: true, sessionId: 's-a1', workspaceKey: 'ws-a' };
  assert.deepEqual([...effectiveHosts(config, sA1)], ['lab']);
  assert.throws(() => authorizeHost(config, sA1, 'gpu'), { code: 'host_locked' });
  assert.throws(() => authorizeHost(config, sA1, 'prod'), { code: 'host_locked' });

  const sA2 = { valid: true, sessionId: 's-a2', workspaceKey: 'ws-a' };
  assert.deepEqual([...effectiveHosts(config, sA2)], ['gpu']);
  assert.throws(() => authorizeHost(config, sA2, 'lab'), { code: 'host_locked' });
  assert.throws(() => authorizeHost(config, sA2, 'prod'), { code: 'host_locked' });

  // Workspace B is completely isolated from Workspace A.
  const sB1 = { valid: true, sessionId: 's-b1', workspaceKey: 'ws-b' };
  assert.deepEqual([...effectiveHosts(config, sB1)], ['prod']);
  assert.throws(() => authorizeHost(config, sB1, 'lab'), { code: 'host_locked' });

  // Subagent inherits parent's open session hosts (bounded by workspace), and can narrow further.
  const subagent = { valid: true, sessionId: 's-child', workspaceKey: 'ws-a', lineageSessionIds: ['s-parent'] };
  assert.deepEqual([...effectiveHosts(config, subagent)], ['lab']);
  assert.throws(() => authorizeHost(config, subagent, 'gpu'), { code: 'host_locked' });
  const subNarrow = { valid: true, sessionId: 's-child-narrow', workspaceKey: 'ws-a', lineageSessionIds: ['s-parent'] };
  assert.deepEqual([...effectiveHosts(config, subNarrow)], []);
  // Subagent whose parent has zero-open gets zero-open even if child lists hosts.
  const subLockedParent = { valid: true, sessionId: 's-a1', workspaceKey: 'ws-a', lineageSessionIds: ['s-new'] };
  assert.deepEqual([...effectiveHosts(config, subLockedParent)], []);

  // Missing sessionId on top-level scope fails closed.
  assert.deepEqual([...effectiveHosts(config, { valid: true, workspaceKey: 'ws-a' })], []);

  // Legacy sessionExcludedHosts continues to subtract monotonically if present.
  const legacyCfg = normalizeConfig({
    workspaceHosts: { 'ws-a': ['lab', 'gpu'] },
    sessionHosts: { 's-legacy': ['lab', 'gpu'] },
    sessionExcludedHosts: { 's-legacy': ['gpu'] },
  });
  assert.deepEqual([...effectiveHosts(legacyCfg, { valid: true, sessionId: 's-legacy', workspaceKey: 'ws-a' })], ['lab']);

  // Invalid policy flag fails closed (zero access).
  const invalidCfg = normalizeConfig({ workspaceHosts: { 'ws-a': ['lab'] }, sessionHosts: { 's-a1': ['lab'] }, accessPolicyValid: false });
  assert.deepEqual([...effectiveHosts(invalidCfg, sA1)], []);

  // Invalid scope fails closed.
  assert.deepEqual([...effectiveHosts(config, { valid: false, sessionId: 's-a1', workspaceKey: 'ws-a' })], []);
});

test('scope resolver maps sessions via workspaceRegistry, cwd fallback, and sessionPersistence', async () => {
  const sessions = new Map([
    ['s-live', { header: { id: 's-live', cwd: 'D:\\Work\\Alpha\\' } }],
    ['s-sub', { header: { id: 's-sub', cwd: 'D:\\Work\\Alpha', parentSessionId: 's-live' } }],
  ]);
  const persisted = new Map([
    ['s-disk', { header: { id: 's-disk', cwd: 'D:\\Work\\Beta' } }],
    ['s-orphan', { header: { id: 's-orphan', cwd: 'D:\\Work\\Unregistered' } }],
  ]);
  const workspaces = [
    { id: 'ws-alpha', title: 'Alpha', path: 'd:/work/alpha', sessions: ['s-live'] },
    { id: 'ws-beta', title: 'Beta', path: 'D:\\Work\\Beta', sessions: [] },
  ];
  const ctx = {
    get(name) {
      if (name === 'sessions') return sessions;
      if (name === 'sessionPersistence') return { stat: async id => persisted.get(id) ?? null };
      if (name === 'workspaceRegistry') return { list: () => workspaces };
      return undefined;
    },
  };
  const resolver = createScopeResolver(ctx, { platform: 'win32', resolveRealpath: async p => p });

  // Sync resolution hits live session + registry membership.
  const live = resolver.resolveSessionSync('s-live');
  assert.equal(live.valid, true);
  assert.equal(live.workspaceKey, 'ws-alpha');
  assert.equal(live.workspaceLabel, 'Alpha');

  // Subagent matches workspace by canonicalized cwd and retains parentSessionId lineage.
  const sub = resolver.resolveSessionSync('s-sub');
  assert.equal(sub.valid, true);
  assert.equal(sub.workspaceKey, 'ws-alpha');
  assert.deepEqual(sub.lineageSessionIds, ['s-live']);

  // Persisted session resolves asynchronously via sessionPersistence and warms sync cache.
  assert.equal(resolver.resolveSessionSync('s-disk').valid, false);
  const disk = await resolver.resolveSession('s-disk');
  assert.equal(disk.valid, true);
  assert.equal(disk.workspaceKey, 'ws-beta');
  assert.equal(resolver.resolveSessionSync('s-disk').workspaceKey, 'ws-beta');

  // Session whose cwd is not in workspaceRegistry falls back to canonical cwd key.
  const orphan = await resolver.resolveSession('s-orphan');
  assert.equal(orphan.valid, true);
  assert.equal(orphan.workspaceKey, 'cwd:d:/work/unregistered');

  // Unknown session fails closed.
  assert.equal((await resolver.resolveSession('s-missing')).valid, false);
});

test('SSH tool guard enforces workspace/session locks across all dsh-ssh tools and ignores non-SSH tools', async () => {
  assert.equal(classifySshTool('read'), null);
  assert.equal(classifySshTool('bash'), null);
  assert.equal(classifySshTool('remote_file_link'), 'link');
  assert.equal(classifySshTool('ssh_exec'), 'single');
  assert.equal(classifySshTool('ssh_cluster'), 'cluster');
  assert.equal(classifySshTool('ssh_forward'), 'forward');
  assert.equal(classifySshTool('ssh_list'), 'list');

  const config = normalizeConfig({
    workspaceHosts: {
      'ws-1': ['lab', 'gpu'],
      'ws-empty': [],
    },
    sessionHosts: {
      's-full': ['lab', 'gpu'],
      's-narrow': ['lab'],
    },
  });
  const ssh = {
    apiVersion: 1,
    hosts: {
      list: () => [
        { alias: 'lab', environment: 'dev', tags: ['linux', 'shared'] },
        { alias: 'gpu', environment: 'dev', tags: ['linux', 'cuda'] },
        { alias: 'prod', environment: 'prod', tags: ['linux'] },
      ],
      find: alias => ['lab', 'gpu', 'prod'].includes(alias),
    },
  };
  const sessions = new Map([
    ['s-full', { header: { id: 's-full', cwd: '/ws/1' } }],
    ['s-narrow', { header: { id: 's-narrow', cwd: '/ws/1' } }],
    ['s-sub', { header: { id: 's-sub', cwd: '/ws/1', parentSessionId: 's-narrow' } }],
    ['s-locked', { header: { id: 's-locked', cwd: '/ws/empty' } }],
  ]);
  const workspaces = [
    { id: 'ws-1', path: '/ws/1', sessions: ['s-full', 's-narrow', 's-sub'] },
    { id: 'ws-empty', path: '/ws/empty', sessions: ['s-locked'] },
  ];
  const ctx = {
    get(name) {
      if (name === 'sessions') return sessions;
      if (name === 'workspaceRegistry') return { list: () => workspaces };
      return undefined;
    },
  };
  const resolveScope = createScopeResolver(ctx, { platform: 'linux', resolveRealpath: async p => p });
  const guard = createSshToolGuard({ config, getSsh: () => ssh, resolveScope });
  const exec = (sessionId, name, args) => ({ name, arguments: args, agent: sessionId ? { sessionId } : undefined });

  // Non-SSH tools always pass through untouched.
  assert.equal(guard.evaluateSync(exec('s-locked', 'bash', { command: 'ls' })), undefined);
  assert.equal(guard.evaluateSync(exec(null, 'read', { path: '/etc/hosts' })), undefined);

  // Locked workspace blocks every SSH tool including ssh_list and forward control.
  for (const [name, args] of [
    ['ssh_list', {}],
    ['ssh_exec', { alias: 'lab', command: 'uptime' }],
    ['ssh_upload', { alias: 'lab', localPath: '/a', remotePath: '/b' }],
    ['ssh_download', { alias: 'lab', remotePath: '/b', localPath: '/a' }],
    ['ssh_forward', { action: 'list' }],
    ['remote_file_link', { alias: 'lab', path: '/srv/a/x.md' }],
  ]) {
    assert.match(guard.evaluateSync(exec('s-locked', name, args)), /locked/i, name);
  }

  // Missing scope fails closed.
  assert.match(guard.evaluateSync(exec(null, 'ssh_exec', { alias: 'lab', command: 'id' })), /scope/i);

  // Full session in ws-1 can access lab & gpu, never prod or raw user@ip bypass.
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_exec', { alias: 'lab', command: 'id' })), undefined);
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_exec', { host: 'gpu', command: 'nvidia-smi' })), undefined);
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_upload', { alias: 'lab', localPath: '/a', remotePath: '/b' })), undefined);
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_forward', { alias: 'lab', localPort: 8080, remotePort: 80 })), undefined);
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_forward', { action: 'list' })), undefined);
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_list', {})), undefined);
  assert.match(guard.evaluateSync(exec('s-full', 'ssh_exec', { alias: 'prod', command: 'id' })), /prod/);
  assert.match(guard.evaluateSync(exec('s-full', 'ssh_exec', { host: 'root@10.0.0.9', command: 'id' })), /root@10\.0\.0\.9/);

  // Cluster checks explicit aliases and tag/environment filters.
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_cluster', { aliases: ['lab', 'gpu'], command: 'uname' })), undefined);
  assert.match(guard.evaluateSync(exec('s-full', 'ssh_cluster', { aliases: ['lab', 'prod'], command: 'uname' })), /prod/);
  assert.equal(guard.evaluateSync(exec('s-full', 'ssh_cluster', { environment: 'dev', command: 'uname' })), undefined);
  assert.match(guard.evaluateSync(exec('s-full', 'ssh_cluster', { tags: ['linux'], command: 'uname' })), /prod/);

  // Narrowed session excludes gpu; both s-narrow and its subagent s-sub are blocked from gpu.
  assert.equal(guard.evaluateSync(exec('s-narrow', 'ssh_exec', { alias: 'lab', command: 'id' })), undefined);
  assert.match(guard.evaluateSync(exec('s-narrow', 'ssh_exec', { alias: 'gpu', command: 'nvidia-smi' })), /gpu/);
  assert.match(guard.evaluateSync(exec('s-narrow', 'ssh_cluster', { environment: 'dev', command: 'uname' })), /gpu/);
  assert.match(guard.evaluateSync(exec('s-narrow', 'remote_file_link', { alias: 'gpu', path: '/srv/g/a.md' })), /gpu/);
  assert.equal(guard.evaluateSync(exec('s-sub', 'ssh_exec', { alias: 'lab', command: 'id' })), undefined);
  assert.match(guard.evaluateSync(exec('s-sub', 'ssh_exec', { alias: 'gpu', command: 'nvidia-smi' })), /gpu/);

  // Unknown ssh_* tool with no inspectable target fails closed.
  assert.match(guard.evaluateSync(exec('s-full', 'ssh_custom_magic', { foo: 'bar' })), /explicit allowed host/i);

  // Async evaluation matches sync decisions.
  assert.equal(await guard.evaluateAsync(exec('s-narrow', 'ssh_exec', { alias: 'lab', command: 'id' })), undefined);
  assert.match(await guard.evaluateAsync(exec('s-narrow', 'ssh_exec', { alias: 'gpu', command: 'id' })), /gpu/);
});
