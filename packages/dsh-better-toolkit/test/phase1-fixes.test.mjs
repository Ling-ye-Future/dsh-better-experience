import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  apply as applyHost,
  applyLearnedRule,
  collectReviewContext,
} from '../src/host.js';
import { runGitRaw } from '../src/checkpoints.js';

test('applyLearnedRule blocks writing through a symlinked .agents/rules directory outside workspace', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dsh-tk-mem-ws-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'dsh-tk-mem-out-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));

  await mkdir(path.join(ws, '.agents'), { recursive: true });
  await symlink(outside, path.join(ws, '.agents', 'rules'), process.platform === 'win32' ? 'junction' : 'dir');

  const res = await applyLearnedRule(ws, {
    fileName: 'escaped-rule.md',
    content: '# Escaped\nDo not write outside workspace.',
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'symlink-escape-blocked');
  assert.equal(existsSync(path.join(outside, 'escaped-rule.md')), false, 'must never write outside workspace');
});

test('collectReviewContext skips untracked symlinks and sensitive credential files (.env, .key, id_rsa)', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dsh-tk-rev-sec-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'dsh-tk-rev-out-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));

  await runGitRaw(['init'], { cwd: ws });
  await runGitRaw(['config', 'user.name', 'Test'], { cwd: ws });
  await runGitRaw(['config', 'user.email', 'test@example.com'], { cwd: ws });
  await writeFile(path.join(ws, 'app.js'), 'export const ok = 1;\n', 'utf8');
  await runGitRaw(['add', 'app.js'], { cwd: ws });
  await runGitRaw(['commit', '-m', 'init'], { cwd: ws });

  // Normal untracked source file
  await writeFile(path.join(ws, 'safe.js'), 'export const safe = true;\n', 'utf8');
  // Sensitive untracked files
  await writeFile(path.join(ws, '.env'), 'SECRET_API_KEY=super-secret-env-value\n', 'utf8');
  await writeFile(path.join(ws, 'private.key'), 'MOCK_KEY_HEADER\nSECRET_KEY_BODY\n', 'utf8');
  // Symlink pointing outside (best effort on Windows without symlink privileges: use file symlink or skip if EPERM)
  await writeFile(path.join(outside, 'leak.txt'), 'OUTSIDE_SYMLINK_SECRET\n', 'utf8');
  let symlinkCreated = false;
  try {
    await symlink(path.join(outside, 'leak.txt'), path.join(ws, 'linked.txt'));
    symlinkCreated = true;
  } catch {
    // Non-elevated Windows environments may disallow file symlinks; directory junction fallback still tested below.
  }

  const ctx = await collectReviewContext(ws, 'uncommitted');
  assert.equal(ctx.ok, true);
  assert.match(ctx.diffText, /export const safe = true/);
  assert.doesNotMatch(ctx.diffText, /super-secret-env-value/);
  assert.doesNotMatch(ctx.diffText, /SECRET_KEY_BODY/);
  if (symlinkCreated) {
    assert.doesNotMatch(ctx.diffText, /OUTSIDE_SYMLINK_SECRET/);
  }
});

