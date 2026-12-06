import path from 'node:path';
import { detectGateToolInEvent, parseToolCallArgs } from '@local/dsh-better-shared/host';
import { extractPtcExitPlanMarkdown } from './plan-ptc-extract.js';

const WRITE_TOOLS = new Set(['write_file', 'write', 'create_file']);
const EDIT_TOOLS = new Set(['edit_file', 'edit', 'apply_patch', 'multi_edit', 'replace_in_file']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'rm']);
const CMD_TOOLS = new Set(['bash', 'pwsh', 'exec_command', 'run_command', 'shell', 'exec', 'terminal']);
const READ_ONLY_TERMINAL_TOOLS = new Set(['terminal_read', 'terminal_list', 'terminal_inspect']);
const PATCH_FILE_RE = /^\*\*\*\s+(Add|Update|Delete)\s+File:\s+(.+?)\s*$/gm;
const PTC_WRITE_RE = /tools\.(?:write_file|write|create_file)\s*\(\s*\{[^}]*?(?:file_path|path|file|filePath|FilePath)\s*:\s*['"`]([^'"`]+)['"`]/g;
const PTC_EDIT_RE = /tools\.(?:edit_file|edit|replace_in_file|multi_edit)\s*\(\s*\{[^}]*?(?:file_path|path|file|filePath|FilePath)\s*:\s*['"`]([^'"`]+)['"`]/g;
const PTC_CMD_RE = /tools\.(?:bash|pwsh|exec_command|run_command|shell)\s*\(\s*\{[^}]*?(?:command|cmd|CommandLine|script)\s*:\s*['"`]([^'"`]+)['"`]/g;

/**
 * Extract Markdown H1 title from plan or summary text.
 * @param {string} markdown
 * @param {string} [fallback]
 */
export function extractMarkdownTitle(markdown, fallback = '') {
  if (typeof markdown !== 'string') return fallback;
  const match = /^\s*#\s+(.+?)\s*$/m.exec(markdown);
  return match ? match[1].trim().slice(0, 120) : fallback;
}

/**
 * Check whether a session belongs to a subagent rather than the user's main session.
 * @param {any} session
 */
export function isSubagentSession(session) {
  const header = session?.header ?? session;
  return Boolean(
    header?.origin === 'subagent'
    || header?.parentSession
    || header?.parentSessionId
    || header?.kind === 'subagent',
  );
}

/**
 * Resolve session id from a session object or raw event payload.
 * @param {any} session
 * @param {any} [event]
 */
export function resolveEventSessionId(session, event) {
  const raw = session?.header?.id ?? session?.id ?? event?.sessionId ?? event?.data?.sessionId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

/**
 * Normalize a workspace-relative path for display in work trails.
 * @param {string} rawPath
 * @param {string} [cwd]
 */
function normalizeTrailPath(rawPath, cwd = '') {
  const cleaned = String(rawPath ?? '').trim();
  if (!cleaned) return '';
  if (cwd && path.isAbsolute(cleaned)) {
    const rel = path.relative(cwd, cleaned);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
  }
  return cleaned.replaceAll('\\', '/');
}

/**
 * Extract file mutations from an `apply_patch` payload text.
 * @param {unknown} rawPatch
 * @param {string} cwd
 */
function extractApplyPatchFiles(rawPatch, cwd) {
  if (typeof rawPatch !== 'string' || !rawPatch) return [];
  /** @type {{ action: string, path: string }[]} */
  const out = [];
  for (const m of rawPatch.matchAll(PATCH_FILE_RE)) {
    const rel = normalizeTrailPath(m[2], cwd);
    if (!rel) continue;
    const action = m[1] === 'Add' ? 'NEW' : m[1] === 'Delete' ? 'DELETE' : 'MODIFY';
    out.push({ action, path: rel });
  }
  return out;
}

const FILE_TARGET_KEYS = ['file_path', 'path', 'file', 'filePath', 'FilePath', 'targetPath', 'TargetFile'];

/**
 * Pick the first non-empty file path string from a tool argument object.
 * @param {any} args
 */
function pickTargetFileArg(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of FILE_TARGET_KEYS) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val;
  }
  return '';
}

/**
 * Extract direct file mutations from a `tool/call` event.
 * @param {string} toolName
 * @param {any} args
 * @param {string} cwd
 */
function extractDirectFileChanges(toolName, args, cwd) {
  if (toolName === 'apply_patch') {
    const patchFiles = extractApplyPatchFiles(args?.patch ?? args?.input ?? args?.raw ?? '', cwd);
    if (patchFiles.length > 0) return patchFiles;
  }
  const target = pickTargetFileArg(args);
  const rel = target ? normalizeTrailPath(target, cwd) : '';
  if (!rel) return [];
  if (WRITE_TOOLS.has(toolName)) return [{ action: 'NEW', path: rel }];
  if (EDIT_TOOLS.has(toolName)) return [{ action: 'MODIFY', path: rel }];
  if (DELETE_TOOLS.has(toolName)) return [{ action: 'DELETE', path: rel }];
  return [];
}

/**
 * Extract file mutations from a PTC `run_code` payload.
 * @param {string} code
 * @param {string} cwd
 */
function extractPtcFileChanges(code, cwd) {
  /** @type {{ action: string, path: string }[]} */
  const out = [];
  for (const m of code.matchAll(PTC_WRITE_RE)) {
    const rel = normalizeTrailPath(m[1], cwd);
    if (rel) out.push({ action: 'NEW', path: rel });
  }
  for (const m of code.matchAll(PTC_EDIT_RE)) {
    const rel = normalizeTrailPath(m[1], cwd);
    if (rel) out.push({ action: 'MODIFY', path: rel });
  }
  if (code.includes('apply_patch')) {
    out.push(...extractApplyPatchFiles(code, cwd));
  }
  return out;
}

/**
 * @param {string} toolName
 */
function isCommandTool(toolName) {
  if (CMD_TOOLS.has(toolName)) return true;
  return toolName.startsWith('terminal_') && !READ_ONLY_TERMINAL_TOOLS.has(toolName);
}

/**
 * Extract command invocations from a `tool/call` event.
 * @param {string} toolName
 * @param {any} args
 */
function extractCommandText(toolName, args) {
  if (isCommandTool(toolName)) {
    const raw = args?.command ?? args?.cmd ?? args?.CommandLine ?? args?.script ?? '';
    return typeof raw === 'string' ? raw.trim().slice(0, 180) : '';
  }
  if (toolName === 'run_code') {
    const code = String(args?.code ?? '');
    const m = PTC_CMD_RE.exec(code);
    PTC_CMD_RE.lastIndex = 0;
    return m ? m[1].trim().slice(0, 180) : '';
  }
  return '';
}

/**
 * Extract text value from one structured assistant content block.
 * @param {any} block
 */
function extractContentBlockText(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type && block.type !== 'text') return '';
  return typeof block.text === 'string' ? block.text : '';
}

/**
 * Extract assistant plain text from `assistant/message` (DSH 0.2.x) or legacy message events.
 * @param {any} event
 */
function extractAssistantText(event) {
  const msg = event?.data?.message ?? event?.data;
  if (!msg || typeof msg !== 'object') return '';
  if (event?.type !== 'assistant/message' && msg.role !== 'assistant') return '';
  if (typeof msg.text === 'string' && msg.text.trim()) return msg.text.trim();
  if (typeof msg.content === 'string' && msg.content.trim()) return msg.content.trim();
  if (!Array.isArray(msg.content)) return '';
  return msg.content.map(extractContentBlockText).filter(Boolean).join('\n').trim();
}

/**
 * Extract plan markdown directly submitted to `exit_plan_mode`.
 * Handles both the direct tool/call shape and the PTC `run_code` shape,
 * including DSH 0.2.x serialized `data.arguments` JSON strings.
 * @param {any} event
 */
function extractExitPlanMarkdown(event) {
  const name = String(event?.data?.name ?? event?.data?.toolName ?? '');
  const args = parseToolCallArgs(event);
  if (name === 'exit_plan_mode' && typeof args.plan === 'string' && args.plan.trim()) {
    return args.plan;
  }
  if (name === 'run_code') {
    if (typeof args.plan === 'string' && args.plan.trim()) return args.plan;
    return extractPtcExitPlanMarkdown(String(args.code ?? ''));
  }
  return '';
}

/**
 * Resolve callId from a `tool/result` event across DSH 0.2.x and legacy shapes.
 * @param {any} data
 */
function resolveResultCallId(data) {
  for (const candidate of [
    data?.callId,
    data?.id,
    data?.message?.source?.callId,
    data?.message?.toolCallId,
    data?.toolCallId,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

const MAX_TRACKED_SESSIONS = 128;
const MAX_TURN_ENTRIES = 200;

/**
 * Insert into a Map while keeping its size bounded by evicting oldest keys.
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} [maxEntries]
 */
function setBoundedMap(map, key, value, maxEntries = MAX_TRACKED_SESSIONS) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Insert into a Set while keeping its size bounded by evicting oldest keys.
 * @template T
 * @param {Set<T>} set
 * @param {T} value
 * @param {number} [maxEntries]
 */
function addBoundedSet(set, value, maxEntries = MAX_TRACKED_SESSIONS) {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/**
 * Upsert file entry in a turn draft without duplicating paths or exceeding turn cap.
 * @param {Map<string, { action: string, path: string }>} fileMap
 * @param {{ action: string, path: string }[]} items
 */
function recordFiles(fileMap, items) {
  for (const item of items) {
    const existing = fileMap.get(item.path);
    if (existing) {
      if (item.action === 'DELETE') fileMap.set(item.path, item);
      continue;
    }
    if (fileMap.size < MAX_TURN_ENTRIES) {
      fileMap.set(item.path, item);
    }
  }
}

/**
 * Determine whether a completed turn represents substantive work worth a Walkthrough.
 * @param {any} draft
 */
export function isSubstantiveTurn(draft) {
  if (!draft) return false;
  if (draft.inPlanMode || draft.hadExitPlanMode) return false;
  return draft.files.size > 0 || draft.commands.length > 0 || Boolean(draft.linkedPlanRef) || Boolean(draft.forceWalkthrough);
}

/**
 * Format objective work-trail summary when assistant text is empty.
 * @param {any} record
 */
function buildFallbackSummaryMarkdown(record) {
  const lines = [`# ${record.title || `Turn #${record.turn} Work Summary`}`];
  if (record.files.length > 0) {
    lines.push('', '## Changed Files');
    for (const f of record.files) lines.push(`- \`[${f.action}]\` \`${f.path}\``);
  }
  if (record.commands.length > 0) {
    lines.push('', '## Verification & Commands');
    for (const c of record.commands) {
      lines.push(`- ${c.ok === false ? 'FAILED' : 'OK'}: \`${c.command}\``);
    }
  }
  return lines.join('\n');
}

/**
 * Update an existing revision in place when callId or content matches.
 * @param {any} latest
 * @param {{ callId: string, rawMd: string, trimmedMd: string, authoritative: boolean }} input
 */
function tryMergeIntoLatestRevision(latest, { callId, rawMd, trimmedMd, authoritative }) {
  if (!latest) return null;
  const sameCall = Boolean(callId && latest.callId === callId);
  const sameContent = typeof latest.markdown === 'string' && latest.markdown.trim() === trimmedMd;
  if (!sameCall && !sameContent) return null;
  const nextCallId = authoritative && callId ? callId : (latest.callId || callId);
  const nextMd = authoritative || sameCall ? rawMd : latest.markdown;
  const nextTitle = extractMarkdownTitle(nextMd, latest.title);
  const changed = nextCallId !== latest.callId || nextMd !== latest.markdown || nextTitle !== latest.title;
  return { revision: { ...latest, callId: nextCallId, markdown: nextMd, title: nextTitle }, changed };
}

/**
 * Record the latest plan in the active cycle, discarding any previous draft in place
 * while preserving exact raw Markdown (no trimming) and upgrading non-authoritative callIds.
 * @param {any} storeRecord
 * @param {{ callId: string, markdown: string, authoritative?: boolean, createdAt?: string }} input
 */
export function appendPlanRevision(storeRecord, {
  callId,
  markdown,
  authoritative = false,
  createdAt = new Date().toISOString(),
}) {
  const rawMd = typeof markdown === 'string' ? markdown : '';
  const trimmedMd = rawMd.trim();
  if (!trimmedMd) return null;
  const cycles = Array.isArray(storeRecord.planCycles) ? storeRecord.planCycles : [];
  let active = cycles.at(-1);
  if (!active || active.status !== 'active') {
    active = { cycleId: `cycle-${cycles.length + 1}`, status: 'active', revisions: [] };
    cycles.push(active);
  }
  const latest = Array.isArray(active.revisions) ? active.revisions.at(-1) : null;
  const merged = tryMergeIntoLatestRevision(latest, { callId, rawMd, trimmedMd, authoritative });
  if (merged) {
    active.revisions = [merged.revision];
    storeRecord.planCycles = cycles;
    return { cycleId: active.cycleId, revision: merged.revision, changed: merged.changed };
  }
  const prevRev = Number.isSafeInteger(latest?.rev) && latest.rev > 0 ? latest.rev : 0;
  const rev = prevRev + 1;
  const title = extractMarkdownTitle(rawMd, `Plan v${rev}`);
  const entry = { rev, callId: callId || `rev-${rev}`, title, markdown: rawMd, createdAt };
  // Discard previous revisions directly: keep only the latest plan document in the active cycle.
  active.revisions = [entry];
  storeRecord.planCycles = cycles;
  return { cycleId: active.cycleId, revision: entry, changed: true };
}

/**
 * Mark active plan cycle as completed/approved when Plan Mode exits.
 * @param {any} storeRecord
 */
export function closeActivePlanCycle(storeRecord) {
  const active = storeRecord?.planCycles?.at?.(-1);
  if (!active || active.status !== 'active') return null;
  active.status = 'closed';
  const latest = active.revisions?.at?.(-1);
  return latest ? { cycleId: active.cycleId, rev: latest.rev, title: latest.title } : null;
}

/**
 * Create a live session event tracker for Plan revisions and Walkthrough trails.
 * @param {{
 *   store: ReturnType<import('./plan-store.js').createPlanStore>,
 *   isWalkthroughEnabled?: () => boolean,
 *   isPlanMode?: (session: any) => boolean,
 *   onPlanRevision?: (payload: { sessionId: string, cycleId: string, revision: any, planCycles: any[] }) => void,
 *   onWalkthroughCreated?: (payload: { sessionId: string, entry: any, walkthroughs: any[] }) => void,
 * }} deps
 */
export function createWorkTrailTracker({
  store,
  isWalkthroughEnabled = () => true,
  isPlanMode,
  onPlanRevision,
  onWalkthroughCreated,
}) {
  /** @type {Map<string, any>} */
  const activeTurns = new Map();
  /** @type {Map<string, { cycleId: string, rev: number, title: string }>} */
  const pendingPlanRef = new Map();
  /** @type {Set<string>} */
  const planModeSessions = new Set();
  /** @type {Set<string>} */
  const forcedWalkthroughSessions = new Set();
  /** @type {Map<string, Promise<void>>} */
  const localLocks = new Map();

  /**
   * Serialize async per-session mutations so rapid events cannot interleave load/save.
   * @template T
   * @param {string} sid
   * @param {() => Promise<T> | T} fn
   * @returns {Promise<T>}
   */
  function runSerialized(sid, fn) {
    if (typeof store?.withSessionLock === 'function') {
      return store.withSessionLock(sid, fn);
    }
    const prev = localLocks.get(sid) ?? Promise.resolve();
    /** @type {Promise<T>} */
    let next;
    next = prev
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        if (localLocks.get(sid) === next) localLocks.delete(sid);
      });
    localLocks.set(sid, /** @type {Promise<any>} */ (next));
    return next;
  }

  /** @param {string} sid @param {number} turn @param {any} [session] */
  function ensureTurn(sid, turn, session) {
    let draft = activeTurns.get(sid);
    if (!draft) {
      const inPlanMode = planModeSessions.has(sid) || Boolean(session && isPlanMode?.(session));
      const forceWalkthrough = forcedWalkthroughSessions.delete(sid);
      draft = {
        turn: Number.isSafeInteger(turn) && turn > 0 ? turn : 1,
        startedAt: Date.now(),
        files: new Map(),
        commands: [],
        cmdByCallId: new Map(),
        toolCount: 0,
        assistantText: '',
        linkedPlanRef: pendingPlanRef.get(sid) ?? null,
        inPlanMode,
        hadExitPlanMode: false,
        forceWalkthrough,
      };
      setBoundedMap(activeTurns, sid, draft);
    } else if (session && !draft.inPlanMode && isPlanMode?.(session)) {
      draft.inPlanMode = true;
    }
    return draft;
  }

  /** @param {string} sid @param {{ callId?: string, markdown: string, authoritative?: boolean }} input */
  async function recordPlanDocumentUnlocked(sid, { callId = '', markdown, authoritative = false }) {
    const rawMd = typeof markdown === 'string' ? markdown : '';
    if (!sid || !rawMd.trim()) return null;
    const rec = await store.load(sid);
    if (!rec) return null;
    const result = appendPlanRevision(rec, { callId, markdown: rawMd, authoritative });
    if (!result) return null;
    if (result.changed) {
      await store.save(sid, rec);
      onPlanRevision?.({
        sessionId: sid,
        cycleId: result.cycleId,
        revision: result.revision,
        planCycles: rec.planCycles,
      });
    }
    return { ...result, planCycles: rec.planCycles };
  }

  /** @param {string} sid @param {{ callId?: string, markdown: string, authoritative?: boolean }} input */
  function recordPlanDocument(sid, input) {
    if (!sid) return Promise.resolve(null);
    return runSerialized(sid, () => recordPlanDocumentUnlocked(sid, input));
  }

  /** @param {string} sid @param {any} event @param {string} callId */
  async function recordExitPlanIfPresent(sid, event, callId) {
    const md = extractExitPlanMarkdown(event);
    if (!md) return;
    const toolName = String(event?.data?.name ?? event?.data?.toolName ?? '');
    await recordPlanDocumentUnlocked(sid, {
      callId,
      markdown: md,
      authoritative: toolName === 'exit_plan_mode',
    });
  }

  /** @param {any} draft @param {string} toolName @param {any} args @param {string} callId @param {string} cwd */
  function recordToolExecution(draft, toolName, args, callId, cwd) {
    const direct = extractDirectFileChanges(toolName, args, cwd);
    const ptc = toolName === 'run_code' ? extractPtcFileChanges(String(args?.code ?? ''), cwd) : [];
    recordFiles(draft.files, [...direct, ...ptc]);
    const cmd = extractCommandText(toolName, args);
    if (!cmd || draft.commands.length >= MAX_TURN_ENTRIES) return;
    const entry = { command: cmd, ok: true };
    draft.commands.push(entry);
    if (callId && draft.cmdByCallId.size < MAX_TURN_ENTRIES) {
      draft.cmdByCallId.set(callId, entry);
    }
  }

  /** @param {string} sid @param {any} event @param {string} cwd @param {any} session */
  async function handleToolCall(sid, event, cwd, session) {
    const draft = ensureTurn(sid, event.data?.turn, session);
    draft.toolCount += 1;
    const callId = String(event.data?.callId ?? event.data?.id ?? '');
    if (detectGateToolInEvent(event) === 'exit_plan_mode') {
      draft.hadExitPlanMode = true;
      addBoundedSet(planModeSessions, sid);
      await recordExitPlanIfPresent(sid, event, callId);
      return;
    }
    const toolName = String(event.data?.name ?? event.data?.toolName ?? '');
    const args = parseToolCallArgs(event);
    recordToolExecution(draft, toolName, args, callId, cwd);
  }

  /** @param {string} sid @param {any} event */
  function handleToolResult(sid, event) {
    const draft = activeTurns.get(sid);
    if (!draft) return;
    const callId = resolveResultCallId(event.data);
    const cmdEntry = callId ? draft.cmdByCallId.get(callId) : null;
    if (!cmdEntry) return;
    const failed = event.data?.isError === true
      || event.data?.message?.isError === true
      || event.data?.ok === false
      || event.data?.status === 'error'
      || Boolean(event.data?.error)
      || (Number.isInteger(event.data?.exitCode) && event.data.exitCode !== 0);
    if (failed) cmdEntry.ok = false;
  }

  /** @param {string} sid @param {any} event */
  async function handleTurnEnd(sid, event) {
    const draft = activeTurns.get(sid);
    activeTurns.delete(sid);
    if (!isWalkthroughEnabled() || !isSubstantiveTurn(draft)) return null;

    const rec = await store.load(sid);
    if (!rec) return null;
    const files = [...draft.files.values()];
    const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : draft.turn;
    const summaryText = draft.assistantText || '';
    const title = extractMarkdownTitle(summaryText, draft.linkedPlanRef?.title || `Turn #${turn} Work Summary`);
    const entry = {
      id: `turn-${turn}-${Date.now()}`,
      turn,
      title,
      createdAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - draft.startedAt),
      endReason: String(event.data?.reason?.kind ?? 'normal'),
      planRef: draft.linkedPlanRef ?? null,
      files,
      commands: draft.commands.slice(0, 20),
      toolCount: draft.toolCount,
      summaryMarkdown: summaryText || buildFallbackSummaryMarkdown({ title, turn, files, commands: draft.commands }),
    };
    rec.walkthroughs.push(entry);
    pendingPlanRef.delete(sid);
    await store.save(sid, rec);
    const persisted = await store.load(sid);
    const persistedEntry = persisted?.walkthroughs?.at?.(-1) ?? entry;
    onWalkthroughCreated?.({
      sessionId: sid,
      entry: persistedEntry,
      walkthroughs: persisted ? [...persisted.walkthroughs].reverse() : [persistedEntry],
    });
    return persistedEntry;
  }

  /** @param {string} sid @param {any} event */
  async function handlePlanModeEvent(sid, event) {
    if (event.data?.active === true) {
      addBoundedSet(planModeSessions, sid);
      const draft = activeTurns.get(sid);
      if (draft) draft.inPlanMode = true;
      return;
    }
    if (event.data?.active !== false) return;
    planModeSessions.delete(sid);
    const rec = await store.load(sid);
    const closedRef = closeActivePlanCycle(rec);
    if (closedRef && rec) {
      setBoundedMap(pendingPlanRef, sid, closedRef);
      await store.save(sid, rec);
    }
  }

  /** @param {string} sid @param {any} event @param {any} session */
  function handleAssistantMessage(sid, event, session) {
    const txt = extractAssistantText(event);
    if (txt) ensureTurn(sid, event.data?.turn, session).assistantText = txt;
  }

  /** @param {string} sid */
  function requestForcedWalkthrough(sid) {
    if (!sid) return;
    addBoundedSet(forcedWalkthroughSessions, sid);
    const draft = activeTurns.get(sid);
    if (draft) draft.forceWalkthrough = true;
  }

  /** @param {string} sid */
  async function forgetSessionUnlocked(sid) {
    if (!sid) return;
    activeTurns.delete(sid);
    pendingPlanRef.delete(sid);
    planModeSessions.delete(sid);
    forcedWalkthroughSessions.delete(sid);
    await store.remove(sid);
  }

  /** @param {string} sid */
  function forgetSession(sid) {
    if (!sid) return Promise.resolve();
    return runSerialized(sid, () => forgetSessionUnlocked(sid));
  }

  /** @type {Record<string, (sid: string, event: any, session: any) => any>} */
  const eventHandlers = {
    'session/delete': sid => forgetSessionUnlocked(sid),
    'session/archive': sid => forgetSessionUnlocked(sid),
    'session/remove': sid => forgetSessionUnlocked(sid),
    'plan/mode': (sid, event) => handlePlanModeEvent(sid, event),
    'turn/start': (sid, event, session) => {
      activeTurns.delete(sid);
      ensureTurn(sid, event.data?.turn, session);
    },
    'tool/call': (sid, event, session) => handleToolCall(sid, event, String(session?.header?.cwd ?? session?.cwd ?? ''), session),
    'tool/result': (sid, event) => handleToolResult(sid, event),
    'assistant/message': (sid, event, session) => handleAssistantMessage(sid, event, session),
    'message/append': (sid, event, session) => handleAssistantMessage(sid, event, session),
    'response/message': (sid, event, session) => handleAssistantMessage(sid, event, session),
    'message/assistant': (sid, event, session) => handleAssistantMessage(sid, event, session),
    'turn/end': (sid, event) => handleTurnEnd(sid, event),
  };

  /** @param {any} session @param {any} event */
  async function observeSessionEvent(session, event) {
    if (!event || typeof event.type !== 'string' || isSubagentSession(session)) return;
    const sid = resolveEventSessionId(session, event);
    const handler = sid ? eventHandlers[event.type] : undefined;
    if (!handler) return;
    await runSerialized(sid, () => handler(sid, event, session));
  }

  return { observeSessionEvent, forgetSession, recordPlanDocument, requestForcedWalkthrough };
}
