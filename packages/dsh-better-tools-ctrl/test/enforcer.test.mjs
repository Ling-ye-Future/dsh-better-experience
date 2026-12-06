import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CapabilityEnforcer, RulesStore } from '../lib/index.js';

function createMockHost() {
  const agents = new Map();
  const restrictions = new Map();
  const skillShadows = new Map();
  const promptNotes = new Map();

  let toolGuard;
  let assembleListener;
  let createdListener;
  const listeners = new Map();
  const disposeCounts = {
    restrict: new Map(),
    shadow: new Map(),
    note: new Map(),
  };

  const bump = (map, id) => map.set(id, (map.get(id) ?? 0) + 1);

  const toolSchemas = [
    { name: 'read_file', description: 'Read a file' },
    { name: 'bash', description: 'Run shell command' },
    { name: 'mcp__github__list_prs', description: 'List pull requests' },
    { name: 'mcp__github__delete_repo', description: 'Delete repo' },
  ];

  const skillDefs = new Map([
    [
      'release-bot',
      {
        name: 'release-bot',
        description: 'Automate releases',
        content: 'Release instructions',
        source: 'workspace',
        provider: 'filesystem',
      },
    ],
  ]);

  let customSkillsList;
  let customSkillsGet;

  const makeAgent = (id, cwd, parentSessionId) => {
    const shadows = new Map();
    const activeShadowHandles = [];
    skillShadows.set(id, shadows);
    const agent = {
      id,
      session: { header: { cwd, ...(parentSessionId ? { parentSessionId } : {}) } },
      ctx: {
        active: true,
        get(name) {
          if (name === 'tools') {
            return {
              restrict({ deny }) {
                restrictions.set(id, [...deny]);
                return () => {
                  bump(disposeCounts.restrict, id);
                  if (restrictions.get(id)?.join(',') === deny.join(',')) {
                    restrictions.delete(id);
                  }
                };
              },
            };
          }
          if (name === 'skills') {
            return {
              register(def) {
                const token = { name: def.name, disposed: false };
                activeShadowHandles.push(token);
                shadows.set(def.name, def.invocation);
                return () => {
                  token.disposed = true;
                  bump(disposeCounts.shadow, id);
                  shadows.delete(def.name);
                };
              },
            };
          }
          if (name === 'systemPrompt') {
            return {
              context(entry) {
                promptNotes.set(id, entry.text);
                return () => {
                  bump(disposeCounts.note, id);
                  promptNotes.delete(id);
                };
              },
            };
          }
          return undefined;
        },
      },
      _shadowHandles: activeShadowHandles,
    };
    agents.set(id, agent);
    return agent;
  };

  const host = {
    get(name) {
      if (name === 'tools') {
        return {
          schemas: () => toolSchemas,
          guard: (fn) => {
            toolGuard = fn;
            return () => {
              toolGuard = undefined;
            };
          },
        };
      }
      if (name === 'skills') {
        return {
          list: async (lookup) =>
            customSkillsList ? customSkillsList(lookup, [...skillDefs.values()]) : [...skillDefs.values()],
          get: async (skillName, lookup) =>
            customSkillsGet ? customSkillsGet(skillName, lookup, skillDefs.get(skillName)) : skillDefs.get(skillName),
        };
      }
      if (name === 'agents') {
        return {
          get: (id) => agents.get(id),
          list: () => agents.values(),
        };
      }
      if (name === 'workspaceRegistry') {
        return { list: () => ['/repo/alpha'] };
      }
      return undefined;
    },
    on(event, listener) {
      if (event === 'system-prompt/assemble') assembleListener = listener;
      if (event === 'agent/created') createdListener = listener;
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => { /* noop */ };
    },
    effect() { /* noop */ },
  };

  return {
    host,
    agents,
    makeAgent,
    restrictions,
    skillShadows,
    promptNotes,
    disposeCounts,
    setSkillsHooks: ({ list, get } = {}) => {
      customSkillsList = list;
      customSkillsGet = get;
    },
    getGuard: () => toolGuard,
    fireAssemble: async (agent, tools) =>
      assembleListener(
        {},
        { agent },
        async () => ({ tools }),
      ),
    fireCreated: async (agent) => createdListener?.({ agent }),
    fireEvent: async (event, payload) => {
      for (const fn of listeners.get(event) ?? []) {
        await fn(payload);
      }
    },
  };
}

