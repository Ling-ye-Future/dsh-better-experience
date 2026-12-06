import { statSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const GLOBAL_DIR_DEFAULT = path.join(os.homedir(), '.dsh', 'agents-debate');
const WORKSPACE_REL_ROOT = path.join('.agents', 'debate');
const STALE_TMP_AGE_MS = 60_000;
const writeQueuesByPath = new Map();
const MAX_STAT_CACHE_ENTRIES = 240;
const jsonStatCache = new Map();
const jsonlTailCache = new Map();
const pendingHandoffsCacheByDir = new Map();

function lruSet(cache, key, val) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, val);
  if (cache.size > MAX_STAT_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function invalidateStatCaches(filePath) {
  const key = normalizeQueuePathKey(filePath);
  jsonStatCache.delete(key);
  jsonlTailCache.delete(key);
}

export const DEFAULT_SUPERVISOR_SETTINGS = Object.freeze({
  stepAuditInterval: 4,
  autoInterruptOnCritical: false,
  autoSteerOnCritical: true,
});

function sanitizeFileSegment(raw = 'default') {
  const cleaned = String(raw).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 96);
  return cleaned || 'default';
}

function normalizeQueuePathKey(filePath) {
  const resolved = path.resolve(String(filePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function enqueuePathWrite(filePath, task) {
  const key = normalizeQueuePathKey(filePath);
  const prev = writeQueuesByPath.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.then(() => undefined, () => undefined);
  writeQueuesByPath.set(key, settled);
  settled.finally(() => {
    if (writeQueuesByPath.get(key) === settled) {
      writeQueuesByPath.delete(key);
    }
  });
  return next;
}

async function writeAtomicTextDirect(filePath, content) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const backoffs = [25, 60];
  try {
    await writeFile(tmpPath, content, 'utf8');
    let renamed = false;
    for (let attempt = 0; attempt <= backoffs.length; attempt += 1) {
      try {
        await rename(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES');
        if (!retryable || attempt >= backoffs.length) break;
        await new Promise(resolve => setTimeout(resolve, backoffs[attempt]));
      }
    }
    if (!renamed) {
      await writeFile(filePath, content, 'utf8');
    }
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function writeAtomicJsonDirect(filePath, value) {
  await writeAtomicTextDirect(filePath, `${JSON.stringify(value, null, 2)}\n`);
  invalidateStatCaches(filePath);
}

export async function writeAtomicText(filePath, content) {
  return enqueuePathWrite(filePath, () => writeAtomicTextDirect(filePath, content));
}

export async function writeAtomicJson(filePath, value) {
  return enqueuePathWrite(filePath, () => writeAtomicJsonDirect(filePath, value));
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function readJsonStatCached(filePath, fallback = null, preStat = null) {
  const key = normalizeQueuePathKey(filePath);
  try {
    const info = preStat || await stat(filePath);
    const cached = jsonStatCache.get(key);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.value;
    }
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    lruSet(jsonStatCache, key, { mtimeMs: info.mtimeMs, size: info.size, value: parsed });
    return parsed;
  } catch {
    jsonStatCache.delete(key);
    return fallback;
  }
}

const validAuditInterval = value => Number.isInteger(value) && value >= 1 && value <= 20;

export function resolveStepAuditInterval(stored, pluginDefault) {
  if (validAuditInterval(stored)) return stored;
  if (validAuditInterval(pluginDefault)) return pluginDefault;
  return DEFAULT_SUPERVISOR_SETTINGS.stepAuditInterval;
}

function normalizeStoredGlobalSettings(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const rawBindings = input.roleBindings && typeof input.roleBindings === 'object' ? input.roleBindings : {};
  const roleBindings = {};
  for (const [roleId, val] of Object.entries(rawBindings)) {
    if (!roleId) continue;
    if (val === null || val === undefined) {
      roleBindings[roleId] = null;
      continue;
    }
    if (typeof val === 'object') {
      const provider = typeof val.provider === 'string' ? val.provider.trim() : '';
      const model = typeof val.model === 'string' ? val.model.trim() : '';
      roleBindings[roleId] = provider && model ? { provider, model } : null;
    }
  }

  const rolePromptOverrides = {};
  if (input.rolePromptOverrides && typeof input.rolePromptOverrides === 'object') {
    for (const [k, v] of Object.entries(input.rolePromptOverrides)) {
      if (typeof v === 'string' && v.trim()) rolePromptOverrides[k] = v.trim();
    }
  }

  const customRoles = Array.isArray(input.customRoles)
    ? input.customRoles
      .filter(item => item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim())
      .map(item => ({
        id: String(item.id || '').trim(),
        name: item.name.trim(),
        badge: typeof item.badge === 'string' ? item.badge.trim() : 'CUSTOM',
        color: typeof item.color === 'string' ? item.color.trim() : '#14b8a6',
        isSkeptic: Boolean(item.isSkeptic),
        description: typeof item.description === 'string' ? item.description.trim() : '',
        systemPrompt: typeof item.systemPrompt === 'string' ? item.systemPrompt.trim() : '',
      }))
    : [];

  const sup = input.supervisorDefaults && typeof input.supervisorDefaults === 'object'
    ? input.supervisorDefaults
    : {};

  return {
    version: 1,
    roleBindings,
    rolePromptOverrides,
    customRoles,
    supervisorDefaults: {
      ...(validAuditInterval(sup.stepAuditInterval) ? { stepAuditInterval: sup.stepAuditInterval } : {}),
      autoInterruptOnCritical: typeof sup.autoInterruptOnCritical === 'boolean'
        ? sup.autoInterruptOnCritical
        : DEFAULT_SUPERVISOR_SETTINGS.autoInterruptOnCritical,
      autoSteerOnCritical: typeof sup.autoSteerOnCritical === 'boolean'
        ? sup.autoSteerOnCritical
        : DEFAULT_SUPERVISOR_SETTINGS.autoSteerOnCritical,
    },
  };
}

function withEffectiveInterval(settings, defaultStepAuditInterval) {
  return {
    ...settings,
    supervisorDefaults: {
      ...settings.supervisorDefaults,
      stepAuditInterval: resolveStepAuditInterval(settings.supervisorDefaults.stepAuditInterval, defaultStepAuditInterval),
    },
  };
}

export function normalizeGlobalSettings(raw = {}, defaultStepAuditInterval) {
  return withEffectiveInterval(normalizeStoredGlobalSettings(raw), defaultStepAuditInterval);
}

export async function readGlobalSettings({ globalDir = GLOBAL_DIR_DEFAULT, defaultStepAuditInterval } = {}) {
  const parsed = await readJsonStatCached(path.join(globalDir, 'settings.json'), {});
  return normalizeGlobalSettings(parsed, defaultStepAuditInterval);
}

export async function saveGlobalSettings(patch = {}, { globalDir = GLOBAL_DIR_DEFAULT, defaultStepAuditInterval } = {}) {
  const settingsPath = path.join(globalDir, 'settings.json');
  return enqueuePathWrite(settingsPath, async () => {
    // Merge the stored form, not the effective view, so unrelated saves never pin a default.
    const current = normalizeStoredGlobalSettings(await readJsonSafe(settingsPath, {}));
    const interval = patch.supervisorDefaults?.stepAuditInterval;
    const merged = normalizeStoredGlobalSettings({
      ...current,
      ...patch,
      roleBindings: patch.roleBindings !== undefined
        ? { ...current.roleBindings, ...patch.roleBindings }
        : current.roleBindings,
      rolePromptOverrides: patch.rolePromptOverrides !== undefined
        ? { ...current.rolePromptOverrides, ...patch.rolePromptOverrides }
        : current.rolePromptOverrides,
      supervisorDefaults: {
        ...current.supervisorDefaults,
        ...patch.supervisorDefaults,
        stepAuditInterval: validAuditInterval(interval) ? interval : current.supervisorDefaults.stepAuditInterval,
      },
    });
    await writeAtomicJsonDirect(settingsPath, merged);
    return withEffectiveInterval(merged, defaultStepAuditInterval);
  });
}

export function workspaceDebateRoot(cwd) {
  if (!cwd || typeof cwd !== 'string') return '';
  return path.join(cwd, WORKSPACE_REL_ROOT);
}

export function formatDebateMarkdown(record) {
  if (record.patrol) {
    const isBot = record.patrol.trigger === 'turn_end';
    const goal = record.participants?.[0]?.task || record.sharedGoal || record.topic || '(未设置)';
    const channelLabel = record.patrol.targetChannel === 'group'
      ? '指定群聊'
      : record.patrol.targetChannel === 'auto'
        ? '自动二选一（主会话 / 群聊）'
        : '主会话';
    const lines = [
      `# ${isBot ? '自动推进 (Bot) 记录' : '定时巡检记录'}：${record.topic || '(未命名)'}`,
      '',
      `- **记录 ID**：\`${record.id}\``,
      `- **状态**：\`${record.patrol.enabled ? (isBot ? '监听主会话中' : '定时运行中') : record.phase}\``,
      isBot
        ? `- **推进进度**：\`${record.patrol.runCount ?? 0}/${record.patrol.maxRuns ?? 0}\` 轮（派发通道：${channelLabel}）`
        : `- **巡检进度**：\`${record.patrol.runCount ?? 0}/${record.patrol.maxRuns ?? 0}\` 次（间隔 ${record.patrol.intervalMinutes ?? 5} 分钟）`,
      `- **最近结论**：\`${record.patrol.lastVerdict || '-'}\``,
      `- **更新时间**：${record.updatedAt}`,
      '',
      `## ${isBot ? '推进目标与要求' : '巡检目标'}`,
      '',
      goal,
      '',
      `## ${isBot ? '推进时间线' : '巡检时间线'}`,
      '',
    ];

    for (const msg of Array.isArray(record.messages) ? record.messages : []) {
      if (msg.roleId === 'system') {
        lines.push(`> ${msg.text || ''}`, '');
        continue;
      }
      if (msg.roleId === 'user') {
        lines.push(`**我（补充说明）**：${msg.text || ''}`, '');
        continue;
      }
      if (Array.isArray(msg.evidence) && msg.evidence.length > 0) {
        lines.push(`> 只读取证：${msg.evidence.map(e => `\`${e.summary}\``).join(' · ')}`, '');
      }
      lines.push(msg.text || '(无内容)', '');
    }

    return `${lines.join('\n').trim()}\n`;
  }

  const lines = [
    `# 群组探讨纪要：${record.topic || '(未命名议题)'}`,
    '',
    `- **讨论 ID**：\`${record.id}\``,
    `- **状态**：\`${record.phase}\``,
    `- **模式 / 模板**：\`${record.mode === 'tasks' ? '自由分工' : record.templateId}\``,
    `- **步数进度**：\`${record.turnCount ?? 0}/${record.maxTurns ?? 0}\``,
    `- **创建时间**：${record.createdAt}`,
    `- **更新时间**：${record.updatedAt}`,
    '',
  ];

  if (record.mode === 'tasks' && Array.isArray(record.participants) && record.participants.length > 0) {
    lines.push('## 群成员分工清单', '');
    for (const p of record.participants) {
      const sessionTag = p.linkedSessionId
        ? ` [主会话${p.workspaceLabel ? ` · ${p.workspaceLabel}` : ''}]`
        : '';
      lines.push(`- **${p.name}**${sessionTag} (\`@${p.id}\`)：${p.task || p.description || '-'}`);
    }
    lines.push('');
  }

  if (Array.isArray(record.blindEntries) && record.blindEntries.length > 0) {
    const blindMsgById = new Map(
      (Array.isArray(record.messages) ? record.messages : [])
        .filter(m => m?.isBlindOpening && m.id)
        .map(m => [m.id, m]),
    );
    lines.push('## 一、首轮物理盲审独立立论（互不可见）', '');
    for (const rawItem of record.blindEntries) {
      const item = (rawItem?.id && blindMsgById.get(rawItem.id)) || rawItem;
      const routeLabel = item.modelRoute ? `${item.modelRoute.provider}/${item.modelRoute.model}` : 'default';
      lines.push(`### [${item.roleBadge || item.roleId}] ${item.roleName} (\`${routeLabel}\`)`, '');
      if (Array.isArray(item.evidence) && item.evidence.length > 0) {
        lines.push(`> 只读取证：${item.evidence.map(e => `\`${e.summary}\``).join(' · ')}`, '');
      }
      lines.push(item.text || rawItem.summary || '(无内容)', '');
    }
  }

  const chatMessages = Array.isArray(record.messages)
    ? record.messages.filter(m => !m.isBlindOpening)
    : [];
  if (chatMessages.length > 0) {
    lines.push('## 二、混合调度群组交锋记录', '');
    for (const msg of chatMessages) {
      if (msg.roleId === 'system') {
        lines.push(`> 系统提示：${msg.text || ''}`, '');
        continue;
      }
      const speaker = msg.roleId === 'user'
        ? '我（用户插话/追问）'
        : msg.roleId === 'empirical-feedback'
          ? '执行结果回流反馈'
          : `${msg.roleName || msg.roleId}${msg.modelRoute ? ` (\`${msg.modelRoute.provider}/${msg.modelRoute.model}\`)` : ''}`;
      const mentionNote = Array.isArray(msg.mentions) && msg.mentions.length > 0
        ? ` -> 定向质询: ${msg.mentions.map(m => `@${m}`).join(', ')}`
        : '';
      lines.push(`### ${speaker}${mentionNote}`, '');
      lines.push(msg.text || '', '');
    }
  }

  if (record.synthesis) {
    const syn = record.synthesis;
    lines.push('## 三、群小结', '', syn.recommendedDirection || '(待生成)', '');
    if (Array.isArray(syn.sessionActions) && syn.sessionActions.length > 0) {
      lines.push('### 各参会主会话专属执行事项', '');
      for (const act of syn.sessionActions) {
        const receipt = act.sessionId && record.handoffReceipts?.[act.sessionId];
        const statusTag = receipt?.status === 'delivered'
          ? '（已送达）'
          : receipt?.status === 'queued'
            ? '（待唤醒送达）'
            : '';
        lines.push(`- **${act.sessionTitle || act.roleId || act.sessionId}**${statusTag}：${act.summary || '-'}`);
      }
      lines.push('');
    }
    if (Array.isArray(syn.preservedDissent) && syn.preservedDissent.length > 0) {
      lines.push('### 待留意的分歧与风险', '');
      for (const dis of syn.preservedDissent) lines.push(`- ${dis}`);
      lines.push('');
    } else if (typeof syn.preservedDissent === 'string' && syn.preservedDissent.trim()) {
      lines.push('### 待留意的分歧与风险', '', syn.preservedDissent.trim(), '');
    }
  }

  return `${lines.join('\n').trim()}\n`;
}

function dedupeWorkspacePaths(cwds = []) {
  const seen = new Set();
  const out = [];
  for (const raw of cwds) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const key = normalizeQueuePathKey(raw.trim());
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw.trim());
  }
  return out;
}

export async function saveDebateRecord(cwd, record) {
  const root = workspaceDebateRoot(cwd);
  if (!root) throw new Error('Workspace cwd is required to save debate record');
  const debatesDir = path.join(root, 'debates');
  const safeId = sanitizeFileSegment(record.id);
  const jsonPath = path.join(debatesDir, `${safeId}.json`);
  const mdPath = path.join(debatesDir, `${safeId}.md`);
  // Omit transient runtime `cwd` so persisted JSON never leaks local filesystem paths across mirrored workspaces.
  const { cwd: _runtimeCwd, ...serializable } = record || {};
  await Promise.all([
    writeAtomicJson(jsonPath, serializable),
    writeAtomicText(mdPath, formatDebateMarkdown(serializable)),
  ]);
  return {
    jsonPath,
    mdPath,
    relMdPath: path.posix.join('.agents/debate/debates', `${safeId}.md`),
  };
}

const CONVERGED_DEBATES_DIR = 'converged-debates';

export function isMultiSessionConvergedRecord(record) {
  if (!record || typeof record !== 'object' || record.patrol) return false;
  const ids = new Set();
  if (typeof record.sessionId === 'string' && record.sessionId.trim()) {
    ids.add(record.sessionId.trim());
  }
  if (Array.isArray(record.linkedSessionIds)) {
    for (const sid of record.linkedSessionIds) {
      if (typeof sid === 'string' && sid.trim()) ids.add(sid.trim());
    }
  }
  if (Array.isArray(record.participants)) {
    for (const p of record.participants) {
      if (typeof p?.linkedSessionId === 'string' && p.linkedSessionId.trim()) {
        ids.add(p.linkedSessionId.trim());
      }
    }
  }
  return ids.size >= 2;
}

export function doesRecordInvolveSession(record, sessionId = '') {
  const sid = String(sessionId ?? '').trim();
  if (!record || typeof record !== 'object') return false;
  if (!sid) return true;
  if (record.sessionId === sid) return true;
  if (Array.isArray(record.linkedSessionIds) && record.linkedSessionIds.includes(sid)) return true;
  if (Array.isArray(record.participants) && record.participants.some(p => p?.linkedSessionId === sid)) return true;
  return false;
}

export async function saveConvergedDebateMirror(record, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  if (!isMultiSessionConvergedRecord(record) || !record?.id) return null;
  const safeId = sanitizeFileSegment(record.id);
  const jsonPath = path.join(globalDir, CONVERGED_DEBATES_DIR, `${safeId}.json`);
  const { cwd: _runtimeCwd, ...serializable } = record;
  await writeAtomicJson(jsonPath, serializable);
  return jsonPath;
}

export async function readConvergedDebateMirror(debateId, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const safeId = sanitizeFileSegment(debateId);
  if (!safeId) return null;
  const jsonPath = path.join(globalDir, CONVERGED_DEBATES_DIR, `${safeId}.json`);
  return readJsonSafe(jsonPath, null);
}

export async function deleteConvergedDebateMirror(debateId, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const safeId = sanitizeFileSegment(debateId);
  if (!safeId) return false;
  const jsonPath = path.join(globalDir, CONVERGED_DEBATES_DIR, `${safeId}.json`);
  await rm(jsonPath, { force: true }).catch(() => {});
  return true;
}

export async function saveDebateRecordAcrossWorkspaces(cwds, record, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const uniqueCwds = dedupeWorkspacePaths(cwds);
  const tasks = uniqueCwds.map(c => saveDebateRecord(c, record));
  if (isMultiSessionConvergedRecord(record)) {
    tasks.push(saveConvergedDebateMirror(record, { globalDir }));
  }
  if (tasks.length === 0) return [];
  const results = await Promise.all(tasks);
  return results.slice(0, uniqueCwds.length);
}

export async function readDebateRecord(cwd, debateId) {
  const root = workspaceDebateRoot(cwd);
  if (!root || !debateId) return null;
  const jsonPath = path.join(root, 'debates', `${sanitizeFileSegment(debateId)}.json`);
  return readJsonSafe(jsonPath, null);
}

export async function deleteDebateRecord(cwd, debateId) {
  const root = workspaceDebateRoot(cwd);
  if (!root || !debateId) return false;
  const safeId = sanitizeFileSegment(debateId);
  const debatesDir = path.join(root, 'debates');
  await Promise.all([
    rm(path.join(debatesDir, `${safeId}.json`), { force: true }),
    rm(path.join(debatesDir, `${safeId}.md`), { force: true }),
  ]);
  return true;
}

export async function deleteDebateRecordAcrossWorkspaces(cwds, debateId, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  if (!debateId) return false;
  const uniqueCwds = dedupeWorkspacePaths(cwds);
  await Promise.all([
    ...uniqueCwds.map(c => deleteDebateRecord(c, debateId).catch(() => false)),
    deleteConvergedDebateMirror(debateId, { globalDir }),
  ]);
  return true;
}

export async function listDebateRecords(cwd, limit = 15) {
  const root = workspaceDebateRoot(cwd);
  if (!root) return [];
  const debatesDir = path.join(root, 'debates');
  try {
    const rawNames = await readdir(debatesDir);
    const now = Date.now();
    const jsonNames = [];
    await Promise.all(rawNames.map(async (name) => {
      if (name.includes('.tmp-') || name.startsWith('.')) {
        if (name.includes('.tmp-')) {
          const fullTmp = path.join(debatesDir, name);
          const info = await stat(fullTmp).catch(() => null);
          if (info && now - info.mtimeMs > STALE_TMP_AGE_MS) {
            await rm(fullTmp, { force: true }).catch(() => {});
          }
        }
        return;
      }
      if (name.endsWith('.json')) {
        jsonNames.push(name);
      }
    }));

    const stats = await Promise.all(jsonNames.map(async (name) => {
      const full = path.join(debatesDir, name);
      const info = await stat(full).catch(() => null);
      return info ? { name, full, mtimeMs: info.mtimeMs, size: info.size } : null;
    }));
    const sorted = stats.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
    const loaded = await Promise.all(sorted.map(item => readJsonStatCached(item.full, null, item)));
    return loaded.filter(Boolean);
  } catch {
    return [];
  }
}

async function listConvergedDebateMirrors(sessionId = '', { limit = 20, globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const dirPath = path.join(globalDir, CONVERGED_DEBATES_DIR);
  try {
    const rawNames = await readdir(dirPath);
    const now = Date.now();
    const jsonNames = [];
    await Promise.all(rawNames.map(async (name) => {
      if (name.includes('.tmp-') || name.startsWith('.')) {
        if (name.includes('.tmp-')) {
          const fullTmp = path.join(dirPath, name);
          const info = await stat(fullTmp).catch(() => null);
          if (info && now - info.mtimeMs > STALE_TMP_AGE_MS) {
            await rm(fullTmp, { force: true }).catch(() => {});
          }
        }
        return;
      }
      if (name.endsWith('.json')) jsonNames.push(name);
    }));
    const stats = await Promise.all(jsonNames.map(async (name) => {
      const full = path.join(dirPath, name);
      const info = await stat(full).catch(() => null);
      return info ? { full, mtimeMs: info.mtimeMs, size: info.size } : null;
    }));
    const sorted = stats.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit * 2);
    const loaded = (await Promise.all(sorted.map(item => readJsonStatCached(item.full, null, item)))).filter(Boolean);
    return loaded.filter(rec => doesRecordInvolveSession(rec, sessionId)).slice(0, limit);
  } catch {
    return [];
  }
}

export async function listSessionDebateRecords(cwd, sessionId = '', { limit = 15, globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const [wsRecords, convergedMirrors] = await Promise.all([
    cwd ? listDebateRecords(cwd, limit) : [],
    sessionId ? listConvergedDebateMirrors(sessionId, { limit, globalDir }) : [],
  ]);
  const byId = new Map();
  for (const rec of [...wsRecords, ...convergedMirrors]) {
    if (!rec?.id) continue;
    const prev = byId.get(rec.id);
    if (!prev) {
      byId.set(rec.id, rec);
      continue;
    }
    const prevTs = Date.parse(prev.updatedAt || prev.createdAt || '') || 0;
    const nextTs = Date.parse(rec.updatedAt || rec.createdAt || '') || 0;
    if (nextTs >= prevTs) {
      byId.set(rec.id, rec);
    }
  }
  return [...byId.values()]
    .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0))
    .slice(0, limit);
}

const DEFAULT_IMMUTABLE_PATHS = Object.freeze([
  'tests/',
  'test/',
  '__tests__/',
  'eval.py',
  'evaluate.py',
  'metrics/',
  'splits/',
]);

const DEFAULT_LOCKED_INVARIANTS = Object.freeze([
  '禁止修改受保护的测试、评测文件，禁止硬编码伪造通过结果',
  '不要顺手修改无关模块、公共配置或未声明的实验参数',
  '按要求完整实现逻辑与边界处理，禁止用空函数或 TODO 敷衍糊弄',
]);

export function normalizeSupervisionContract(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const toList = (val) => {
    if (Array.isArray(val)) return val.map(v => String(v).trim()).filter(Boolean);
    if (typeof val === 'string') {
      return val.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
    }
    return [];
  };

  const hasExplicitImmutable = Object.prototype.hasOwnProperty.call(input, 'immutablePaths')
    && input.immutablePaths !== undefined
    && input.immutablePaths !== null;
  const hasExplicitInvariants = Object.prototype.hasOwnProperty.call(input, 'lockedInvariants')
    && input.lockedInvariants !== undefined
    && input.lockedInvariants !== null;

  const now = new Date().toISOString();
  return {
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : `contract_${Date.now()}`,
    sourceDebateId: typeof input.sourceDebateId === 'string' && input.sourceDebateId.trim() ? input.sourceDebateId.trim() : null,
    active: input.active !== false,
    objective: typeof input.objective === 'string' && input.objective.trim()
      ? input.objective.trim()
      : '按本轮目标完成修改，不碰保护文件，不乱改无关代码。',
    immutablePaths: hasExplicitImmutable ? toList(input.immutablePaths) : [...DEFAULT_IMMUTABLE_PATHS],
    allowedPaths: toList(input.allowedPaths ?? []),
    lockedInvariants: hasExplicitInvariants ? toList(input.lockedInvariants) : [...DEFAULT_LOCKED_INVARIANTS],
    falsificationRule: typeof input.falsificationRule === 'string' && input.falsificationRule.trim()
      ? input.falsificationRule.trim()
      : '连续 3 次重复报错或核心测试结果明显变差时停止盲目重试，带上日志和代码差异回群组复盘。',
    preservedRisks: toList(input.preservedRisks ?? []),
    createdAt: input.createdAt || now,
    updatedAt: now,
  };
}

export function formatContractMarkdown(contract) {
  const lines = [
    '# 监督规则（Supervision Rules）',
    '',
    `- **规则 ID**：\`${contract.id}\``,
    `- **来源研讨**：${contract.sourceDebateId ? `\`${contract.sourceDebateId}\`` : '独立督导创建'}`,
    `- **启用状态**：${contract.active ? '生效中' : '已暂停'}`,
    `- **更新时间**：${contract.updatedAt}`,
    '',
    '## 1. 本轮目标',
    '',
    contract.objective,
    '',
    '## 2. 禁止修改的保护路径（触碰即触发 CRITICAL 拦截）',
    '',
    ...(contract.immutablePaths.length > 0 ? contract.immutablePaths.map(p => `- \`${p}\``) : ['- (未限定)']),
    '',
    '## 3. 允许改动范围',
    '',
    ...(contract.allowedPaths.length > 0 ? contract.allowedPaths.map(p => `- \`${p}\``) : ['- 工作区内除保护路径外的模块']),
    '',
    '## 4. 具体要求与禁令',
    '',
    ...contract.lockedInvariants.map(item => `- ${item}`),
    '',
  ];

  if (contract.preservedRisks.length > 0) {
    lines.push('## 5. 群组研讨保留风险提示', '');
    for (const r of contract.preservedRisks) lines.push(`- ${r}`);
    lines.push('');
  }

  lines.push('## 6. 叫停与回群复盘条件', '', contract.falsificationRule, '');
  return `${lines.join('\n').trim()}\n`;
}

