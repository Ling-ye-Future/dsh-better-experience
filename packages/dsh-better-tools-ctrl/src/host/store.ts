import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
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
  assertSafeKey,
  emptyBucket,
  emptyRulesDocument,
  getOwn,
  isForbiddenKey,
  resetScopeBucket,
} from '../core/resolver.js';

export const STORAGE_DIR_NAME = 'dsh-better-tools-ctrl';
export const MAX_STORED_SESSIONS = 256;

const RENAME_MAX_ATTEMPTS = 5;
const RENAME_BASE_DELAY_MS = 15;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeRuleMap(
  input: unknown,
  label: string,
  rejectForbiddenKeys: boolean,
): Record<string, RuleValue> {
  const scratch = Object.create(null) as Record<string, RuleValue>;
  if (!isRecord(input)) return {};
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(input, key)) continue;
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    if (isForbiddenKey(key) || isForbiddenKey(cleanKey)) {
      if (rejectForbiddenKeys) {
        assertSafeKey(isForbiddenKey(key) ? key : cleanKey, label);
      }
      continue;
    }
    const value = input[key];
    if (value === 'allow' || value === 'deny') {
      scratch[cleanKey] = value;
    }
  }
  return { ...scratch };
}

function sanitizeBucket(input: unknown, rejectForbiddenKeys: boolean): ScopeRuleBucket {
  if (!isRecord(input)) return emptyBucket();
  return {
    tools: sanitizeRuleMap(input.tools, 'tool name', rejectForbiddenKeys),
    mcpServers: sanitizeRuleMap(input.mcpServers, 'MCP server name', rejectForbiddenKeys),
    mcpTools: sanitizeRuleMap(input.mcpTools, 'MCP tool name', rejectForbiddenKeys),
    skills: sanitizeRuleMap(input.skills, 'skill name', rejectForbiddenKeys),
  };
}

function pruneSessionBuckets(
  sessions: Readonly<Record<string, ScopeRuleBucket>>,
  maxSessions: number,
): Record<string, ScopeRuleBucket> {
  const keys = Object.keys(sessions);
  const keepStart = keys.length > maxSessions ? keys.length - maxSessions : 0;
  const scratch = Object.create(null) as Record<string, ScopeRuleBucket>;
  for (let i = keepStart; i < keys.length; i += 1) {
    const key = keys[i]!;
    const bucket = getOwn(sessions, key);
    if (bucket) {
      scratch[key] = bucket;
    }
  }
  return { ...scratch };
}

export interface ParseRulesOptions {
  rejectForbiddenKeys?: boolean;
  maxSessions?: number;
}

/**
 * Validate and normalize an arbitrary JSON object into a canonical RulesDocument.
 */
