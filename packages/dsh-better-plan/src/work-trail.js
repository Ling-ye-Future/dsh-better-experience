import path from 'node:path';
import { detectGateToolInEvent, parseToolCallArgs } from '@local/dsh-better-shared/host';
import { extractPtcExitPlanMarkdown } from './plan-ptc-extract.js';

const WRITE_TOOLS = new Set(['write_file', 'write', 'create_file']);
const EDIT_TOOLS = new Set(['edit_file', 'edit', 'apply_patch', 'multi_edit', 'replace_in_file']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'rm']);
const CMD_TOOLS = new Set(['bash', 'pwsh', 'exec_command', 'run_command', 'shell', 'exec', 'terminal']);
const READ_ONLY_TERMINAL_TOOLS = new Set(['terminal_read', 'terminal_list', 'terminal_inspect']);
const PATCH_FILE_RE = /^\*\*\*\s+(Add|Update|Delete)\s+File:\s+([^\r\n]+)(?:\r?\n\*\*\* Move to: ([^\r\n]+))?/gm;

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
  /** @type {{ action: string, path: string, destination?: string }[]} */
  const out = [];
  for (const m of rawPatch.matchAll(PATCH_FILE_RE)) {
    const rel = normalizeTrailPath(m[2], cwd);
    if (!rel) continue;
    const action = m[1] === 'Add' ? 'NEW' : m[1] === 'Delete' ? 'DELETE' : 'MODIFY';
    const destination = m[3] && normalizeTrailPath(m[3], cwd);
    out.push({ action, path: rel, ...(action === 'MODIFY' && destination ? { destination } : {}) });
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

/** Native patch renderer's completed section; null denotes an older/unknown wire shape. */
function completedPatchLines(data) {
  const lines = resultText(data).trim().split(/\r?\n/);
  const header = lines.shift();
  if (header === 'Success. Updated the following files:') return lines;
  if (header === 'Success. No operations in patch.') return [];
  if (/^Patch stopped after \d+ of \d+ operations\.$/.test(header ?? '')) return lines.shift() === 'Completed:' ? lines : [];
  return null;
}

function patchFileEffect({ action, path, destination }) {
  return destination ? [{ action: 'DELETE', path }, { action: 'NEW', path: destination }] : [{ action, path }];
}

function patchDiffPaths(meta, cwd) {
  if (!Array.isArray(meta?.diffs)) return null;
  return new Set(meta.diffs.filter(item => typeof item?.path === 'string').map(item => normalizeTrailPath(item.path, cwd)));
}

function completedPatchFile(status, filePath, moves, diffPaths) {
  if (status === 'A') return [{ action: 'NEW', path: filePath }];
  if (status === 'D') return [{ action: 'DELETE', path: filePath }];
  const movedFrom = moves.get(filePath);
  if (movedFrom) return patchFileEffect({ action: 'MODIFY', path: movedFrom, destination: filePath });
  return !diffPaths || diffPaths.has(filePath) ? [{ action: 'MODIFY', path: filePath }] : [];
}

function completedPatchFiles(data, args, meta, cwd) {
  const lines = completedPatchLines(data);
  if (!lines && typeof meta?.stopped === 'boolean') return [];
  const requested = extractApplyPatchFiles(args.patch ?? args.input ?? args.raw, cwd);
  if (!lines) return requested.flatMap(patchFileEffect);
  const moves = new Map(requested.filter(item => item.destination).map(item => [item.destination, item.path]));
  const diffPaths = patchDiffPaths(meta, cwd);
  const files = [];
  for (const line of lines) {
    const match = /^([AMD]) (.+)$/.exec(line);
    if (!match) break;
    const [, status, rawPath] = match;
    const filePath = normalizeTrailPath(rawPath, cwd);
    if (!filePath) continue;
    files.push(...completedPatchFile(status, filePath, moves, diffPaths));
  }
  return files;
}

function isNoOpFileResult(toolName, operation, result, meta) {
  if (meta?.changed === false || result?.changed === false) return true;
  if (typeof result?.before === 'string' && result.before === result.after) return true;
  // Native write creates have no diff; native edits and overwrites do.
  const expectsDiff = toolName === 'edit' || (toolName === 'write' && operation === 'update');
  return expectsDiff && Array.isArray(meta?.diffs) && meta.diffs.length === 0;
}

function normalizeFileChange(item, cwd) {
  const action = item?.action;
  const path = typeof item?.path === 'string' ? normalizeTrailPath(item.path, cwd) : '';
  return path && (action === 'NEW' || action === 'MODIFY' || action === 'DELETE') ? [{ action, path }] : [];
}

/** Extract only confirmed changes, never an invocation or shell stdout. */
function collectFileChanges(toolName, args, result, data, cwd) {
  const meta = data?.meta ?? data?.message?.meta;
  const operation = meta?.operation ?? result?.operation;
  if (isNoOpFileResult(toolName, operation, result, meta)) return [];
  const fileChanges = meta?.fileChanges ?? result?.fileChanges;
  if (Array.isArray(fileChanges)) return fileChanges.flatMap(item => normalizeFileChange(item, cwd));
  if (toolName === 'apply_patch') return completedPatchFiles(data, args, meta, cwd);
  const target = pickTargetFileArg(meta) || pickTargetFileArg(result) || pickTargetFileArg(args);
  const rel = normalizeTrailPath(target, cwd);
  if (!rel) return [];
  if (WRITE_TOOLS.has(toolName)) return [{ action: operation === 'update' ? 'MODIFY' : 'NEW', path: rel }];
  if (EDIT_TOOLS.has(toolName)) return [{ action: 'MODIFY', path: rel }];
  if (DELETE_TOOLS.has(toolName)) return [{ action: 'DELETE', path: rel }];
  return [];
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
  if (!isCommandTool(toolName)) return '';
  const raw = args?.command ?? args?.cmd ?? args?.CommandLine ?? args?.script ?? '';
  return typeof raw === 'string' ? raw.trim().slice(0, 180) : '';
}

function resultValue(data) {
  return data?.result?.value ?? data?.value ?? data?.result ?? data?.message?.result?.value ?? data?.message?.result ?? data;
}

function toolFailed(data, result) {
  return data?.isError === true || data?.message?.isError === true || result?.isError === true
    || data?.ok === false || result?.ok === false || data?.status === 'error' || result?.status === 'error'
    || Boolean(data?.error || result?.error);
}

function resultText(data) {
  const content = data?.message?.content ?? data?.content;
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map(extractContentBlockText).join('\n') : '';
}

/** Shell renderers may expose only their bounded status markers, not canonical values. */
function commandSucceeded(toolName, data, result) {
  if (toolFailed(data, result) || result?.aborted || result?.timedOut || result?.signal || result?.sandbox?.denied) return false;
  if (result?.kind === 'background' || result?.kind === 'promoted') return null;
  const exitCode = result?.exitCode ?? data?.exitCode;
  if (Number.isInteger(exitCode)) return exitCode === 0;
  return toolName === 'pwsh' || toolName === 'bash' ? renderedCommandStatus(data, result) : null;
}

function renderedCommandStatus(data, result) {
  const text = resultText(data);
  if (/^started background job |^\[still running after /m.test(text)) return null;
  if (/^\[(?:exit code: -?[1-9]\d*|timed out after |signal: |aborted|sandbox:)/m.test(text)) return false;
  return result?.kind === 'foreground' || data?.isError === false || data?.message?.isError === false ? true : null;
}

function planWasApproved(data, result) {
  return !toolFailed(data, result) && (result?.approved === true || (result?.approved === undefined
    && resultText(data).trim() === 'Plan approved — plan mode exited; carry out the plan starting with your next step.'));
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
  return draft.files.size > 0 || Boolean(draft.forceWalkthrough);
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
      lines.push(`- ${c.ok === null ? 'UNVERIFIED' : c.ok === false ? 'FAILED' : 'OK'}: \`${c.command}\``);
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
    const previousNumber = Number(/^cycle-(\d+)$/.exec(active?.cycleId ?? '')?.[1]) || 0;
    active = { cycleId: `cycle-${Math.max(previousNumber, cycles.length) + 1}`, status: 'active', revisions: [] };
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
 * Close the active plan cycle when Plan Mode exits, whether approved or not.
 * @param {any} storeRecord
 */
export function closeActivePlanCycle(storeRecord) {
  const active = storeRecord?.planCycles?.at?.(-1);
  if (!active || active.status !== 'active') return null;
  active.status = 'closed';
  const latest = active.revisions?.at?.(-1);
  return latest ? { cycleId: active.cycleId, rev: latest.rev, title: latest.title, ...(latest.callId ? { callId: latest.callId } : {}) } : null;
}

/**
 * Create a live session event tracker for Plan revisions and Walkthrough trails.
 * @param {{
 *   store: ReturnType<import('./plan-store.js').createPlanStore>,
 *   isWalkthroughEnabled?: () => boolean,
 *   onPlanRevision?: (payload: { sessionId: string, cycleId: string, revision: any, planCycles: any[] }) => void,
 *   onWalkthroughCreated?: (payload: { sessionId: string, entry: any, walkthroughs: any[] }) => void,
 * }} deps
 */
export function createWorkTrailTracker({
  store,
  isWalkthroughEnabled = () => true,
  onPlanRevision,
  onWalkthroughCreated,
}) {
  /** @type {Map<string, any>} */
  const activeTurns = new Map();
  /** @type {Map<string, { cycleId: string, rev: number, title: string, callId?: string }>} */
  const pendingPlanRef = new Map();
  /** @type {Map<string, {cycleId: string, rev: number}>} */
  const approvedPlans = new Map();
  /** @type {Map<string, number>} */
  const endedTurns = new Map();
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

  /** @param {string} sid @param {number} [turn] */
  function ensureTurn(sid, turn) {
    const draft = activeTurns.get(sid);
    const explicit = Number.isSafeInteger(turn) && turn > 0;
    if (explicit && turn <= (endedTurns.get(sid) ?? 0)) return null;
    if (draft) return !explicit || draft.turn === turn ? draft : null;
    const created = {
      turn: explicit ? turn : (endedTurns.get(sid) ?? 0) + 1,
      startedAt: Date.now(),
      files: new Map(),
      commands: [],
      calls: new Map(),
      roots: new Set(),
      subCalls: new Set(),
      settled: new Set(),
      toolCount: 0,
      assistantText: '',
      linkedPlanRef: pendingPlanRef.get(sid) ?? null,
      forceWalkthrough: forcedWalkthroughSessions.delete(sid),
    };
    setBoundedMap(activeTurns, sid, created);
    return created;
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

  async function recordToolCompletion(sid, draft, call, data) {
    const { toolName, args, cwd } = call;
    const result = resultValue(data);
    if (toolName === 'exit_plan_mode' && typeof args.plan === 'string' && planWasApproved(data, result)) {
      const active = (await store.load(sid))?.planCycles?.at(-1);
      const revision = active?.revisions?.at(-1);
      if (active?.status === 'active' && revision?.markdown?.trim() === args.plan.trim()) {
        setBoundedMap(approvedPlans, sid, { cycleId: active.cycleId, rev: revision.rev });
      }
    }
    if (!toolFailed(data, result)) recordFiles(draft.files, collectFileChanges(toolName, args, result, data, cwd));
    const command = extractCommandText(toolName, args);
    if (command && draft.commands.length < MAX_TURN_ENTRIES) {
      draft.commands.push({ command, ok: commandSucceeded(toolName, data, result) });
    }
  }

  function draftForEvent(sid, event) {
    const draft = activeTurns.get(sid);
    const turn = event.data?.turn;
    return draft && (!Number.isSafeInteger(turn) || turn === draft.turn) ? draft : null;
  }

  function workspaceOf(session) {
    return String(session?.header?.cwd ?? session?.cwd ?? '');
  }

  async function handleToolCall(sid, event, session) {
    const draft = ensureTurn(sid, event.data?.turn);
    if (!draft) return;
    const callId = resolveResultCallId(event.data);
    const toolName = String(event.data?.name ?? event.data?.toolName ?? '');
    if (callId && (draft.calls.has(callId) || draft.settled.has(callId) || draft.roots.has(callId))) return;
    draft.toolCount += 1;
    if (callId && toolName === 'run_code') addBoundedSet(draft.roots, callId);
    if (callId && toolName !== 'run_code') {
      setBoundedMap(draft.calls, callId, { toolName, args: parseToolCallArgs(event), cwd: workspaceOf(session) });
    }
    if (detectGateToolInEvent(event) === 'exit_plan_mode') await recordExitPlanIfPresent(sid, event, callId);
  }

  function handleToolResult(sid, event) {
    const draft = draftForEvent(sid, event);
    const callId = resolveResultCallId(event.data);
    const call = draft?.calls.get(callId);
    if (!call) return;
    draft.calls.delete(callId);
    addBoundedSet(draft.settled, callId);
    return recordToolCompletion(sid, draft, call, event.data);
  }

  async function handlePtcDispatch(sid, event, session) {
    const draft = draftForEvent(sid, event);
    const { rootCallId, parentCallId, subCallId, name } = event.data ?? {};
    if (!draft || typeof subCallId !== 'string' || !subCallId || !draft.roots.has(rootCallId)
      || (parentCallId !== rootCallId && !draft.subCalls.has(parentCallId))) return;
    if (event.type === 'tool/ptc-dispatch-start') {
      addBoundedSet(draft.subCalls, subCallId);
      return;
    }
    if (draft.settled.has(subCallId)) return;
    addBoundedSet(draft.settled, subCallId);
    const args = parseToolCallArgs(event);
    if (name === 'exit_plan_mode' && typeof args.plan === 'string' && args.plan.trim()) {
      await recordPlanDocumentUnlocked(sid, { callId: parentCallId, markdown: args.plan });
    }
    await recordToolCompletion(sid, draft, { toolName: String(name ?? ''), args, cwd: workspaceOf(session) }, event.data);
  }

  /** @param {string} sid @param {any} event */
  async function handleTurnEnd(sid, event) {
    const draft = draftForEvent(sid, event);
    if (!draft) return null;
    activeTurns.delete(sid);
    setBoundedMap(endedTurns, sid, draft.turn);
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
    await store.save(sid, rec);
    if (files.length > 0) pendingPlanRef.delete(sid);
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
    if (event.data?.active !== false) return;
    const approved = approvedPlans.get(sid);
    approvedPlans.delete(sid);
    const rec = await store.load(sid);
    const closedRef = closeActivePlanCycle(rec);
    if (closedRef && rec) {
      await store.save(sid, rec);
      if (approved?.cycleId === closedRef.cycleId && approved.rev === closedRef.rev) {
        setBoundedMap(pendingPlanRef, sid, closedRef);
        const draft = activeTurns.get(sid);
        if (draft) draft.linkedPlanRef = closedRef;
      }
    }
  }

  /** @param {string} sid @param {any} event */
  function handleAssistantMessage(sid, event) {
    const txt = extractAssistantText(event);
    const draft = txt ? ensureTurn(sid, event.data?.turn) : null;
    if (draft) draft.assistantText = txt;
  }

  /** @param {string} sid */
  function requestForcedWalkthrough(sid) {
    if (!sid) return;
    const draft = activeTurns.get(sid);
    if (draft) draft.forceWalkthrough = true;
    else addBoundedSet(forcedWalkthroughSessions, sid);
  }

  /** @param {string} sid */
  async function forgetSessionUnlocked(sid) {
    if (!sid) return;
    activeTurns.delete(sid);
    pendingPlanRef.delete(sid);
    approvedPlans.delete(sid);
    endedTurns.delete(sid);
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
    'turn/start': (sid, event) => {
      const turn = event.data?.turn;
      const draft = activeTurns.get(sid);
      if (draft && Number.isSafeInteger(turn) && turn > draft.turn) activeTurns.delete(sid);
      ensureTurn(sid, turn);
    },
    'tool/call': handleToolCall,
    'tool/ptc-dispatch-start': handlePtcDispatch,
    'tool/ptc-dispatch': handlePtcDispatch,
    'tool/result': (sid, event) => handleToolResult(sid, event),
    'assistant/message': handleAssistantMessage,
    'message/append': handleAssistantMessage,
    'response/message': handleAssistantMessage,
    'message/assistant': handleAssistantMessage,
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