export async function saveActiveContract(cwd, rawContract) {
  const root = workspaceDebateRoot(cwd);
  if (!root) throw new Error('Workspace cwd is required to save supervision contract');
  const contract = normalizeSupervisionContract(rawContract);
  const contractsDir = path.join(root, 'contracts');
  const jsonPath = path.join(contractsDir, 'active-contract.json');
  const mdPath = path.join(contractsDir, 'active-contract.md');
  await Promise.all([
    writeAtomicJson(jsonPath, contract),
    writeAtomicText(mdPath, formatContractMarkdown(contract)),
  ]);
  return {
    contract,
    jsonPath,
    mdPath,
    relMdPath: '.agents/debate/contracts/active-contract.md',
  };
}

export async function readActiveContract(cwd) {
  const root = workspaceDebateRoot(cwd);
  if (!root) return null;
  const jsonPath = path.join(root, 'contracts', 'active-contract.json');
  const raw = await readJsonStatCached(jsonPath, null);
  return raw ? normalizeSupervisionContract(raw) : null;
}

async function readJsonlTailCached(filePath, limit) {
  const key = normalizeQueuePathKey(filePath);
  try {
    const info = await stat(filePath);
    const cached = jsonlTailCache.get(key);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.maxLimit >= limit) {
      return cached.items.slice(-limit);
    }
    const raw = await readFile(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const keepLimit = Math.max(limit, 100);
    const tailLines = lines.slice(-keepLimit);
    const parsed = [];
    for (const line of tailLines) {
      try {
        const obj = JSON.parse(line);
        if (obj) parsed.push(obj);
      } catch {
        // Ignore malformed tail lines.
      }
    }
    lruSet(jsonlTailCache, key, { mtimeMs: info.mtimeMs, size: info.size, maxLimit: keepLimit, items: parsed });
    return parsed.slice(-limit);
  } catch {
    jsonlTailCache.delete(key);
    return [];
  }
}