test('enforces tool restriction, prompt filtering, guard interception, skill shadowing, and subagent cascade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-enforcer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new RulesStore(join(dir, 'rules.json'));
  const mock = createMockHost();
  const enforcer = new CapabilityEnforcer(mock.host, store);
  enforcer.install();

  await store.setRule('global', undefined, 'tool', 'bash', 'deny');
  await store.setRule('session', 'parent-s1', 'mcpServer', 'github', 'deny');
  await store.setRule('session', 'parent-s1', 'mcpTool', 'mcp__github__list_prs', 'allow');
  await store.setRule('session', 'parent-s1', 'skill', 'release-bot', 'deny');

  const parent = mock.makeAgent('parent-s1', '/repo/alpha');
  const child = mock.makeAgent('child-s2', '/repo/alpha', 'parent-s1');

  await mock.fireCreated(parent);
  await mock.fireCreated(child);

  assert.deepEqual(mock.restrictions.get('parent-s1')?.sort(), ['bash', 'mcp__github__delete_repo']);
  assert.deepEqual(mock.restrictions.get('child-s2')?.sort(), ['bash', 'mcp__github__delete_repo']);

  assert.deepEqual(mock.skillShadows.get('child-s2')?.get('release-bot'), {
    modelInvocable: false,
    userInvocable: true,
  });

  const assembled = await mock.fireAssemble(child, [
    { name: 'read_file' },
    { name: 'bash' },
    { name: 'mcp__github__list_prs' },
    { name: 'mcp__github__delete_repo' },
  ]);
  assert.deepEqual(assembled.tools?.map(tool => tool.name), ['read_file', 'mcp__github__list_prs']);

  const guard = mock.getGuard();
  assert.equal(typeof guard, 'function');
  assert.match(guard({ name: 'bash', agent: { id: 'child-s2' } }), /dsh-better-tools-ctrl.*disabled/i);
  assert.equal(guard({ name: 'read_file', agent: { id: 'child-s2' } }), undefined);
  assert.match(
    guard({ name: 'skill', arguments: { name: 'release-bot' }, agent: { id: 'child-s2' } }),
    /release-bot/,
  );

  const note = mock.promptNotes.get('child-s2')?.() ?? '';
  assert.match(note, /dsh-better-tools-ctrl/);
  assert.match(note, /bash/);
  assert.match(note, /release-bot/);

  // Live re-enable in child session immediately updates restriction & releases shadow
  await store.setRule('session', 'child-s2', 'tool', 'bash', 'allow');
  await store.setRule('session', 'child-s2', 'skill', 'release-bot', 'allow');
  assert.deepEqual(mock.restrictions.get('child-s2'), ['mcp__github__delete_repo']);
  assert.equal(mock.skillShadows.get('child-s2')?.has('release-bot'), false);
});

