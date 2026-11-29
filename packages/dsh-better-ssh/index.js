import z from '@deepseek-ai/schemastery';
import { createInbox, startLinkBridge } from './desktop-link.js';
import { createSshToolGuard } from './host/guard.js';
import { effectiveHosts, normalizeConfig, normalizeSessionExcludedHosts, normalizeSessionHosts, normalizeWorkspaceHosts } from './host/policy.js';
import { createRoutes } from './host/routes.js';
import { createScopeResolver } from './host/scope.js';
import { buildLinkPrompt, makeLinkTool } from './host/tool.js';
import { runRemote } from './remote/index.js';

export const inject = ['connection'];

const aliasSchema = z.string().min(1).max(256).pattern(/^\S(?:[^\x00-\x1f\x7f]*\S)?(?![\s\S])/u);
const workspaceKeySchema = z.string().min(1).max(1024).pattern(/^\S(?:[^\x00-\x1f\x7f]*\S)?(?![\s\S])/u);
const sessionKeySchema = z.string().min(1).max(200).pattern(/^[a-z0-9][a-z0-9._:-]{0,199}$/i);

export const Config = z.object({
  desktopLinkPort: z.number().step(1).min(1024).max(65535).default(45877)
    .description('IPv4 loopback port for links opened from Word, PDF, and HTML.'),
  roots: z.dict(z.array(z.string().max(4096).pattern(/^(?!.*\/(?:\.{1,2}|\.dsh-better-ssh)(?:\/|$))(?:\/|\/[^/\x00-\x1f\x7f]+(?:\/[^/\x00-\x1f\x7f]+)*)(?![\s\S])/u)).max(64),
    aliasSchema).max(128).default({}).volatile()
    .description('Remote absolute directory roots by configured SSH alias; for example lab: ["/srv/project"]. No access by default.'),
  workspaceHosts: z.dict(z.array(aliasSchema).max(128), workspaceKeySchema).max(256).default({}).volatile()
    .description('Allowed SSH host aliases per workspace key (workspaceId or canonical cwd). Empty/absent locks all SSH hosts by default.'),
  sessionHosts: z.dict(z.array(aliasSchema).max(128), sessionKeySchema).max(512).default({}).volatile()
    .description('Allowed SSH host aliases per session ID (intersected with workspaceHosts). Empty/absent locks all SSH hosts for that session by default.'),
  sessionExcludedHosts: z.dict(z.array(aliasSchema).max(128), sessionKeySchema).max(512).default({}).volatile()
    .description('Legacy per-session SSH host exclusions kept for backward compatibility.'),
});

function readVolatile(ref) {
  return typeof ref?.get === 'function' ? ref.get() : ref;
}

function detectRichViewer(ctx) {
  try {
    const entries = ctx?.loader?.entries?.();
    if (!entries) return false;
    for (const entry of entries) {
      const name = entry?.options?.name ?? entry?.name;
      const disabled = entry?.options?.disabled ?? entry?.disabled;
      if ((name === '@local/dsh-better-view' || name === 'dsh-better-view') && disabled !== true) return true;
    }
  } catch { /* ignore reflective loader errors */ }
  return false;
}

