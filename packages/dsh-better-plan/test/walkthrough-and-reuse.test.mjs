import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  WALKTHROUGH_SECTION_NAME,
  apply as applyHost,
  applyWalkthroughGuidance,
  createPlanStore,
  createWorkTrailTracker,
  normalizeSafeSessionId,
} from '../src/host.js';
import { resolveWalkthroughPlan } from '../src/client-trail-store.js';
import { DEFAULT_PLAN_GUIDANCE } from '../src/plan-guidance.js';
import { extractPtcExitPlanMarkdown } from '../src/plan-ptc-extract.js';
import en from '../locale/en.json' with { type: 'json' };

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const t = (key, params = {}) => {
  let text = en.ui[key] ?? key;
  for (const [k, v] of Object.entries(params)) {
    text = text.replaceAll(`{${k}}`, String(v));
  }
  return text;
};

test('plan guidance requires in-place plan revision reuse and forbids duplicate workspace plan files', () => {
  assert.match(DEFAULT_PLAN_GUIDANCE, /In-Place Plan Revision & Reuse/);
  assert.match(DEFAULT_PLAN_GUIDANCE, /evolve the previous plan in place/i);
  assert.match(DEFAULT_PLAN_GUIDANCE, /duplicate workspace plan files/i);
});

test('PTC run_code exit_plan_mode extracts plan markdown (string / array / identifier) and records revisions', async (ctxTest) => {
  const BS = String.fromCharCode(92);
  const DQ = String.fromCharCode(34);
  const NL = String.fromCharCode(10);
  const direct = 'return await tools.exit_plan_mode({ plan: ' + DQ + '# Auth Upgrade' + BS + 'n' + BS + 'nv2 revised' + DQ + ' })';
  assert.equal(extractPtcExitPlanMarkdown(direct), '# Auth Upgrade' + NL + NL + 'v2 revised');

  const inlineArray = 'return await tools.exit_plan_mode({ plan: [' + DQ + '# Auth Upgrade' + DQ + ', ' + DQ + '' + DQ + ', ' + DQ + 'v3 in place' + DQ + '] })';
  assert.equal(extractPtcExitPlanMarkdown(inlineArray), '# Auth Upgrade' + NL + NL + 'v3 in place');

  const viaIdentifier = 'const plan = ' + DQ + '# Auth Upgrade' + BS + 'n' + BS + 'nv4 id' + DQ + ';' + NL + 'return await tools.exit_plan_mode({ plan });';
  assert.equal(extractPtcExitPlanMarkdown(viaIdentifier), '# Auth Upgrade' + NL + NL + 'v4 id');

  // Integration: two run_code exits in the same cycle overwrite old v1 and keep only latest v2.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-ptc-plan-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));
  const store = createPlanStore({ storeDir: dir });
  const tracker = createWorkTrailTracker({ store, isWalkthroughEnabled: () => true });
  const session = { header: { id: 'sess-ptc', cwd: '/workspace/demo' } };
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'ptc-1', name: 'run_code', args: { code: 'return await tools.exit_plan_mode({ plan: ' + DQ + '# P' + BS + 'n' + BS + 'nv1' + DQ + ' })' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'ptc-2', name: 'run_code', args: { code: 'return await tools.exit_plan_mode({ plan: [' + DQ + '# P' + DQ + ', ' + DQ + '' + DQ + ', ' + DQ + 'v2' + DQ + '] })' } },
  });
  await tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: false } });
  const afterPtc = await store.load('sess-ptc');
  assert.equal(afterPtc.planCycles.length, 1);
  assert.deepEqual(afterPtc.planCycles[0].revisions.map(r => [r.rev, r.callId]), [[2, 'ptc-2']]);
});
test('PTC completions confirm writes once per turn and carry only an approved plan forward', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-ptc-trail-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));
  const store = createPlanStore({ storeDir: dir });
  const tracker = createWorkTrailTracker({ store });
  const session = { header: { id: 'ptc-trail' } };
  const send = (type, data) => tracker.observeSessionEvent(session, { type, data });
  const start = turn => send('turn/start', { turn });
  const end = turn => send('turn/end', { turn });
  const call = (callId, name, args) => send('tool/call', { callId, name, args });
  const ptc = (root, subCallId, name, args, result = {}, type = 'tool/ptc-dispatch', parentCallId = root) => send(type, {
    rootCallId: root, parentCallId, subCallId, name, arguments: JSON.stringify(args),
    isError: false, ...result,
  });
  const code = { code: 'if (false) await tools.write({ file_path: "ghost.js" }); await tools.edit(params)' };
  const reports = async () => (await store.load('ptc-trail')).walkthroughs;

  await start(1);
  await call('plan', 'run_code', { code: 'return await tools.exit_plan_mode({ plan })' });
  await ptc('plan', 'approved', 'exit_plan_mode', { plan: '# Approved dynamically' }, {
    content: [{ type: 'text', text: 'Plan approved — plan mode exited; carry out the plan starting with your next step.' }],
  });
  await end(1);
  await send('plan/mode', { active: false });
  assert.deepEqual(await reports(), []);

  await start(2);
  await call('attempts', 'run_code', code);
  await ptc('attempts', 'test-only', 'pwsh', { command: 'npm test' }, { value: { exitCode: 0 } });
  await ptc('attempts', 'failed', 'edit', { file_path: 'failed.js' }, { isError: true });
  await ptc('attempts', 'noop', 'edit', { file_path: 'noop.js' }, { value: { before: 'same', after: 'same' } });
  await ptc('attempts', 'noop-write', 'write', { file_path: 'noop-write.js' }, { meta: { operation: 'update', path: 'noop-write.js', diffs: [] } });
  await ptc('attempts', 'noop-edit', 'edit', { file_path: 'noop-edit.js' }, { meta: { path: 'noop-edit.js', diffs: [] } });
  await ptc('attempts', 'unfinished', 'write', { file_path: 'late.js' }, {}, 'tool/ptc-dispatch-start');
  await call('late-direct', 'write', { file_path: 'late-direct.js' });
  await end(2);
  assert.deepEqual(await reports(), []);

  tracker.requestForcedWalkthrough('ptc-trail');
  await start(3);
  await end(3);
  assert.deepEqual((await reports()).map(r => r.turn), [3]);

  await start(4);
  await call('outer', 'run_code', code);
  await ptc('attempts', 'unfinished', 'write', { file_path: 'late.js' });
  await send('tool/result', { callId: 'late-direct', isError: false });
  await ptc('outer', 'batch', 'run_code', {}, {}, 'tool/ptc-dispatch-start');
  await ptc('outer', 'saved', 'write', { file_path: 'src/actual.js' }, { meta: { operation: 'update', path: 'src/actual.js', diffs: [{ path: 'src/actual.js', oldText: 'old', newText: 'new' }] } }, 'tool/ptc-dispatch', 'batch');
  await ptc('outer', 'saved', 'write', { file_path: 'wrong-duplicate.js' });
  await ptc('outer', 'patch', 'apply_patch', {
    patch: '*** Add File: src/created.js\n*** Update File: src/noop.js\n*** Delete File: src/skipped.js',
  }, {
    meta: { stopped: true, diffs: [] },
    content: [{ type: 'text', text: 'Patch stopped after 2 of 3 operations.\nCompleted:\nA src/created.js\nM src/noop.js\nNot executed:\n- operation 3 (delete src/skipped.js)' }],
  });
  await ptc('outer', 'check', 'pwsh', { command: 'npm test' }, { content: [{ type: 'text', text: '[exit code: 7]' }] });
  await ptc('outer', 'queued', 'pwsh', { command: 'npm run watch' }, { value: { kind: 'background' } });
  await ptc('outer', 'lint', 'pwsh', { command: 'npm run lint' }, { value: { kind: 'foreground', exitCode: 0 } });
  await send('tool/result', { callId: 'outer', isError: true });
  await end(4);
  await end(4);
  const [manual, report] = await reports();
  assert.equal(manual.turn, 3);
  assert.equal(report.turn, 4);
  assert.deepEqual(report.files, [{ action: 'MODIFY', path: 'src/actual.js' }, { action: 'NEW', path: 'src/created.js' }]);
  assert.deepEqual(report.commands, [
    { command: 'npm test', ok: false }, { command: 'npm run watch', ok: null }, { command: 'npm run lint', ok: true },
  ]);
  assert.deepEqual(report.planRef, { cycleId: 'cycle-1', rev: 1, title: 'Approved dynamically', callId: 'plan' });

  await start(5);
  await call('unapproved', 'exit_plan_mode', { plan: '# Not approved' });
  await send('tool/result', { callId: 'unapproved', result: { approved: false } });
  await send('plan/mode', { active: false });
  await call('writer', 'pwsh', { command: 'build-fixture' });
  await send('tool/result', { callId: 'writer', isError: false, meta: { fileChanges: [{ action: 'NEW', path: 'out/file.js' }, { action: 'READ', path: 'ignored.js' }] } });
  await end(5);
  await start(6);
  await end(6);
  const saved = await reports();
  assert.deepEqual(saved.map(r => r.turn), [3, 4, 5]);
  assert.equal(saved[2].planRef, null);
  assert.deepEqual(saved[2].files, [{ action: 'NEW', path: 'out/file.js' }]);
});

