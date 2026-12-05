import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type BatchRuleItem,
  type CapabilityKind,
  type RulesDocument,
  type RuleValue,
  type ScopeLevel,
  type ScopeRuleBucket,
  type TriState,
} from '../shared/types.js';
import { normalizeWorkspaceKey } from '../shared/path.js';
import {
  applyBatchMutation,
  applyRuleMutation,
  emptyBucket,
  emptyRulesDocument,
  resetScopeBucket,
} from '../core/resolver.js';

export const STORAGE_DIR_NAME = 'dsh-better-tools-ctrl';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeRuleMap(input: unknown): Record<string, RuleValue> {
  const out: Record<string, RuleValue> = {};
  if (!isRecord(input)) return out;
  for (const [key, value] of Object.entries(input)) {
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    if (value === 'allow' || value === 'deny') {
      out[cleanKey] = value;
    }
  }
  return out;
}

function sanitizeBucket(input: unknown): ScopeRuleBucket {
  if (!isRecord(input)) return emptyBucket();
  return {
    tools: sanitizeRuleMap(input.tools),
    mcpServers: sanitizeRuleMap(input.mcpServers),
    mcpTools: sanitizeRuleMap(input.mcpTools),
    skills: sanitizeRuleMap(input.skills),
  };
}

/**
 * Validate and normalize an arbitrary JSON object into a canonical RulesDocument.
 */
export function parseAndNormalizeRulesDocument(raw: unknown): RulesDocument {
  if (!isRecord(raw)) {
    throw new Error('Rules payload must be a JSON object');
  }
  const version = raw.version;
  if (version !== undefined && version !== 1) {
    throw new Error(`Unsupported rules schema version: ${String(version)}`);
  }

  const doc = emptyRulesDocument(
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt
      : new Date().toISOString(),
  );

  doc.global = sanitizeBucket(raw.global);

  if (isRecord(raw.workspaces)) {
    for (const [rawKey, bucket] of Object.entries(raw.workspaces)) {
      const normalizedKey = normalizeWorkspaceKey(rawKey);
      if (!normalizedKey) continue;
      doc.workspaces[normalizedKey] = sanitizeBucket(bucket);
    }
  }

  if (isRecord(raw.sessions)) {
    for (const [rawId, bucket] of Object.entries(raw.sessions)) {
      const sessionId = rawId.trim();
      if (!sessionId) continue;
      doc.sessions[sessionId] = sanitizeBucket(bucket);
    }
  }

  return doc;
}

export function resolveDefaultRulesPath(
  dshHomeResolver?: ((...segments: string[]) => string) | string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (typeof dshHomeResolver === 'function') {
    return dshHomeResolver(STORAGE_DIR_NAME, 'rules.json');
  }
  if (typeof dshHomeResolver === 'string' && dshHomeResolver.trim()) {
    return join(dshHomeResolver.trim(), STORAGE_DIR_NAME, 'rules.json');
  }
  const baseHome = env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(baseHome, STORAGE_DIR_NAME, 'rules.json');
}

export type StoreChangeListener = (doc: RulesDocument) => void | Promise<void>;

export class RulesStore {
  private readonly filePath: string;
  private doc: RulesDocument;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<StoreChangeListener>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.doc = this.loadFromDisk();
  }

  getPath(): string {
    return this.filePath;
  }

  getDocument(): RulesDocument {
    return this.doc;
  }

  subscribe(listener: StoreChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private loadFromDisk(): RulesDocument {
    if (!existsSync(this.filePath)) {
      return emptyRulesDocument();
    }
    try {
      const text = readFileSync(this.filePath, 'utf8');
      if (!text.trim()) return emptyRulesDocument();
      return parseAndNormalizeRulesDocument(JSON.parse(text));
    } catch {
      return emptyRulesDocument();
    }
  }

  private persistAtomic(nextDoc: RulesDocument): Promise<void> {
    const payload = JSON.stringify(nextDoc, null, 2) + '\n';
    const task = this.writeQueue.then(() => {
      const dir = dirname(this.filePath);
      mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmpPath, payload, 'utf8');
      renameSync(tmpPath, this.filePath);
    });
    this.writeQueue = task.catch(() => {
      // Preserve queue continuity after a transient write failure.
    });
    return task;
  }

  private async commit(nextDoc: RulesDocument): Promise<RulesDocument> {
    this.doc = nextDoc;
    await this.persistAtomic(nextDoc);
    for (const listener of [...this.listeners]) {
      try {
        await listener(nextDoc);
      } catch {
        // Isolate listener errors so persistence never rolls back.
      }
    }
    return nextDoc;
  }

  async setRule(
    scope: ScopeLevel,
    scopeId: string | undefined,
    kind: CapabilityKind,
    name: string,
    state: TriState,
  ): Promise<RulesDocument> {
    const next = applyRuleMutation(this.doc, scope, scopeId, kind, name, state);
    return this.commit(next);
  }

  async setBatch(
    scope: ScopeLevel,
    scopeId: string | undefined,
    items: readonly BatchRuleItem[],
  ): Promise<RulesDocument> {
    const next = applyBatchMutation(this.doc, scope, scopeId, items);
    return this.commit(next);
  }

  async resetScope(
    scope: ScopeLevel,
    scopeId: string | undefined,
    kind?: CapabilityKind,
  ): Promise<RulesDocument> {
    const next = resetScopeBucket(this.doc, scope, scopeId, kind);
    return this.commit(next);
  }

  async registerWorkspace(rawPath: string): Promise<{ key: string; doc: RulesDocument }> {
    const key = normalizeWorkspaceKey(rawPath);
    if (!key) {
      throw new Error('Workspace path must not be empty');
    }
    if (this.doc.workspaces[key]) {
      return { key, doc: this.doc };
    }
    const next: RulesDocument = {
      ...this.doc,
      updatedAt: new Date().toISOString(),
      workspaces: {
        ...this.doc.workspaces,
        [key]: emptyBucket(),
      },
    };
    await this.commit(next);
    return { key, doc: this.doc };
  }

  async removeWorkspace(rawPath: string): Promise<RulesDocument> {
    const key = normalizeWorkspaceKey(rawPath);
    if (!key || !this.doc.workspaces[key]) return this.doc;
    const nextWorkspaces = { ...this.doc.workspaces };
    delete nextWorkspaces[key];
    const next: RulesDocument = {
      ...this.doc,
      updatedAt: new Date().toISOString(),
      workspaces: nextWorkspaces,
    };
    return this.commit(next);
  }

  async replaceDocument(raw: unknown): Promise<RulesDocument> {
    const normalized = parseAndNormalizeRulesDocument(raw);
    normalized.updatedAt = new Date().toISOString();
    return this.commit(normalized);
  }
}
