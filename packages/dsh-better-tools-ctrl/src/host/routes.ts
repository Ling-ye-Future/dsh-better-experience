import { checkAdmission, readJsonBody, readService, sendJson } from '@local/dsh-better-shared/host';
import {
  type BatchRuleRequest,
  type CapabilityKind,
  type ResetScopeRequest,
  type ScopeLevel,
  type SetRuleRequest,
  type TriState,
  type WorkspaceMutationRequest,
} from '../shared/types.js';
import {
  type ConnectionServiceLike,
  type HostServicesLike,
  type IncomingRequestLike,
  type ServerResponseLike,
  type WebServerLike,
} from './types.js';
import { type RulesStore } from './store.js';
import { type CapabilityEnforcer } from './enforcer.js';

export const API_PREFIX = '/api/dsh-better-tools-ctrl';
const MAX_BODY_BYTES = 1024 * 1024;

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readRequestBody(req: IncomingRequestLike): Promise<unknown> {
  if (!req || typeof req[Symbol.asyncIterator] !== 'function') return {};
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const errLike = err as { status?: unknown; code?: unknown } | null;
    if (errLike?.status === 413 || errLike?.code === 'PAYLOAD_TOO_LARGE') {
      throw new HttpError(413, err instanceof Error ? err.message : 'Request payload too large');
    }
    if (err instanceof SyntaxError) {
      throw new HttpError(400, 'Invalid JSON body');
    }
    throw new HttpError(400, err instanceof Error ? err.message : 'Request stream error');
  }
}

function parseScope(value: unknown, fallback: ScopeLevel = 'session'): ScopeLevel {
  if (value === 'global' || value === 'workspace' || value === 'session') return value;
  if (value === undefined || value === null || value === '') return fallback;
  throw new HttpError(400, `Invalid scope: ${String(value)}`);
}

function parseKind(value: unknown): CapabilityKind {
  if (value === 'tool' || value === 'mcpServer' || value === 'mcpTool' || value === 'skill') {
    return value;
  }
  throw new HttpError(400, `Invalid capability kind: ${String(value)}`);
}

function parseTriState(value: unknown): TriState {
  if (value === 'inherit' || value === 'allow' || value === 'deny') return value;
  throw new HttpError(400, `Invalid tri-state value: ${String(value)}`);
}