test('linked plan resolution never substitutes the latest or a different call', () => {
  const original = { rev: 2, callId: 'old', markdown: '# Old approved plan' };
  const newer = { rev: 2, callId: 'new', markdown: '# New approved plan' };
  const cycles = [{ cycleId: 'cycle-1', revisions: [original] }, { cycleId: 'cycle-2', revisions: [newer] }];
  const ref = { cycleId: 'cycle-1', rev: 2, callId: 'old' };
  assert.equal(resolveWalkthroughPlan(cycles, ref), original);
  assert.equal(resolveWalkthroughPlan(cycles, { cycleId: 'cycle-1', rev: 2 }), original);
  assert.equal(resolveWalkthroughPlan(cycles, { ...ref, rev: 1 }), null);
  assert.equal(resolveWalkthroughPlan(cycles, { ...ref, callId: 'new' }), null);
  assert.equal(resolveWalkthroughPlan(cycles.slice(1), ref), null);
  assert.equal(resolveWalkthroughPlan(cycles, null), null);
});

test('walkthrough guidance injects only outside Plan Mode and respects enableWalkthrough', () => {
  const normal = { sections: [{ name: 'core', text: 'base' }] };
  assert.equal(applyWalkthroughGuidance(normal, { enabled: false }), false);
  assert.equal(applyWalkthroughGuidance(normal, { enabled: true }), true);
  assert.equal(normal.sections.some(s => s.name === WALKTHROUGH_SECTION_NAME), true);
  // Idempotent on second call.
  assert.equal(applyWalkthroughGuidance(normal, { enabled: true }), false);

  const inPlan = { sections: [{ name: 'plan:policy', text: 'Plan mode active' }] };
  assert.equal(applyWalkthroughGuidance(inPlan, { enabled: true }), false);
});

