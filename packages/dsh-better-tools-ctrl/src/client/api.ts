import { resolveHostApiUrl } from '@local/dsh-better-shared/client';
import {
  type BatchRuleItem,
  type CapabilityKind,
  type ControlStateSnapshot,
  type RulesDocument,
  type ScopeLevel,
  type TriState,
  type WorkspaceSummary,
} from '../shared/types.js';
import { type ClientContextLike } from './types.js';

export const API_ROUTE_BASE = 'api/dsh-better-tools-ctrl';

export interface ControlApiClient {
  getState(params: {
    scope: ScopeLevel;
    sessionId?: string;
    workspace?: string;
    signal?: AbortSignal;
  }): Promise<ControlStateSnapshot>;
  setRule(params: {
    scope: ScopeLevel;
    scopeId?: string;
    kind: CapabilityKind;
    name: string;
    state: TriState;
  }): Promise<void>;
  setBatch(params: {
    scope: ScopeLevel;
    scopeId?: string;
    items: BatchRuleItem[];
  }): Promise<void>;
  resetScope(params: {
    scope: ScopeLevel;
    scopeId?: string;
    kind?: CapabilityKind;
  }): Promise<void>;
  addWorkspace(path: string): Promise<{ key: string; workspaces: WorkspaceSummary[] }>;
  removeWorkspace(path: string): Promise<{ workspaces: WorkspaceSummary[] }>;
  exportRules(): Promise<RulesDocument>;
  importRules(doc: unknown): Promise<void>;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: Record<string, unknown> | undefined;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!res.ok) {
        const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 160);
        throw new Error(snippet ? `HTTP ${res.status}: ${snippet}` : `HTTP ${res.status}`);
      }
      throw new Error(`Invalid JSON response (HTTP ${res.status})`);
    }
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return (parsed ?? {}) as T;
}

export function createControlApiClient(
  ctx?: ClientContextLike,
  explicitBaseUrl?: string,
): ControlApiClient {
  const resolveEndpoint = (subPath: string): string => {
    if (explicitBaseUrl) {
      return `${explicitBaseUrl.replace(/\/+$/, '')}${subPath}`;
    }
    const cleanSub = subPath.replace(/^\/+/, '');
    return resolveHostApiUrl(ctx, `${API_ROUTE_BASE}/${cleanSub}`);
  };

  return {
    async getState({ scope, sessionId, workspace, signal }) {
      const qs = new URLSearchParams({ scope });
      if (sessionId) qs.set('sessionId', sessionId);
      if (workspace) qs.set('workspace', workspace);
      return requestJson<ControlStateSnapshot>(`${resolveEndpoint('/state')}?${qs.toString()}`, {
        method: 'GET',
        ...(signal ? { signal } : {}),
      });
    },

    async setRule(params) {
      await requestJson(resolveEndpoint('/rule'), {
        method: 'PUT',
        body: JSON.stringify(params),
      });
    },

    async setBatch(params) {
      await requestJson(resolveEndpoint('/batch'), {
        method: 'POST',
        body: JSON.stringify(params),
      });
    },

    async resetScope(params) {
      await requestJson(resolveEndpoint('/reset'), {
        method: 'POST',
        body: JSON.stringify(params),
      });
    },

    async addWorkspace(path) {
      return requestJson(resolveEndpoint('/workspaces'), {
        method: 'POST',
        body: JSON.stringify({ path }),
      });
    },

    async removeWorkspace(path) {
      return requestJson(resolveEndpoint('/workspaces'), {
        method: 'DELETE',
        body: JSON.stringify({ path }),
      });
    },

    async exportRules() {
      return requestJson<RulesDocument>(resolveEndpoint('/export'), { method: 'GET' });
    },

    async importRules(doc) {
      await requestJson(resolveEndpoint('/import'), {
        method: 'POST',
        body: JSON.stringify(doc),
      });
    },
  };
}