test('evicts closed/disposed agents via lifecycle events and syncAllAgents pruning', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-evict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new RulesStore(join(dir, 'rules.json'));
  const mock = createMockHost();
  const enforcer = new CapabilityEnforcer(mock.host, store);
  enforcer.install();

  await store.setRule('global', undefined, 'tool', 'bash', 'deny');
  await store.setRule('global', undefined, 'skill', 'release-bot', 'deny');

  const a1 = mock.makeAgent('sess-live', '/repo/alpha');
  const a2 = mock.makeAgent('sess-deleted', '/repo/alpha');
  const a3 = mock.makeAgent('sess-gone', '/repo/alpha');
  const a4 = mock.makeAgent('sess-inactive', '/repo/alpha');

  await mock.fireCreated(a1);
  await mock.fireCreated(a2);
  await mock.fireCreated(a3);
  await mock.fireCreated(a4);
  assert.equal(enforcer.states.size, 4);

  // 1. Lifecycle event immediately evicts and disposes handles
  mock.agents.delete('sess-deleted');
  await mock.fireEvent('session/delete', { sessionId: 'sess-deleted' });
  assert.equal(enforcer.states.has('sess-deleted'), false);
  assert.equal(mock.restrictions.has('sess-deleted'), false);
  assert.equal(mock.promptNotes.has('sess-deleted'), false);
  assert.equal(mock.skillShadows.get('sess-deleted')?.size, 0);
  assert.ok((mock.disposeCounts.restrict.get('sess-deleted') ?? 0) >= 1);
  assert.ok((mock.disposeCounts.shadow.get('sess-deleted') ?? 0) >= 1);
  assert.ok((mock.disposeCounts.note.get('sess-deleted') ?? 0) >= 1);

  // 2. Removed from agents registry OR ctx.scope.active === false gets pruned on syncAllAgents
  mock.agents.delete('sess-gone');
  a4.ctx.scope = { active: false };
  await enforcer.syncAllAgents();

  assert.equal(enforcer.states.size, 1);
  assert.equal(enforcer.states.has('sess-live'), true);
  assert.equal(enforcer.states.has('sess-gone'), false);
  assert.equal(enforcer.states.has('sess-inactive'), false);
  assert.equal(mock.restrictions.has('sess-gone'), false);
  assert.equal(mock.restrictions.has('sess-inactive'), false);
  assert.equal(mock.skillShadows.get('sess-gone')?.size, 0);
  assert.equal(mock.skillShadows.get('sess-inactive')?.size, 0);
});

test('serializes concurrent syncAgent calls and prevents stale deny sets or leaked shadow disposers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new RulesStore(join(dir, 'rules.json'));
  const mock = createMockHost();
  const enforcer = new CapabilityEnforcer(mock.host, store);
  enforcer.install();

  await store.setRule('global', undefined, 'tool', 'bash', 'deny');
  await store.setRule('global', undefined, 'skill', 'release-bot', 'deny');

  const agent = mock.makeAgent('sess-race', '/repo/alpha');

  let resolveFirstList;
  let firstListStartedResolve;
  const firstListStarted = new Promise((resolve) => {
    firstListStartedResolve = resolve;
  });
  let listCalls = 0;
  mock.setSkillsHooks({
    list: (_lookup, defaults) => {
      listCalls += 1;
      if (listCalls === 1) {
        firstListStartedResolve();
        return new Promise((resolve) => {
          resolveFirstList = () => resolve(defaults);
        });
      }
      return Promise.resolve(defaults);
    },
  });

  // Fire first syncAgent (blocks inside collectSkills)
  const sync1 = enforcer.syncAgent(agent);
  await firstListStarted;

  // While sync1 is blocked, update rules to allow bash & release-bot and queue newer syncs
  const mutation1 = store.setRule('session', 'sess-race', 'tool', 'bash', 'allow');
  const mutation2 = store.setRule('session', 'sess-race', 'skill', 'release-bot', 'allow');
  // Let mutation1 write and enqueue its listener behind sync1 before releasing sync1
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Release sync1 now — it must detect superseding generation and skip stale apply
  resolveFirstList();
  await Promise.all([sync1, mutation1, mutation2]);

  // Final state must reflect latest rules (no bash deny, no active release-bot shadow)
  assert.equal(mock.restrictions.has('sess-race'), false);
  assert.equal(mock.skillShadows.get('sess-race')?.size, 0);
  // Zero leaked shadow handles
  assert.equal(agent._shadowHandles.filter((h) => !h.disposed).length, 0);

  // Also verify eviction while skillsSvc.get() is in-flight leaks zero shadows
  let resolveSkillGet;
  let skillGetStartedResolve;
  const skillGetStarted = new Promise((resolve) => {
    skillGetStartedResolve = resolve;
  });
  mock.setSkillsHooks({
    get: (_name, _lookup, def) => {
      skillGetStartedResolve();
      return new Promise((resolve) => {
        resolveSkillGet = () => resolve(def);
      });
    },
  });

  const agent2 = mock.makeAgent('sess-evict-race', '/repo/alpha');
  const syncEvict = enforcer.syncAgent(agent2);
  await skillGetStarted;
  enforcer.evictAgent('sess-evict-race');
  resolveSkillGet();
  await syncEvict;

  assert.equal(enforcer.states.has('sess-evict-race'), false);
  assert.equal(mock.skillShadows.get('sess-evict-race')?.size, 0);
  assert.equal(agent2._shadowHandles.filter((h) => !h.disposed).length, 0);
});