export function parseAndNormalizeRulesDocument(
  raw: unknown,
  options: ParseRulesOptions = {},
): RulesDocument {
  const rejectForbiddenKeys = options.rejectForbiddenKeys ?? true;
  const maxSessions = options.maxSessions ?? MAX_STORED_SESSIONS;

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

  doc.global = sanitizeBucket(raw.global, rejectForbiddenKeys);

  if (isRecord(raw.workspaces)) {
    const wsScratch = Object.create(null) as Record<string, ScopeRuleBucket>;
    for (const rawKey of Object.keys(raw.workspaces)) {
      if (!Object.hasOwn(raw.workspaces, rawKey)) continue;
      const normalizedKey = normalizeWorkspaceKey(rawKey);
      if (!normalizedKey) continue;
      if (isForbiddenKey(rawKey) || isForbiddenKey(normalizedKey)) {
        if (rejectForbiddenKeys) {
          assertSafeKey(isForbiddenKey(rawKey) ? rawKey : normalizedKey, 'workspace key');
        }
        continue;
      }
      wsScratch[normalizedKey] = sanitizeBucket(raw.workspaces[rawKey], rejectForbiddenKeys);
    }
    doc.workspaces = { ...wsScratch };
  }

  if (isRecord(raw.sessions)) {
    const sessScratch = Object.create(null) as Record<string, ScopeRuleBucket>;
    for (const rawId of Object.keys(raw.sessions)) {
      if (!Object.hasOwn(raw.sessions, rawId)) continue;
      const sessionId = rawId.trim();
      if (!sessionId) continue;
      if (isForbiddenKey(rawId) || isForbiddenKey(sessionId)) {
        if (rejectForbiddenKeys) {
          assertSafeKey(isForbiddenKey(rawId) ? rawId : sessionId, 'sessionId');
        }
        continue;
      }
      sessScratch[sessionId] = sanitizeBucket(raw.sessions[rawId], rejectForbiddenKeys);
    }
    doc.sessions = pruneSessionBuckets(sessScratch, maxSessions);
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

export interface RulesStoreOptions {
  maxSessions?: number;
}

export class RulesStore {
  private readonly filePath: string;
  private readonly maxSessions: number;
  private doc: RulesDocument;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<StoreChangeListener>();

  constructor(filePath: string, options: RulesStoreOptions = {}) {
    this.filePath = filePath;
    this.maxSessions =
      typeof options.maxSessions === 'number' && options.maxSessions > 0
        ? Math.floor(options.maxSessions)
        : MAX_STORED_SESSIONS;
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
      return parseAndNormalizeRulesDocument(JSON.parse(text), {
        rejectForbiddenKeys: false,
        maxSessions: this.maxSessions,
      });
    } catch {
      return emptyRulesDocument();
    }
  }

  private capSessions(doc: RulesDocument): RulesDocument {
    if (Object.keys(doc.sessions).length <= this.maxSessions) {
      return doc;
    }
    return {
      ...doc,
      sessions: pruneSessionBuckets(doc.sessions, this.maxSessions),
    };
  }

  private async writeDocumentAtomic(nextDoc: RulesDocument): Promise<void> {
    const payload = JSON.stringify(nextDoc, null, 2) + '\n';
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const suffix = randomBytes(6).toString('hex');
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${suffix}`;
    let committed = false;
    try {
      await writeFile(tmpPath, payload, 'utf8');
      let lastErr: unknown;
      for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt += 1) {
        try {
          await rename(tmpPath, this.filePath);
          committed = true;
          return;
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === RENAME_MAX_ATTEMPTS - 1) {
            throw err;
          }
          await new Promise<void>((resolve) =>
            setTimeout(resolve, RENAME_BASE_DELAY_MS * (attempt + 1)),
          );
        }
      }
      throw lastErr;
    } finally {
      if (!committed) {
        try {
          await rm(tmpPath, { force: true });
        } catch {
          // Ignore temp file cleanup failure.
        }
      }
    }
  }

  private mutate(
    computeNext: (current: RulesDocument) => RulesDocument | null,
  ): Promise<RulesDocument> {
    const task = this.writeQueue.then(async () => {
      const candidate = computeNext(this.doc);
      if (candidate === null) {
        return this.doc;
      }
      const nextDoc = this.capSessions(candidate);
      await this.writeDocumentAtomic(nextDoc);
      this.doc = nextDoc;
      for (const listener of [...this.listeners]) {
        try {
          await listener(nextDoc);
        } catch {
          // Isolate listener errors so persistence never rolls back.
        }
      }
      return nextDoc;
    });
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async setRule(
    scope: ScopeLevel,
    scopeId: string | undefined,
    kind: CapabilityKind,
    name: string,
    state: TriState,
  ): Promise<RulesDocument> {
    return this.mutate((current) => applyRuleMutation(current, scope, scopeId, kind, name, state));
  }

  async setBatch(
    scope: ScopeLevel,
    scopeId: string | undefined,
    items: readonly BatchRuleItem[],
  ): Promise<RulesDocument> {
    return this.mutate((current) => applyBatchMutation(current, scope, scopeId, items));
  }

  async resetScope(
    scope: ScopeLevel,
    scopeId: string | undefined,
    kind?: CapabilityKind,
  ): Promise<RulesDocument> {
    return this.mutate((current) => resetScopeBucket(current, scope, scopeId, kind));
  }

  async registerWorkspace(rawPath: string): Promise<{ key: string; doc: RulesDocument }> {
    const key = normalizeWorkspaceKey(rawPath);
    if (!key) {
      throw new Error('Workspace path must not be empty');
    }
    assertSafeKey(key, 'workspace key');
    const doc = await this.mutate((current) => {
      if (getOwn(current.workspaces, key)) {
        return null;
      }
      const nextWorkspaces: Record<string, ScopeRuleBucket> = {
        ...current.workspaces,
      };
      nextWorkspaces[key] = emptyBucket();
      return {
        ...current,
        updatedAt: new Date().toISOString(),
        workspaces: nextWorkspaces,
      };
    });
    return { key, doc };
  }

  async removeWorkspace(rawPath: string): Promise<RulesDocument> {
    const key = normalizeWorkspaceKey(rawPath);
    if (!key || isForbiddenKey(key)) return this.doc;
    return this.mutate((current) => {
      if (!getOwn(current.workspaces, key)) return null;
      const nextWorkspaces: Record<string, ScopeRuleBucket> = { ...current.workspaces };
      delete nextWorkspaces[key];
      return {
        ...current,
        updatedAt: new Date().toISOString(),
        workspaces: nextWorkspaces,
      };
    });
  }

  async replaceDocument(raw: unknown): Promise<RulesDocument> {
    const normalized = parseAndNormalizeRulesDocument(raw, {
      rejectForbiddenKeys: true,
      maxSessions: this.maxSessions,
    });
    return this.mutate(() => ({
      ...normalized,
      updatedAt: new Date().toISOString(),
    }));
  }
}