test('plan-store rejects path traversal, persists per session, and prunes deleted/archived sessions safely', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-plan-store-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(normalizeSafeSessionId('../escape'), null);
  assert.equal(normalizeSafeSessionId('a/b'), null);
  assert.equal(normalizeSafeSessionId('..'), null);
  assert.equal(normalizeSafeSessionId('sess_01-abc.2'), 'sess_01-abc.2');

  const store = createPlanStore({ storeDir: dir });
  const r1 = await store.load('sess-alive');
  r1.walkthroughs.push({ id: 't1', turn: 1, title: 'Alive', files: [], commands: [], summaryMarkdown: '# Alive' });
  await store.save('sess-alive', r1);

  const r2 = await store.load('sess-deleted');
  r2.walkthroughs.push({ id: 't1', turn: 1, title: 'Deleted', files: [], commands: [], summaryMarkdown: '# Deleted' });
  await store.save('sess-deleted', r2);

  const r3 = await store.load('sess-archived');
  r3.walkthroughs.push({ id: 't1', turn: 1, title: 'Archived', files: [], commands: [], summaryMarkdown: '# Archived' });
  await store.save('sess-archived', r3);

  // When sessionPersistence is unavailable, prune deletes nothing (conservative guard).
  const noSvcRemoved = await store.pruneArchivedOrDeleted({});
  assert.deepEqual(noSvcRemoved, []);
  assert.equal((await readdir(dir)).filter(f => f.endsWith('.json')).length, 3);

  // When runtime confirms deletion or archival, only those session files (JSON + Markdown dir) are removed.
  const mockCtx = {
    sessions: { get: id => (id === 'sess-alive' ? { header: { id } } : undefined) },
    sessionPersistence: {
      async stat(id) {
        if (id === 'sess-deleted') return null;
        if (id === 'sess-archived') return { header: { id, archived: true } };
        return { header: { id, archived: false } };
      },
    },
  };
  const removed = await store.pruneArchivedOrDeleted(mockCtx);
  assert.deepEqual(removed.sort(), ['sess-archived', 'sess-deleted']);
  assert.deepEqual((await readdir(dir)).sort(), ['sess-alive', 'sess-alive.json']);
  const mdFiles = (await readdir(path.join(dir, 'sess-alive'))).sort();
  assert.deepEqual(mdFiles, ['turn-1.md', 'walkthrough.md']);
  const latestMd = await readFile(path.join(dir, 'sess-alive', 'walkthrough.md'), 'utf8');
  assert.match(latestMd, /# Alive/);
});