export function apply(ctx, rawConfig) {
  const rootsRef = rawConfig?.roots;
  const workspaceHostsRef = rawConfig?.workspaceHosts;
  const sessionHostsRef = rawConfig?.sessionHosts;
  const sessionExcludedRef = rawConfig?.sessionExcludedHosts;
  const initialRoots = readVolatile(rootsRef);
  const initialWorkspaceHosts = readVolatile(workspaceHostsRef);
  const initialSessionHosts = readVolatile(sessionHostsRef);
  const initialSessionExcluded = readVolatile(sessionExcludedRef);
  const config = normalizeConfig({
    ...rawConfig,
    roots: initialRoots,
    workspaceHosts: initialWorkspaceHosts,
    sessionHosts: initialSessionHosts,
    sessionExcludedHosts: initialSessionExcluded,
  });

  let lastRoots = initialRoots;
  let lastPolicy = config.roots;
  Object.defineProperty(config, 'roots', { get() {
    const roots = readVolatile(rootsRef);
    if (!Object.is(roots, lastRoots)) {
      lastRoots = roots;
      try { lastPolicy = normalizeConfig({ roots }).roots; }
      catch { lastPolicy = new Map(); } // Invalid settings must never retain stale grants.
    }
    return lastPolicy;
  } });

  let lastWorkspaceRaw = initialWorkspaceHosts;
  let lastWorkspaceMap = config.workspaceHosts;
  let workspaceValid = true;
  Object.defineProperty(config, 'workspaceHosts', { get() {
    const raw = readVolatile(workspaceHostsRef);
    if (!Object.is(raw, lastWorkspaceRaw)) {
      lastWorkspaceRaw = raw;
      try {
        lastWorkspaceMap = normalizeWorkspaceHosts(raw ?? {});
        workspaceValid = true;
      } catch {
        lastWorkspaceMap = new Map();
        workspaceValid = false;
      }
    }
    return lastWorkspaceMap;
  } });

  let lastSessionRaw = initialSessionHosts;
  let lastSessionMap = config.sessionHosts;
  let sessionHostsValid = true;
  Object.defineProperty(config, 'sessionHosts', { get() {
    const raw = readVolatile(sessionHostsRef);
    if (!Object.is(raw, lastSessionRaw)) {
      lastSessionRaw = raw;
      try {
        lastSessionMap = normalizeSessionHosts(raw ?? {});
        sessionHostsValid = true;
      } catch {
        lastSessionMap = new Map();
        sessionHostsValid = false;
      }
    }
    return lastSessionMap;
  } });

  let lastExcludedRaw = initialSessionExcluded;
  let lastExcludedMap = config.sessionExcludedHosts;
  let excludedValid = true;
  Object.defineProperty(config, 'sessionExcludedHosts', { get() {
    const raw = readVolatile(sessionExcludedRef);
    if (!Object.is(raw, lastExcludedRaw)) {
      lastExcludedRaw = raw;
      try {
        lastExcludedMap = normalizeSessionExcludedHosts(raw ?? {});
        excludedValid = true;
      } catch {
        lastExcludedMap = new Map();
        excludedValid = false; // Invalid exclusions must fail closed, never weaken restrictions.
      }
    }
    return lastExcludedMap;
  } });

  Object.defineProperty(config, 'accessPolicyValid', { get() {
    void config.workspaceHosts;
    void config.sessionHosts;
    void config.sessionExcludedHosts;
    return workspaceValid && sessionHostsValid && excludedValid;
  } });

  let ssh;
  ctx.inject(['dshSsh'], child => {
    child.effect(() => {
      const current = child.dshSsh;
      ssh = current;
      return () => { if (ssh === current) ssh = undefined; };
    }, 'dsh-better-ssh: optional SSH service');
  });
  const getSsh = () => ssh;
  const resolveScope = createScopeResolver(ctx);

  ctx.effect(() => {
    const inbox = createInbox();
    const bridge = startLinkBridge(inbox, {
      port: config.port,
      onError: error => ctx.logger('dsh-better-ssh').warn('Desktop link listener unavailable: %s', error.code),
    });
    const hasSession = async sessionId => {
      if (ctx.get?.('sessions')?.get?.(sessionId)?.header) return true;
      if ((await ctx.get?.('sessionPersistence')?.stat?.(sessionId))?.header) return true;
      return Boolean(ctx.get?.('workspaceRegistry')?.list?.()?.some(record => {
        const list = record?.sessions ?? record?.sessionIds;
        if (!list) return false;
        if (typeof list.has === 'function') return list.has(sessionId);
        return Array.isArray(list) && list.some(item => item === sessionId || item?.id === sessionId || item?.sessionId === sessionId);
      }));
    };
    const isRichViewerActive = () => detectRichViewer(ctx);
    const { routes, close } = createRoutes({ config, getSsh, bridge, inbox, run: runRemote, hasSession, resolveScope, isRichViewerActive });
    const unregister = [];
    try {
      for (const route of routes) unregister.push(ctx.connection.fetch.register(route));
    } catch (error) {
      inbox.close();
      void Promise.allSettled([close(), bridge.close(), ...unregister.map(dispose => dispose())]);
      throw error;
    }

    const sshGuard = createSshToolGuard({ config, getSsh, resolveScope });
    const stopGuard = ctx.inject(['tools'], child => {
      if (typeof child.tools?.guard === 'function') {
        child.effect(() => child.tools.guard(exec => sshGuard.evaluateSync(exec)), 'dsh-better-ssh: monotonic SSH host lock guard');
      }
      if (typeof child.on === 'function') {
        child.effect(() => child.on('tools/pre-execute', async (exec, next) => {
          const denied = await sshGuard.evaluateAsync(exec);
          if (denied) return { kind: 'deny', reason: denied };
          return next();
        }), 'dsh-better-ssh: pre-execute SSH host lock');
      }
    });

    const stopTool = ctx.inject(['dshSsh', 'tools'], child => {
      child.effect(() => child.tools.register(makeLinkTool(config, getSsh, bridge, resolveScope)), 'dsh-better-ssh: link tool');
      child.inject(['systemPrompt'], prompt => {
        prompt.effect(() => prompt.systemPrompt.section({
          name: 'dsh-better-ssh: document links', order: 152,
          text: ({ scope, toolSet, agent }) => {
            if (!child.tools.get('remote_file_link', scope, toolSet)) return '';
            const hasScopeHint = Boolean(agent || scope?.sessionId || scope?.cwd || scope?.agent);
            if (!hasScopeHint) return buildLinkPrompt();
            const resolved = resolveScope.resolveExecutionSync({ agent, scope });
            if (!resolved.valid) return '';
            const allowedHosts = [...effectiveHosts(config, resolved)].sort();
            return buildLinkPrompt({ allowedHosts });
          },
        }));
      });
    });

    return async () => {
      stopTool?.();
      stopGuard?.();
      resolveScope.clearCache();
      inbox.close();
      await Promise.all([close(), bridge.close(), ...unregister.map(dispose => dispose())]);
    };
  }, 'dsh-better-ssh: authenticated API and local link listener');
}
