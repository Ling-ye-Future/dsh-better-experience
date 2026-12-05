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

  const makeAgent = (id, cwd, parentSessionId) => {
    const shadows = new Map();
    skillShadows.set(id, shadows);
    const agent = {
      id,
      session: { header: { cwd, ...(parentSessionId ? { parentSessionId } : {}) } },
      ctx: {
        get(name) {
          if (name === 'tools') {
            return {
              restrict({ deny }) {
                restrictions.set(id, [...deny]);
                return () => {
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
                shadows.set(def.name, def.invocation);
                return () => {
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
                  promptNotes.delete(id);
                };
              },
            };
          }
          return undefined;
        },
      },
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
          list: async () => [...skillDefs.values()],
          get: async (skillName) => skillDefs.get(skillName),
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
      return () => { /* noop */ };
    },
    effect() { /* noop */ },
  };

  return {
    host,
    makeAgent,
    restrictions,
    skillShadows,
    promptNotes,
    getGuard: () => toolGuard,
    fireAssemble: async (agent, tools) =>
      assembleListener(
        {},
        { agent },
        async () => ({ tools }),
      ),
    fireCreated: async (agent) => createdListener?.({ agent }),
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