test('work-trail tracks in-place plan revisions (v1/v2), records substantive turns, ignores pure Q&A, and deletes on session archive/delete', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-work-trail-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));

  const store = createPlanStore({ storeDir: dir });
  const tracker = createWorkTrailTracker({ store, isWalkthroughEnabled: () => true });
  const session = { header: { id: 'sess-main', cwd: '/workspace/demo' } };

  // Pure Q&A turn without file edits, commands, or approved plan -> NOT recorded.
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
  await tracker.observeSessionEvent(session, {
    type: 'message/append',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Just an explanation.' }] } },
  });
  await tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } });
  assert.equal((await store.load('sess-main')).walkthroughs.length, 0);

  // Plan cycle with v1 then revised v2 in the SAME cycle.
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 2 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'call-plan-1', name: 'exit_plan_mode', args: { plan: '# Auth Upgrade\n\nv1 draft' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'call-plan-2', name: 'exit_plan_mode', args: { plan: '# Auth Upgrade\n\nv2 revised in place' } },
  });
  await tracker.observeSessionEvent(session, { type: 'tool/result', data: { callId: 'call-plan-2', result: { approved: true } } });
  await tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: false } });

  const afterPlan = await store.load('sess-main');
  assert.equal(afterPlan.planCycles.length, 1);
  assert.equal(afterPlan.planCycles[0].status, 'closed');
  assert.deepEqual(
    afterPlan.planCycles[0].revisions.map(r => [r.rev, r.callId]),
    [[2, 'call-plan-2']],
  );

  // Substantive implementation turn -> recorded with linked plan, file changes, command result, and summary.
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 3 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'c-edit', name: 'edit_file', args: { path: 'src/auth.js' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'c-write', name: 'write_file', args: { path: 'test/auth.test.mjs' } },
  });
  await tracker.observeSessionEvent(session, { type: 'tool/result', data: { callId: 'c-edit', isError: false } });
  await tracker.observeSessionEvent(session, { type: 'tool/result', data: { callId: 'c-write', isError: false } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'c-cmd', name: 'run_command', args: { CommandLine: 'npm test' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/result',
    data: { callId: 'c-cmd', ok: true, exitCode: 0 },
  });
  await tracker.observeSessionEvent(session, {
    type: 'message/append',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: '# Auth Upgrade Complete\n\nAll tests pass.' }] } },
  });
  await tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'normal' } } });

  const afterImpl = await store.load('sess-main');
  assert.equal(afterImpl.walkthroughs.length, 1);
  const wt = afterImpl.walkthroughs[0];
  assert.equal(wt.turn, 3);
  assert.equal(wt.title, 'Auth Upgrade Complete');
  assert.deepEqual(wt.planRef, { cycleId: 'cycle-1', rev: 2, title: 'Auth Upgrade', callId: 'call-plan-2' });
  assert.deepEqual(wt.files, [
    { action: 'MODIFY', path: 'src/auth.js' },
    { action: 'NEW', path: 'test/auth.test.mjs' },
  ]);
  assert.deepEqual(wt.commands, [{ command: 'npm test', ok: true }]);

  // Subagent events are ignored.
  await tracker.observeSessionEvent(
    { header: { id: 'sub-1', origin: 'subagent', parentSessionId: 'sess-main' } },
    { type: 'tool/call', data: { name: 'write_file', args: { path: 'x.js' } } },
  );
  assert.deepEqual((await readdir(dir)).sort(), ['sess-main', 'sess-main.json']);

  // Session archive/delete immediately deletes both JSON and persisted Markdown directory.
  await tracker.observeSessionEvent(session, { type: 'session/archive', data: {} });
  assert.deepEqual(await readdir(dir), []);
});

test('DSH 0.2.x wire shapes (data.arguments JSON, file_path, apply_patch, assistant/message, nested tool/result callId) create Markdown walkthroughs and skip plan-only turns', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-v02-wire-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));

  const store = createPlanStore({ storeDir: dir });
  const pushedPlans = [];
  const pushedWalkthroughs = [];
  const tracker = createWorkTrailTracker({
    store,
    isWalkthroughEnabled: () => true,
    onPlanRevision: payload => pushedPlans.push(payload),
    onWalkthroughCreated: payload => pushedWalkthroughs.push(payload),
  });
  const session = { header: { id: 'sess-v02', cwd: '/workspace/demo' } };

  // 1. Plan Mode turn with serialized arguments JSON -> captures v1 & v2, skips Walkthrough creation!
  await tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: true } });
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: {
      callId: 'call-v1',
      name: 'run_code',
      arguments: JSON.stringify({ code: 'return await tools.exit_plan_mode({ plan: "# Real Plan\\n\\nv1 body" });' }),
    },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: {
      callId: 'call-v2',
      name: 'exit_plan_mode',
      arguments: JSON.stringify({ plan: '# Real Plan\n\nv2 revised body' }),
    },
  });
  await tracker.observeSessionEvent(session, { type: 'tool/result', data: { message: { source: { callId: 'call-v2' }, isError: false, content: [{ type: 'text', text: 'Plan approved — plan mode exited; carry out the plan starting with your next step.' }] } } });
  await tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } });
  assert.equal(pushedPlans.length, 2);
  assert.equal(pushedWalkthroughs.length, 0, 'Approval alone must not create or pop up a Walkthrough');

  // 2. Exit Plan Mode, then run a real DSH 0.2.x substantive implementation turn.
  await tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: false } });
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 2 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: {
      callId: 'call-write',
      name: 'write',
      arguments: JSON.stringify({ file_path: '/workspace/demo/src/new-feature.js', content: 'export const x = 1;' }),
    },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: {
      callId: 'call-patch',
      name: 'apply_patch',
      arguments: JSON.stringify({
        patch: '*** Begin Patch\n*** Update File: src/app.js\n@@\n-old\n+new\n*** Delete File: src/legacy.js\n*** End Patch',
      }),
    },
  });
  for (const callId of ['call-write', 'call-patch']) {
    await tracker.observeSessionEvent(session, { type: 'tool/result', data: { message: { source: { callId }, isError: false } } });
  }
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: {
      callId: 'call-cmd',
      name: 'exec_command',
      arguments: JSON.stringify({ command: 'npm run test:unit' }),
    },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/result',
    data: { message: { source: { callId: 'call-cmd' }, isError: true } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'assistant/message',
    data: {
      message: {
        content: [
          { type: 'reasoning', text: 'internal thought should be ignored' },
          { type: 'text', text: '# Real Feature Delivered\n\nImplemented `src/new-feature.js` and updated `src/app.js`.' },
        ],
      },
    },
  });
  await tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'normal' } } });

  assert.equal(pushedWalkthroughs.length, 1);
  const wt = pushedWalkthroughs[0].entry;
  assert.equal(wt.title, 'Real Feature Delivered');
  assert.equal(wt.markdownFile, 'turn-2.md');
  assert.deepEqual(wt.planRef, { cycleId: 'cycle-1', rev: 2, title: 'Real Plan', callId: 'call-v2' });
  assert.deepEqual(wt.files, [
    { action: 'NEW', path: 'src/new-feature.js' },
    { action: 'MODIFY', path: 'src/app.js' },
    { action: 'DELETE', path: 'src/legacy.js' },
  ]);
  assert.deepEqual(wt.commands, [{ command: 'npm run test:unit', ok: false }]);
  assert.doesNotMatch(wt.summaryMarkdown, /internal thought/);

  const savedTurnMd = await readFile(path.join(dir, 'sess-v02', 'turn-2.md'), 'utf8');
  assert.match(savedTurnMd, /# Real Feature Delivered/);
  assert.match(savedTurnMd, /`\[NEW\]` `src\/new-feature\.js`/);
  assert.match(savedTurnMd, /FAILED: `npm run test:unit`/);

  // 3. Forced walkthrough capture (/walkthrough refresh) records even without file edits.
  tracker.requestForcedWalkthrough('sess-v02');
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 3 } });
  await tracker.observeSessionEvent(session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '# Refreshed Walkthrough\n\nManual recap.' }] } },
  });
  await tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'normal' } } });
  assert.equal(pushedWalkthroughs.length, 2);
  assert.equal(pushedWalkthroughs[1].entry.markdownFile, 'turn-3.md');
});