test('works safely under strict Cordis Context Proxy on agent/created and isolates unexpected errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-better-tools-ctrl-strict-cordis-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const createStrictCordisProxy = (target, allowedProps) =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'symbol' || allowedProps.has(prop)) {
          const val = Reflect.get(obj, prop, receiver);
          return typeof val === 'function' ? val.bind(obj) : val;
        }
        throw new Error(`cannot get property "${String(prop)}" without inject`);
      },
    });

  const store = new RulesStore(join(dir, 'rules.json'));
  const mock = createMockHost();
  const warnings = [];
  const rawHostGet = mock.host.get.bind(mock.host);
  mock.host.get = (name, strict) => {
    if (name === 'logger') return { warn: (msg) => warnings.push(msg) };
    return rawHostGet(name, strict);
  };

  const strictHost = createStrictCordisProxy(mock.host, new Set(['get', 'on', 'effect', 'inject']));
  const enforcer = new CapabilityEnforcer(strictHost, store);
  enforcer.install();

  await store.setRule('global', undefined, 'tool', 'bash', 'deny');
  await store.setRule('global', undefined, 'skill', 'release-bot', 'deny');

  // Wrap agent.ctx in a strict Cordis Proxy that rejects "active", "disposed", "scope", "fiber", etc.
  const rawAgent = mock.makeAgent('sess-strict', '/repo/alpha');
  const effectCleanups = [];
  rawAgent.ctx.effect = (factory) => {
    const cleanup = factory();
    if (typeof cleanup === 'function') effectCleanups.push(cleanup);
  };
  const strictAgent = {
    ...rawAgent,
    ctx: createStrictCordisProxy(rawAgent.ctx, new Set(['get', 'effect'])),
  };
  mock.agents.set('sess-strict', strictAgent);

  // Must NOT throw `cannot get property "active" without inject` during session creation
  await mock.fireCreated(strictAgent);
  assert.deepEqual(mock.restrictions.get('sess-strict'), ['bash']);
  assert.equal(mock.skillShadows.get('sess-strict')?.has('release-bot'), true);
  assert.equal(mock.promptNotes.has('sess-strict'), true);
  assert.equal(effectCleanups.length, 1);

  // Disposing the agent's Cordis scope via ctx.effect cleanly evicts tracked state
  effectCleanups[0]();
  assert.equal(enforcer.states.has('sess-strict'), false);
  assert.equal(mock.restrictions.has('sess-strict'), false);
  assert.equal(mock.promptNotes.has('sess-strict'), false);
  assert.equal(mock.skillShadows.get('sess-strict')?.size, 0);

  // Unexpected error inside syncAgent must be isolated and logged, never aborting agent/created
  const origSync = enforcer.syncAgent.bind(enforcer);
  enforcer.syncAgent = () => {
    throw new Error('simulated host failure');
  };
  await assert.doesNotReject(() => mock.fireCreated(strictAgent));
  assert.ok(warnings.some((w) => w.includes('simulated host failure')));
  enforcer.syncAgent = origSync;
});