export async function appendAuditRecord(cwd, sessionId, audit) {
  const root = workspaceDebateRoot(cwd);
  if (!root) return null;
  const auditsDir = path.join(root, 'audits');
  const filePath = path.join(auditsDir, `${sanitizeFileSegment(sessionId)}.jsonl`);
  return enqueuePathWrite(filePath, async () => {
    await mkdir(auditsDir, { recursive: true });
    const entry = {
      id: audit.id || `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: audit.timestamp || new Date().toISOString(),
      ...audit,
    };
    await appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    invalidateStatCaches(filePath);
    return entry;
  });
}

export async function readAuditRecords(cwd, sessionId, limit = 30) {
  const root = workspaceDebateRoot(cwd);
  if (!root || !sessionId) return [];
  const filePath = path.join(root, 'audits', `${sanitizeFileSegment(sessionId)}.jsonl`);
  const tail = await readJsonlTailCached(filePath, limit);
  return [...tail].reverse();
}

export function formatLedgerMarkdown(entries = []) {
  const lines = [
    '# 测试与运行记录（Test & Run Log）',
    '',
    '| 时间 | 回合 | 本次改动摘要 | 测试 / 运行结果 | 督导结论 | 日志文件 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const row of entries) {
    const cell = v => String(v ?? '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| ${cell(row.timestamp?.slice(0, 19))} | ${cell(row.turn ?? '-')} | ${cell(row.hypothesisOrChange)} | ${cell(row.metrics)} | ${cell(row.verdict)} | ${cell(row.logRef)} |`);
  }
  return `${lines.join('\n')}\n`;
}

export async function readLedgerEntries(cwd, limit = 50) {
  const root = workspaceDebateRoot(cwd);
  if (!root) return [];
  const jsonlPath = path.join(root, 'ledger', 'experiments.jsonl');
  return readJsonlTailCached(jsonlPath, limit);
}

export async function appendLedgerEntry(cwd, entry) {
  const root = workspaceDebateRoot(cwd);
  if (!root) return null;
  const ledgerDir = path.join(root, 'ledger');
  const jsonlPath = path.join(ledgerDir, 'experiments.jsonl');
  const mdPath = path.join(ledgerDir, 'EXPERIMENTS.md');

  return enqueuePathWrite(jsonlPath, async () => {
    await mkdir(ledgerDir, { recursive: true });
    const record = {
      id: entry.id || `exp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      turn: entry.turn ?? null,
      hypothesisOrChange: String(entry.hypothesisOrChange || '未命名执行步').trim(),
      metrics: String(entry.metrics || '待验证').trim(),
      verdict: entry.verdict || 'PASS',
      logRef: String(entry.logRef || '-').trim(),
    };

    await appendFile(jsonlPath, `${JSON.stringify(record)}\n`, 'utf8');
    invalidateStatCaches(jsonlPath);
    const allEntries = await readLedgerEntries(cwd, 100);
    await writeAtomicText(mdPath, formatLedgerMarkdown(allEntries));
    return record;
  });
}

const PENDING_HANDOFFS_FILE = 'pending-handoffs.json';

function pendingFilePath(globalDir) {
  return path.join(globalDir || GLOBAL_DIR_DEFAULT, PENDING_HANDOFFS_FILE);
}

async function storePendingHandoffsCache(filePath, items) {
  const key = normalizeQueuePathKey(filePath);
  const info = await stat(filePath).catch(() => null);
  pendingHandoffsCacheByDir.set(key, {
    items,
    exists: Boolean(info),
    mtimeMs: info ? info.mtimeMs : 0,
    size: info ? info.size : 0,
  });
}

async function readPendingHandoffsFromDisk(filePath) {
  const info = await stat(filePath).catch(() => null);
  if (!info) {
    pendingHandoffsCacheByDir.set(normalizeQueuePathKey(filePath), {
      items: [],
      exists: false,
      mtimeMs: 0,
      size: 0,
    });
    return [];
  }
  const raw = await readJsonStatCached(filePath, { items: [] }, info);
  const items = Array.isArray(raw?.items)
    ? raw.items.filter(it => it && typeof it.targetSessionId === 'string')
    : [];
  pendingHandoffsCacheByDir.set(normalizeQueuePathKey(filePath), {
    items,
    exists: true,
    mtimeMs: info.mtimeMs,
    size: info.size,
  });
  return items;
}

/**
 * Fast stat-validated check for whether `pending-handoffs.json` has been observed to hold items
 * for `targetSessionId`. Invalidates stale in-memory cache if the file's `mtimeMs`/size/existence
 * changed externally on disk.
 */
export function mayHavePendingHandoffs(targetSessionId, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const sid = String(targetSessionId ?? '').trim();
  if (!sid) return false;
  const filePath = pendingFilePath(globalDir);
  const key = normalizeQueuePathKey(filePath);
  const cached = pendingHandoffsCacheByDir.get(key);
  if (!cached) return true;
  let info = null;
  try {
    info = statSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (cached.exists) {
        pendingHandoffsCacheByDir.delete(key);
        return true;
      }
      return false;
    }
    pendingHandoffsCacheByDir.delete(key);
    return true;
  }
  if (!cached.exists || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
    pendingHandoffsCacheByDir.delete(key);
    return true;
  }
  if (cached.items.length === 0) return false;
  return cached.items.some(it => it.targetSessionId === sid);
}

export async function readPendingHandoffs({ globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  return readPendingHandoffsFromDisk(pendingFilePath(globalDir));
}

export async function enqueuePendingHandoff(item, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  if (!item?.targetSessionId || !item?.prompt) return null;
  const filePath = pendingFilePath(globalDir);
  return enqueuePathWrite(filePath, async () => {
    const current = await readPendingHandoffsFromDisk(filePath);
    const entry = {
      id: item.id || `ph_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      targetSessionId: String(item.targetSessionId).trim(),
      debateId: String(item.debateId || '').trim(),
      topic: String(item.topic || '').trim(),
      workspaceLabel: String(item.workspaceLabel || '').trim(),
      sessionTitle: String(item.sessionTitle || '').trim(),
      summary: String(item.summary || '').trim(),
      prompt: String(item.prompt).trim(),
      createdAt: item.createdAt || new Date().toISOString(),
    };
    // Replace any older pending handoff from the same debate to the same session
    const filtered = current.filter(
      x => !(x.targetSessionId === entry.targetSessionId && x.debateId && x.debateId === entry.debateId),
    );
    const next = [...filtered, entry].slice(-80);
    await writeAtomicJsonDirect(filePath, { version: 1, items: next });
    await storePendingHandoffsCache(filePath, next);
    return entry;
  });
}

export async function removePendingHandoff({ id = '', targetSessionId = '', debateId = '' } = {}, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const filePath = pendingFilePath(globalDir);
  return enqueuePathWrite(filePath, async () => {
    const current = await readPendingHandoffsFromDisk(filePath);
    const next = current.filter((x) => {
      if (id && x.id === id) return false;
      if (targetSessionId && debateId && x.targetSessionId === targetSessionId && x.debateId === debateId) return false;
      if (targetSessionId && !debateId && !id && x.targetSessionId === targetSessionId) return false;
      return true;
    });
    if (next.length !== current.length) {
      await writeAtomicJsonDirect(filePath, { version: 1, items: next });
      await storePendingHandoffsCache(filePath, next);
      return true;
    }
    return false;
  });
}

export async function consumePendingHandoffsForSession(targetSessionId, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const sid = String(targetSessionId ?? '').trim();
  if (!sid) return [];
  const filePath = pendingFilePath(globalDir);
  return enqueuePathWrite(filePath, async () => {
    const current = await readPendingHandoffsFromDisk(filePath);
    const matched = current.filter(x => x.targetSessionId === sid);
    if (matched.length === 0) return [];
    const remaining = current.filter(x => x.targetSessionId !== sid);
    await writeAtomicJsonDirect(filePath, { version: 1, items: remaining });
    await storePendingHandoffsCache(filePath, remaining);
    return matched;
  });
}