test('host exposes /walkthrough command, /better-plan/api/state route, and deletes store on global session/delete', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-host-trail-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));

  const commands = new Map();
  const routes = new Map();
  const listeners = new Map();
  const steered = [];

  const mockSession = { header: { id: 's-host', cwd: '/workspace/app' } };
  const mockAgent = { session: mockSession, steer: msg => steered.push(msg) };
  const mockCtx = {
    commands: {
      register(def) {
        commands.set(def.name, def);
        return () => commands.delete(def.name);
      },
    },
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };

  applyHost(mockCtx, { __storeDirForTests: dir });
  assert.ok(commands.has('walkthrough'));
  assert.ok(routes.has('/better-plan/api/state'));
  assert.ok(routes.has('/better-plan/api/plan/record'));
  assert.ok(routes.has('/better-plan/api/stream'));

  // Connect an SSE subscriber to verify live walkthrough/created, plan/revision, and walkthrough/open pushes.
  const sseChunks = [];
  let sseCloseCb = null;
  routes.get('/better-plan/api/stream')(
    { method: 'GET', url: '/better-plan/api/stream', headers: {}, on(ev, cb) { if (ev === 'close') sseCloseCb = cb; } },
    { writeHead() {}, write(chunk) { sseChunks.push(chunk); }, end() {}, on() {} },
  );
  assert.match(sseChunks[0], /"type":"connected"/);

  // Emit a substantive turn via session/event.
  for (const fn of listeners.get('session/event') ?? []) {
    await fn(mockSession, { type: 'turn/start', data: { turn: 1 } });
    await fn(mockSession, { type: 'tool/call', data: { callId: 'c1', name: 'edit_file', args: { path: 'README.md' } } });
    await fn(mockSession, { type: 'tool/result', data: { callId: 'c1', isError: false } });
    await fn(mockSession, { type: 'turn/end', data: { turn: 1 } });
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sseChunks.some(c => c.includes('"type":"walkthrough/created"')), true);

  // Query /better-plan/api/state.
  const invoke = async (routePath, body) => {
    let status = 200;
    let out = '';
    await routes.get(routePath)(
      { method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield JSON.stringify(body); } },
      { writeHead(c) { status = c; }, end(s) { out = s ?? ''; } },
    );
    return { status, json: JSON.parse(out) };
  };

  const stateRes = await invoke('/better-plan/api/state', { sessionId: 's-host' });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json.ok, true);
  assert.equal(stateRes.json.config.autoOpenWalkthrough, true);
  assert.equal(stateRes.json.walkthroughs.length, 1);

  // /better-plan/api/plan/record overwrites old draft with latest, upgrades non-authoritative callId,
  // preserves trailing newline verbatim, and broadcasts plan/revision via SSE.
  const rec1 = await invoke('/better-plan/api/plan/record', {
    sessionId: 's-host',
    callId: 'ptc-outer-1',
    markdown: '# Host Plan\n\nv1',
    authoritative: false,
  });
  assert.equal(rec1.status, 200);
  assert.equal(rec1.json.planCycles[0].revisions.length, 1);
  // Authoritative client report upgrades callId and raw markdown (with trailing \n) without incrementing rev.
  const rec1Auth = await invoke('/better-plan/api/plan/record', {
    sessionId: 's-host',
    callId: 'real-plan-1',
    markdown: '# Host Plan\n\nv1\n',
    authoritative: true,
  });
  assert.equal(rec1Auth.json.planCycles[0].revisions.length, 1);
  assert.equal(rec1Auth.json.planCycles[0].revisions[0].rev, 1);
  assert.equal(rec1Auth.json.planCycles[0].revisions[0].callId, 'real-plan-1');
  assert.equal(rec1Auth.json.planCycles[0].revisions[0].markdown, '# Host Plan\n\nv1\n');
  // Revising discards v1 and keeps only v2 verbatim.
  const rec2 = await invoke('/better-plan/api/plan/record', {
    sessionId: 's-host',
    callId: 'real-plan-2',
    markdown: '# Host Plan\n\nv2\n',
    authoritative: true,
  });
  assert.equal(rec2.json.planCycles[0].revisions.length, 1);
  assert.equal(rec2.json.planCycles[0].revisions[0].rev, 2);
  assert.equal(rec2.json.planCycles[0].revisions[0].callId, 'real-plan-2');
  assert.equal(rec2.json.planCycles[0].revisions[0].markdown, '# Host Plan\n\nv2\n');
  assert.equal(sseChunks.some(c => c.includes('"type":"plan/revision"')), true);

  // /walkthrough bare returns summary and pushes walkthrough/open via SSE; /walkthrough refresh steers the agent.
  const digest = await commands.get('walkthrough').handler({ agent: mockAgent, rawInput: '' });
  assert.equal(digest.kind, 'success');
  assert.match(digest.text, /Turn #1/);
  assert.equal(sseChunks.some(c => c.includes('"type":"walkthrough/open"')), true);

  const refreshed = await commands.get('walkthrough').handler({ agent: mockAgent, rawInput: 'refresh' });
  assert.equal(refreshed.kind, 'success');
  assert.equal(steered.length, 1);
  assert.match(steered[0].content[0].text, /README\.md/);

  sseCloseCb?.();

  // Global session/delete removes persisted session file and Markdown dir.
  for (const fn of listeners.get('session/delete') ?? []) {
    await fn({ sessionId: 's-host' });
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(await readdir(dir), []);
});