test('host enforces session ownership on run-cancel/run-status, aborts evicted runs at cap 40, enforces GET on stream, and does not poison lastAutoSeqBySession on failed auto-checkpoint', async (t) => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'dsh-tk-host-ws-'));
  const nonGit = await mkdtemp(path.join(os.tmpdir(), 'dsh-tk-host-nogit-'));
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-tk-host-global-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  t.after(() => rm(nonGit, { recursive: true, force: true }));
  t.after(() => rm(globalDir, { recursive: true, force: true }));

  await runGitRaw(['init'], { cwd: ws });
  await runGitRaw(['config', 'user.name', 'Test'], { cwd: ws });
  await runGitRaw(['config', 'user.email', 'test@example.com'], { cwd: ws });
  await writeFile(path.join(ws, 'f.js'), 'export const a = 1;\n', 'utf8');
  await runGitRaw(['add', 'f.js'], { cwd: ws });
  await runGitRaw(['commit', '-m', 'init'], { cwd: ws });
  await writeFile(path.join(ws, 'f.js'), 'export const a = 2;\n', 'utf8');

  const routes = new Map();
  let assembleHook = null;
  const abortedSignals = [];
  const fakeSessions = new Map([
    ['sess-1', { header: { id: 'sess-1', cwd: ws }, snapshotEvents: () => [] }],
    ['sess-2', { header: { id: 'sess-2', cwd: ws }, snapshotEvents: () => [] }],
  ]);

  const services = {
    connection: { admit: () => ({ peer: { id: 'local' } }) },
    sessions: { get: sid => fakeSessions.get(sid) },
    sessionProjections: { register() {}, stateOf: () => ({ active: false, wanted: null, running: null, inStep: false }) },
    systemPrompt: {},
    webServer: {
      register(spec) {
        routes.set(spec.path, spec.handler);
        return () => routes.delete(spec.path);
      },
    },
    llm: {
      async *stream(req) {
        if (req.signal) {
          req.signal.addEventListener('abort', () => { abortedSignals.push(req.purpose); }, { once: true });
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000);
          timer.unref?.();
          req.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        yield { text: 'done' };
      },
    },
  };

  let disposeRoutes = null;
  const mockCtx = {
    logger: { warn() {} },
    get: name => services[name],
    inject(deps, cb) {
      if (!deps.every(d => services[d] !== undefined)) return;
      const sub = {
        ...Object.fromEntries(deps.map(d => [d, services[d]])),
        logger: { warn() {} },
        get: n => services[n],
        on(ev, fn) {
          if (ev === 'system-prompt/assemble') assembleHook = fn;
          return () => {};
        },
        effect(fn) {
          const d = fn();
          if (deps.includes('webServer')) disposeRoutes = d;
        },
      };
      cb(sub);
    },
    effect: () => {},
  };

  applyHost(mockCtx, { globalDir });
  t.after(() => { disposeRoutes?.(); });

  const callRpc = async (payload) => {
    let status = 0;
    let raw = '';
    await routes.get('/agent-toolkit/api/rpc')(
      {
        method: 'POST',
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(payload), 'utf8'); },
      },
      { writeHead(s) { status = s; }, end(chunk) { raw = String(chunk || ''); } },
    );
    return { status, body: JSON.parse(raw) };
  };

  // 1. Stream rejects non-GET with 405
  let badStreamStatus = 0;
  let badStreamBody = '';
  routes.get('/agent-toolkit/api/stream')(
    { method: 'POST', url: '/agent-toolkit/api/stream?sessionId=sess-1', on() {} },
    { writeHead(s) { badStreamStatus = s; }, end(c) { badStreamBody = String(c || ''); } },
  );
  assert.equal(badStreamStatus, 405);
  assert.equal(JSON.parse(badStreamBody).error, 'method-not-allowed');

  // 2. Stream cleans up listeners when res.write throws
  const sseReq = new EventEmitter();
  sseReq.method = 'GET';
  sseReq.url = '/agent-toolkit/api/stream?sessionId=sess-1';
  const sseRes = new EventEmitter();
  sseRes.writeHead = () => sseRes;
  sseRes.write = () => { throw new Error('broken socket'); };
  sseRes.end = () => {};
  routes.get('/agent-toolkit/api/stream')(sseReq, sseRes);
  assert.equal(sseReq.listenerCount('close'), 0, 'stream must detach req listener on write failure');
  assert.equal(sseRes.listenerCount('close'), 0, 'stream must detach res listener on write failure');

  // 3. Session ownership check on run-status and run-cancel (403 on mismatch, 404 on unknown)
  const started = await callRpc({
    action: 'review-run',
    sessionId: 'sess-1',
    scope: 'uncommitted',
    route: { provider: 'openai', model: 'gpt-5' },
  });
  assert.equal(started.status, 200);
  const runId = started.body.run.id;

  const wrongStatus = await callRpc({ action: 'run-status', sessionId: 'sess-2', runId });
  assert.equal(wrongStatus.status, 403);
  const wrongCancel = await callRpc({ action: 'run-cancel', sessionId: 'sess-2', runId });
  assert.equal(wrongCancel.status, 403);
  const missingStatus = await callRpc({ action: 'run-status', sessionId: 'sess-1', runId: 'no-such-run' });
  assert.equal(missingStatus.status, 404);

  // 4. Evicting oldest run at capacity 40 aborts its AbortController
  for (let i = 0; i < 40; i += 1) {
    const r = await callRpc({
      action: 'review-run',
      sessionId: 'sess-1',
      scope: 'uncommitted',
      route: { provider: 'openai', model: 'gpt-5' },
    });
    assert.equal(r.status, 200);
  }
  assert.ok(abortedSignals.length >= 1, 'evicted running run must be aborted via controller.abort()');

  // 5. Auto-checkpoint does NOT poison lastAutoSeqBySession when createCheckpoint returns ok:false (e.g. before git init)
  assert.ok(assembleHook);
  const autoSession = { header: { id: 'sess-auto-retry', cwd: nonGit }, seq: 7 };
  await assembleHook({ sections: [] }, { agent: { session: autoSession } }, async () => 'ok');
  // Now initialize git in that same directory with the SAME seq=7 -> must succeed on retry!
  await runGitRaw(['init'], { cwd: nonGit });
  await runGitRaw(['config', 'user.name', 'Test'], { cwd: nonGit });
  await runGitRaw(['config', 'user.email', 'test@example.com'], { cwd: nonGit });
  await writeFile(path.join(nonGit, 'hello.txt'), 'hi\n', 'utf8');
  await assembleHook({ sections: [] }, { agent: { session: autoSession } }, async () => 'ok');
  const { stdout: refsOut } = await runGitRaw(['for-each-ref', 'refs/dsh-checkpoints/sess-auto-retry/'], { cwd: nonGit });
  assert.ok(refsOut.toString('utf8').trim().length > 0, 'auto-checkpoint must retry same seqKey after earlier non-ok attempt');
});