export function createControlRouteHandler(
  store: RulesStore,
  enforcer: CapabilityEnforcer,
  getConnection: () => ConnectionServiceLike | undefined,
): (req: IncomingRequestLike, res: ServerResponseLike) => Promise<void> {
  return async (req, res) => {
    try {
      const rejection = checkAdmission(getConnection(), req);
      if (rejection !== undefined) {
        throw new HttpError(rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden');
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      let subPath = parsedUrl.pathname;
      if (subPath.startsWith(API_PREFIX)) {
        subPath = subPath.slice(API_PREFIX.length) || '/';
      }

      if (method === 'GET' && subPath === '/state') {
        const scope = parseScope(parsedUrl.searchParams.get('scope'), 'session');
        const sessionId = parsedUrl.searchParams.get('sessionId') ?? undefined;
        const workspacePath = parsedUrl.searchParams.get('workspace') ?? undefined;
        const snapshot = await enforcer.buildStateSnapshot({
          scope,
          ...(sessionId ? { sessionId } : {}),
          ...(workspacePath ? { workspacePath } : {}),
        });
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === 'PUT' && subPath === '/rule') {
        const body = (await readRequestBody(req)) as Partial<SetRuleRequest>;
        const scope = parseScope(body.scope);
        const kind = parseKind(body.kind);
        const state = parseTriState(body.state);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) throw new HttpError(400, 'Capability name is required');
        const doc = await store.setRule(scope, body.scopeId, kind, name, state);
        sendJson(res, 200, { ok: true, updatedAt: doc.updatedAt });
        return;
      }

      if (method === 'POST' && subPath === '/batch') {
        const body = (await readRequestBody(req)) as Partial<BatchRuleRequest>;
        const scope = parseScope(body.scope);
        if (!Array.isArray(body.items) || body.items.length === 0) {
          throw new HttpError(400, 'Batch items must be a non-empty array');
        }
        const items = body.items.map((item) => {
          const kind = parseKind(item?.kind);
          const state = parseTriState(item?.state);
          const name = typeof item?.name === 'string' ? item.name.trim() : '';
          if (!name) throw new HttpError(400, 'Every batch item requires a non-empty name');
          return { kind, name, state };
        });
        const doc = await store.setBatch(scope, body.scopeId, items);
        sendJson(res, 200, { ok: true, updatedAt: doc.updatedAt });
        return;
      }

      if (method === 'POST' && subPath === '/reset') {
        const body = (await readRequestBody(req)) as Partial<ResetScopeRequest>;
        const scope = parseScope(body.scope);
        const kind = body.kind !== undefined ? parseKind(body.kind) : undefined;
        const doc = await store.resetScope(scope, body.scopeId, kind);
        sendJson(res, 200, { ok: true, updatedAt: doc.updatedAt });
        return;
      }

      if (method === 'GET' && subPath === '/workspaces') {
        sendJson(res, 200, { workspaces: enforcer.collectWorkspaces() });
        return;
      }

      if (method === 'POST' && subPath === '/workspaces') {
        const body = (await readRequestBody(req)) as Partial<WorkspaceMutationRequest>;
        if (typeof body.path !== 'string' || !body.path.trim()) {
          throw new HttpError(400, 'Workspace path is required');
        }
        const result = await store.registerWorkspace(body.path);
        sendJson(res, 200, {
          ok: true,
          key: result.key,
          workspaces: enforcer.collectWorkspaces(result.key),
        });
        return;
      }

      if (method === 'DELETE' && subPath === '/workspaces') {
        const body = (await readRequestBody(req)) as Partial<WorkspaceMutationRequest>;
        const pathArg =
          typeof body.path === 'string' && body.path.trim()
            ? body.path
            : parsedUrl.searchParams.get('path') ?? '';
        if (!pathArg.trim()) {
          throw new HttpError(400, 'Workspace path is required');
        }
        await store.removeWorkspace(pathArg);
        sendJson(res, 200, { ok: true, workspaces: enforcer.collectWorkspaces() });
        return;
      }

      if (method === 'GET' && subPath === '/export') {
        sendJson(res, 200, store.getDocument());
        return;
      }

      if (method === 'POST' && subPath === '/import') {
        const body = await readRequestBody(req);
        try {
          const doc = await store.replaceDocument(body);
          sendJson(res, 200, { ok: true, updatedAt: doc.updatedAt });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : 'Invalid rules JSON');
        }
        return;
      }

      throw new HttpError(404, `Route not found: ${method} ${subPath}`);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      const errLike = err as { status?: unknown; code?: unknown } | null;
      if (errLike?.status === 413 || errLike?.code === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, {
          error: err instanceof Error ? err.message : 'Request payload too large',
        });
        return;
      }
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Internal server error',
      });
    }
  };
}

export function registerControlRoutes(
  ctx: HostServicesLike,
  store: RulesStore,
  enforcer: CapabilityEnforcer,
): void {
  const attach = (targetCtx: HostServicesLike): (() => void) | undefined => {
    const webServer = readService<WebServerLike>(targetCtx, 'webServer');
    if (!webServer || typeof webServer.register !== 'function') return undefined;
    const handler = createControlRouteHandler(
      store,
      enforcer,
      () => readService<ConnectionServiceLike>(targetCtx, 'connection') ?? readService<ConnectionServiceLike>(ctx, 'connection'),
    );
    return webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler,
    });
  };

  if (typeof ctx.inject === 'function') {
    const seat = ctx.inject(['webServer', 'connection'], (webCtx) => {
      const dispose = attach(webCtx);
      if (dispose) {
        if (typeof webCtx.effect === 'function') {
          webCtx.effect(() => dispose, 'dsh-better-tools-ctrl: routes');
        } else {
          ctx.effect(() => dispose, 'dsh-better-tools-ctrl: routes');
        }
      }
    });
    ctx.effect(() => () => {
      if (typeof seat === 'function') {
        seat();
      } else if (seat && typeof seat.dispose === 'function') {
        seat.dispose();
      }
    }, 'dsh-better-tools-ctrl: http route');
    return;
  }

  const dispose = attach(ctx);
  if (dispose) {
    ctx.effect(() => dispose, 'dsh-better-tools-ctrl: routes');
  }
}