test('built client registers Walkthrough tab, auto-opens it via SSE, and deduplicates revised plan tabs via sidebarRight.openTabs', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  const eventSources = [];
  class FakeEventSource {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.listeners = new Map();
      this.closed = false;
      eventSources.push(this);
    }
    addEventListener(type, cb) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    removeEventListener(type, cb) {
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(type, list.filter(fn => fn !== cb));
    }
    emit(type, data) {
      for (const cb of this.listeners.get(type) ?? []) cb({ data: JSON.stringify(data) });
    }
    close() { this.closed = true; }
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    EventSource: FakeEventSource,
    queueMicrotask,
    console,
  };
  vm.runInNewContext(clientCode, sandbox);
  const customRequire = (modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return { createPortal: node => node };
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  };
  const syncChunks = new Map();
  for (const chunkFile of ['./client.panel.js', './client.markdown.js']) {
    let chunkReg;
    const chunkCode = await readFile(path.join(pkgRoot, 'lib', chunkFile.slice(2)), 'utf8');
    const prevLoader = sandbox.window.__ModuleLoader__;
    sandbox.window.__ModuleLoader__ = { load(spec) { chunkReg = spec; } };
    try {
      vm.runInNewContext(chunkCode, sandbox);
    } finally {
      sandbox.window.__ModuleLoader__ = prevLoader;
    }
    syncChunks.set(chunkFile, chunkReg);
  }
  const materialized = new Map();
  const materializeSync = (spec) => {
    if (materialized.has(spec)) return materialized.get(spec);
    const reg = syncChunks.get(spec);
    if (!reg) return undefined;
    const mod = reg.factory(customRequire);
    materialized.set(spec, mod);
    return mod;
  };
  customRequire.async = Object.assign((spec) => {
    const sync = materializeSync(spec);
    return sync !== undefined ? Promise.resolve(sync) : Promise.reject(new Error(`Unexpected chunk: ${spec}`));
  }, { getSync: materializeSync });
  const exportsObj = captured.factory(customRequire);

  let registeredWtTab = null;
  let registeredPlanTab = null;
  const openedTabs = [];
  const closedTabs = [];
  let openTabsSnap = [
    { sessionId: 's-1', tabId: 'tab-plan-1', kind: 'plan', contentId: 'dsh-resource://plan/s-1/call-1' },
  ];
  const openTabsListeners = new Set();

  const mockScope = {
    betterSidebar: {
      version: '0.33.0',
      fileIcon: () => null,
      openFile: () => {},
      isTabEnabled: () => true,
      openTab(seed, scopeArg) {
        openedTabs.push({ seed, scopeArg });
      },
      registerTab(def) {
        registeredWtTab = def;
        return () => {};
      },
    },
    sidebarRight: {
      mounted: { getSnapshot: () => 's-1' },
      openTabs: {
        getSnapshot: () => openTabsSnap,
        subscribe(fn) {
          openTabsListeners.add(fn);
          return () => openTabsListeners.delete(fn);
        },
      },
      close(tabId) {
        closedTabs.push(tabId);
        openTabsSnap = openTabsSnap.filter(row => row.tabId !== tabId);
      },
    },
    sidebarRightTabs: {
      get: () => ({ id: '@deepseek-ai/dsh-client-ui-plan', kind: 'plan' }),
      subscribe: () => () => {},
      register(def) {
        registeredPlanTab = def;
        return () => {};
      },
    },
    uiSession: { sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} } },
    slots: {
      inject: (_name, factory) => factory(),
      register: () => () => {},
    },
    locale: {
      register: () => () => {},
      bind: () => t,
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockScope); },
  };

  exportsObj.apply(mockScope);
  assert.equal(registeredPlanTab?.multiple, false);
  assert.equal(registeredWtTab?.id, 'better-plan:walkthrough');
  assert.equal(registeredWtTab?.single, true);
  assert.equal(registeredWtTab?.order, 60);
  assert.equal(typeof registeredWtTab?.component, 'function', 'Better Sidebar registerTab requires a `component` function (never `render`)');
  assert.equal(registeredWtTab?.render, undefined, 'Stale `render` property must not be passed to Better Sidebar registerTab');
  assert.equal(typeof registeredWtTab?.icon, 'function');

  const iconHtml = renderToStaticMarkup(registeredWtTab.icon(14));
  assert.match(iconHtml, /<svg[^>]*width="14"[^>]*height="14"/);

  // 1. SSE walkthrough/created updates the shared store AND auto-opens the Walkthrough sidebar tab.
  assert.equal(eventSources.length, 1);
  assert.match(eventSources[0].url, /\/better-plan\/api\/stream\?sessionId=s-1$/);
  eventSources[0].emit('message', {
    type: 'plan/revision',
    sessionId: 's-1',
    planCycles: [{ cycleId: 'cycle-1', revisions: [{ rev: 2, callId: 'call-2', markdown: '# Approved version' }] }],
  });
  eventSources[0].emit('message', {
    type: 'walkthrough/created',
    sessionId: 's-1',
    config: { enableWalkthrough: true, autoOpenWalkthrough: true, reusePlanView: true },
    entry: {
      id: 'turn-2-1',
      turn: 2,
      title: 'Live Pushed Summary',
      planRef: { cycleId: 'cycle-1', rev: 2, callId: 'call-2', title: 'Approved version' },
      markdownFile: 'turn-2.md',
      files: [{ action: 'MODIFY', path: 'src/app.js' }],
      commands: [{ command: 'npm test', ok: true }],
      toolCount: 2,
      summaryMarkdown: '# Live Pushed Summary\n\nEverything passed.',
    },
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(openedTabs)),
    [{ seed: { type: 'better-plan:walkthrough', reveal: true }, scopeArg: { sessionId: 's-1' } }],
  );

  // Render exactly the way dsh-better-sidebar mounts custom tabs: React.createElement(tabDef.component, { scope })
  const wtHtml = renderToStaticMarkup(
    React.createElement(registeredWtTab.component, { scope: { sessionId: 's-1' } }),
  );
  assert.match(wtHtml, /Live Pushed Summary/);
  assert.match(wtHtml, /Saved turn-2\.md/);
  assert.match(wtHtml, /<button[^>]*>Open linked plan: Approved version v2<\/button>/);

  // 2. When a revised plan tab (call-2) opens alongside call-1, the deduplicator closes old tab-plan-1
  // while leaving subagent plan tabs untouched.
  openTabsSnap = [
    { sessionId: 's-1', tabId: 'tab-plan-1', kind: 'plan', contentId: 'dsh-resource://plan/s-1/call-1' },
    { sessionId: 's-1', tabId: 'tab-plan-2', kind: 'plan', contentId: 'dsh-resource://plan/s-1/call-2' },
    { sessionId: 's-1', tabId: 'tab-sub-plan', kind: 'plan', contentId: 'dsh-resource://plan/subagent/s-1/sub-a/one-shot/call-sub' },
  ];
  for (const fn of openTabsListeners) fn();
  await new Promise(resolve => queueMicrotask(resolve));
  assert.deepEqual(closedTabs, ['tab-plan-1']);
  assert.deepEqual(openTabsSnap.map(r => r.tabId), ['tab-plan-2', 'tab-sub-plan']);
});

