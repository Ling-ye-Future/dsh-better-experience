import path from 'node:path';
import { detectGateToolInEvent } from '@local/dsh-better-shared/host';
import { extractPtcExitPlanMarkdown } from './plan-ptc-extract.js';

const WRITE_TOOLS = new Set(['write_file', 'write', 'create_file']);
const EDIT_TOOLS = new Set(['edit_file', 'edit', 'apply_patch', 'multi_edit', 'replace_in_file']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'rm']);
const CMD_TOOLS = new Set(['bash', 'pwsh', 'run_command', 'shell', 'exec', 'terminal']);
const PTC_WRITE_RE = /tools\.(?:write_file|write|create_file)\s*\(\s*\{[^}]*?(?:path|file|FilePath)\s*:\s*['"`]([^'"`]+)['"`]/g;
const PTC_EDIT_RE = /tools\.(?:edit_file|edit|apply_patch)\s*\(\s*\{[^}]*?(?:path|file|FilePath)\s*:\s*['"`]([^'"`]+)['"`]/g;
const PTC_CMD_RE = /tools\.(?:bash|pwsh|run_command|shell)\s*\(\s*\{[^}]*?(?:command|cmd|CommandLine)\s*:\s*['"`]([^'"`]+)['"`]/g;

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
 * Extract direct file mutations from a `tool/call` event.
 * @param {string} toolName
 * @param {any} args
 * @param {string} cwd
 */
function extractDirectFileChanges(toolName, args, cwd) {
  const target = args?.path ?? args?.file ?? args?.FilePath ?? args?.targetPath;
  if (typeof target !== 'string' || !target.trim()) return [];
  const rel = normalizeTrailPath(target, cwd);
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
  return out;
}

/**
 * Extract command invocations from a `tool/call` event.
 * @param {string} toolName
 * @param {any} args
 */
function extractCommandText(toolName, args) {
  if (CMD_TOOLS.has(toolName)) {
    const raw = args?.command ?? args?.cmd ?? args?.CommandLine ?? '';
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
 * Extract assistant plain text from `message/append` or `response/message` events.
 * @param {any} event
 */
function extractAssistantText(event) {
  const msg = event?.data?.message ?? event?.data;
  if (!msg || msg.role !== 'assistant') return '';
  if (typeof msg.text === 'string') return msg.text.trim();
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .map((/** @type {any} */ c) => (typeof c?.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Extract plan markdown directly submitted to `exit_plan_mode`.
 * Handles both the direct tool/call shape and the PTC `run_code` shape.
 * @param {any} event
 */
function extractExitPlanMarkdown(event) {
  const name = String(event?.data?.name ?? event?.data?.toolName ?? '');
  const args = event?.data?.args ?? event?.data?.input ?? {};
  if (name === 'exit_plan_mode' && typeof args?.plan === 'string' && args.plan.trim()) {
    return args.plan.trim();
  }
  if (name === 'run_code') {
    if (typeof args?.plan === 'string' && args.plan.trim()) return args.plan.trim();
    return extractPtcExitPlanMarkdown(String(args?.code ?? ''));
  }
  return '';
}

/**
 * Upsert file entry in a turn draft without duplicating paths.
 * @param {Map<string, { action: string, path: string }>} fileMap
 * @param {{ action: string, path: string }[]} items
 */
function recordFiles(fileMap, items) {
  for (const item of items) {
    const existing = fileMap.get(item.path);
    if (!existing || item.action === 'DELETE') {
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
  return draft.files.size > 0 || draft.commands.length > 0 || Boolean(draft.linkedPlanRef);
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
 * Record a new plan revision into the active plan cycle (reusing the same cycle until Plan Mode exits).
 * @param {any} storeRecord
 * @param {{ callId: string, markdown: string, createdAt?: string }} input
 */
export function appendPlanRevision(storeRecord, { callId, markdown, createdAt = new Date().toISOString() }) {
  const cleanMd = typeof markdown === 'string' ? markdown.trim() : '';
  if (!cleanMd) return null;
  const cycles = Array.isArray(storeRecord.planCycles) ? storeRecord.planCycles : [];
  let active = cycles.at(-1);
  if (!active || active.status !== 'active') {
    active = { cycleId: `cycle-${cycles.length + 1}`, status: 'active', revisions: [] };
    cycles.push(active);
  }
  const existing = callId ? active.revisions.find((/** @type {any} */ r) => r.callId === callId) : null;
  if (existing) {
    existing.markdown = cleanMd;
    existing.title = extractMarkdownTitle(cleanMd, existing.title);
    storeRecord.planCycles = cycles;
    return { cycleId: active.cycleId, revision: existing };
  }
  const rev = active.revisions.length + 1;
  const title = extractMarkdownTitle(cleanMd, `Plan v${rev}`);
  const entry = { rev, callId: callId || `rev-${rev}`, title, markdown: cleanMd, createdAt };
  active.revisions.push(entry);
  storeRecord.planCycles = cycles;
  return { cycleId: active.cycleId, revision: entry };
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
 * @param {{ store: ReturnType<import('./plan-store.js').createPlanStore>, isWalkthroughEnabled?: () => boolean }} deps
 */
export function createWorkTrailTracker({ store, isWalkthroughEnabled = () => true }) {
  /** @type {Map<string, any>} */
  const activeTurns = new Map();
  /** @type {Map<string, { cycleId: string, rev: number, title: string }>} */
  const pendingPlanRef = new Map();

  /** @param {string} sid @param {number} turn */
  function ensureTurn(sid, turn) {
    let draft = activeTurns.get(sid);
    if (!draft) {
      draft = {
        turn: Number.isSafeInteger(turn) && turn > 0 ? turn : 1,
        startedAt: Date.now(),
        files: new Map(),
        commands: [],
        cmdByCallId: new Map(),
        toolCount: 0,
        assistantText: '',
        linkedPlanRef: pendingPlanRef.get(sid) ?? null,
      };
      activeTurns.set(sid, draft);
    }
    return draft;
  }

  /** @param {string} sid @param {any} event @param {string} callId */
  async function recordExitPlanIfPresent(sid, event, callId) {
    const md = extractExitPlanMarkdown(event);
    if (!md) return;
    const rec = await store.load(sid);
    if (rec && appendPlanRevision(rec, { callId, markdown: md })) {
      await store.save(sid, rec);
    }
  }

  /** @param {any} draft @param {string} toolName @param {any} args @param {string} callId @param {string} cwd */
  function recordToolExecution(draft, toolName, args, callId, cwd) {
    const direct = extractDirectFileChanges(toolName, args, cwd);
    const ptc = toolName === 'run_code' ? extractPtcFileChanges(String(args?.code ?? ''), cwd) : [];
    recordFiles(draft.files, [...direct, ...ptc]);
    const cmd = extractCommandText(toolName, args);
    if (!cmd) return;
    const entry = { command: cmd, ok: true };
    draft.commands.push(entry);
    if (callId) draft.cmdByCallId.set(callId, entry);
  }

  /** @param {string} sid @param {any} event @param {string} cwd */
  async function handleToolCall(sid, event, cwd) {
    const draft = ensureTurn(sid, event.data?.turn);
    draft.toolCount += 1;
    const callId = String(event.data?.callId ?? event.data?.id ?? '');
    if (detectGateToolInEvent(event) === 'exit_plan_mode') {
      await recordExitPlanIfPresent(sid, event, callId);
      return;
    }
    const toolName = String(event.data?.name ?? event.data?.toolName ?? '');
    const args = event.data?.args ?? event.data?.input ?? {};
    recordToolExecution(draft, toolName, args, callId, cwd);
  }

  /** @param {string} sid @param {any} event */
  function handleToolResult(sid, event) {
    const draft = activeTurns.get(sid);
    if (!draft) return;
    const callId = String(event.data?.callId ?? event.data?.id ?? '');
    const cmdEntry = callId ? draft.cmdByCallId.get(callId) : null;
    if (!cmdEntry) return;
    const failed = event.data?.isError === true || event.data?.ok === false || (Number.isInteger(event.data?.exitCode) && event.data.exitCode !== 0);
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
    return entry;
  }

  /** @param {string} sid */
  async function handlePlanModeClosed(sid) {
    const rec = await store.load(sid);
    const closedRef = closeActivePlanCycle(rec);
    if (closedRef && rec) {
      pendingPlanRef.set(sid, closedRef);
      await store.save(sid, rec);
    }
  }

  /** @param {string} sid @param {any} event */
  function handleAssistantMessage(sid, event) {
    const txt = extractAssistantText(event);
    if (txt) ensureTurn(sid, event.data?.turn).assistantText = txt;
  }

  /** @param {string} sid */
  async function forgetSession(sid) {
    if (!sid) return;
    activeTurns.delete(sid);
    pendingPlanRef.delete(sid);
    await store.remove(sid);
  }

  /** @type {Record<string, (sid: string, event: any, session: any) => any>} */
  const eventHandlers = {
    'session/delete': sid => forgetSession(sid),
    'session/archive': sid => forgetSession(sid),
    'session/remove': sid => forgetSession(sid),
    'plan/mode': (sid, event) => (event.data?.active === false ? handlePlanModeClosed(sid) : undefined),
    'turn/start': (sid, event) => {
      activeTurns.delete(sid);
      ensureTurn(sid, event.data?.turn);
    },
    'tool/call': (sid, event, session) => handleToolCall(sid, event, String(session?.header?.cwd ?? session?.cwd ?? '')),
    'tool/result': (sid, event) => handleToolResult(sid, event),
    'message/append': (sid, event) => handleAssistantMessage(sid, event),
    'response/message': (sid, event) => handleAssistantMessage(sid, event),
    'message/assistant': (sid, event) => handleAssistantMessage(sid, event),
    'turn/end': (sid, event) => handleTurnEnd(sid, event),
  };

  /** @param {any} session @param {any} event */
  async function observeSessionEvent(session, event) {
    if (!event || typeof event.type !== 'string' || isSubagentSession(session)) return;
    const sid = resolveEventSessionId(session, event);
    const handler = sid ? eventHandlers[event.type] : undefined;
    if (handler) await handler(sid, event, session);
  }

  return { observeSessionEvent, forgetSession };
}