test('PlanBody discards old revision and keeps annotations bound across trailing newline & PTC run_code outer callId', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  const eventSources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      eventSources.push(this);
    }
    addEventListener(type, cb) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    removeEventListener() {}
    emit(type, data) {
      for (const cb of this.listeners.get(type) ?? []) cb({ data: JSON.stringify(data) });
    }
    close() {}
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    EventSource: FakeEventSource,
    console,
  };
  vm.runInNewContext(clientCode, sandbox);
  const customRequire = (modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return { createPortal: node => node };
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  };
  const syncChunks = new Map();
  for (const chunkFile of ['./client.panel.js', './client.markdown.js']) {
    let chunkReg;
    const chunkCode = await readFile(path.join(pkgRoot, 'lib', chunkFile.slice(2)), 'utf8');
    const prevLoader = sandbox.window.__ModuleLoader__;
    sandbox.window.__ModuleLoader__ = { load(spec) { chunkReg = spec; } };
    try {
      vm.runInNewContext(chunkCode, sandbox);
    } finally {
      sandbox.window.__ModuleLoader__ = prevLoader;
    }
    syncChunks.set(chunkFile, chunkReg);
  }
  const materialized = new Map();
  const materializeSync = (spec) => {
    if (materialized.has(spec)) return materialized.get(spec);
    const reg = syncChunks.get(spec);
    if (!reg) return undefined;
    const mod = reg.factory(customRequire);
    materialized.set(spec, mod);
    return mod;
  };
  customRequire.async = Object.assign((spec) => {
    const sync = materializeSync(spec);
    return sync !== undefined ? Promise.resolve(sync) : Promise.reject(new Error(`Unexpected chunk: ${spec}`));
  }, { getSync: materializeSync });
  const exportsObj = captured.factory(customRequire);

  const v1Raw = '# Auth Upgrade\n\nOld draft v1.\n';
  const v2Raw = '# Auth Upgrade\n\nRevised draft v2 with trailing newline.\n';
  let pendingInteraction = {
    sessionId: 's-ann',
    kind: 'plan-review',
    key: 'review-key-2',
    questions: [{
      id: 'plan-review',
      detail: v2Raw,
      intent: { kind: 'plan-review', callId: 'real-call-2', approve: 'Approve', revise: 'Revise' },
      options: [{ label: 'Approve' }, { label: 'Revise' }],
    }],
    snapshot: () => ({ closed: false, channel: 'waterfall' }),
    subscribe: () => () => {},
    answer: async () => {},
  };

  let bodySlotEntry = null;
  const mockScope = {
    betterSidebar: {
      version: '0.33.0',
      fileIcon: () => null,
      openFile: () => {},
      registerTab: () => () => {},
    },
    sidebarRightTabs: {
      get: () => ({ id: '@deepseek-ai/dsh-client-ui-plan', kind: 'plan' }),
      subscribe: () => () => {},
      register: () => () => {},
    },
    uiSession: {
      sessionStatus: {
        getSnapshot: () => new Map([['s-ann', { pendingInteraction }]]),
        subscribe: () => () => {},
      },
    },
    slots: {
      inject: (_name, factory) => factory(),
      register(meta, Component) {
        if (meta.name === 'sidebar.right.pane.tab') bodySlotEntry = { meta, Component };
        return () => {};
      },
    },
    locale: {
      register: () => () => {},
      bind: () => t,
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockScope); },
  };

  exportsObj.apply(mockScope);
  assert.ok(bodySlotEntry, 'PlanBodySlot must register');

  // Simulate Host SSE pushing v2 with outer PTC run_code callId and trimmed text (the exact failure case!).
  eventSources[0].emit('message', {
    type: 'plan/revision',
    sessionId: 's-ann',
    planCycles: [{
      cycleId: 'cycle-1',
      status: 'active',
      revisions: [{ rev: 2, callId: 'ptc-outer-2', title: 'Auth Upgrade', markdown: v2Raw.trim() }],
    }],
    config: { reusePlanView: true, enableWalkthrough: true, autoOpenWalkthrough: true },
  });

  // Render the OLD v1 tab (still on address call-1) -> must replace in-place with v2Raw and keep annotations active!
  const injected = bodySlotEntry.meta.inject('s-ann');
  const html = renderToStaticMarkup(React.createElement(bodySlotEntry.Component, {
    ...injected,
    t,
    useTabInfo: () => ({
      tab: {
        id: 'tab-1',
        title: 'Plan',
        visible: true,
        navigation: { address: 'dsh-resource://plan/s-ann/real-call-1', params: undefined },
      },
    }),
    useResource: () => ({ status: 'live', value: { markdown: v1Raw, title: 'Auth Upgrade' } }),
  }));

  assert.match(html, /Revised draft v2 with trailing newline/, 'Reused tab must immediately display latest v2 plan');
  assert.doesNotMatch(html, /Old draft v1/, 'Old v1 plan content must be discarded');
  assert.doesNotMatch(html, /class="dbp-rev-bar"/, 'Historical revision switcher bar must not be rendered');
  assert.match(html, /<section class="dbp-annotations"/, 'Plan annotations must remain bound and visible on revised plan');
});
