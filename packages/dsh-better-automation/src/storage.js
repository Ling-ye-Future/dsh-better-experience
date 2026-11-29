import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const GLOBAL_DIR_DEFAULT = path.join(os.homedir(), '.dsh', 'agents-debate');
const WORKSPACE_REL_ROOT = path.join('.agents', 'debate');
const STALE_TMP_AGE_MS = 60_000;
const writeQueuesByPath = new Map();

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

export async function writeAtomicText(filePath, content) {
  return enqueuePathWrite(filePath, async () => {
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
  });
}

export async function writeAtomicJson(filePath, value) {
  await writeAtomicText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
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
  const parsed = await readJsonSafe(path.join(globalDir, 'settings.json'), {});
  return normalizeGlobalSettings(parsed, defaultStepAuditInterval);
}

export async function saveGlobalSettings(patch = {}, { globalDir = GLOBAL_DIR_DEFAULT, defaultStepAuditInterval } = {}) {
  const settingsPath = path.join(globalDir, 'settings.json');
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
  await writeAtomicJson(settingsPath, merged);
  return withEffectiveInterval(merged, defaultStepAuditInterval);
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
      lines.push(`- **${p.name}** (\`@${p.id}\`)：${p.task || p.description || '-'}`);
    }
    lines.push('');
  }

  if (Array.isArray(record.blindEntries) && record.blindEntries.length > 0) {
    lines.push('## 一、首轮物理盲审独立立论（互不可见）', '');
    for (const item of record.blindEntries) {
      const routeLabel = item.modelRoute ? `${item.modelRoute.provider}/${item.modelRoute.model}` : 'default';
      lines.push(`### [${item.roleBadge || item.roleId}] ${item.roleName} (\`${routeLabel}\`)`, '');
      if (Array.isArray(item.evidence) && item.evidence.length > 0) {
        lines.push(`> 只读取证：${item.evidence.map(e => `\`${e.summary}\``).join(' · ')}`, '');
      }
      lines.push(item.text || '(无内容)', '');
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

export async function saveDebateRecord(cwd, record) {
  const root = workspaceDebateRoot(cwd);
  if (!root) throw new Error('Workspace cwd is required to save debate record');
  const debatesDir = path.join(root, 'debates');
  const safeId = sanitizeFileSegment(record.id);
  const jsonPath = path.join(debatesDir, `${safeId}.json`);
  const mdPath = path.join(debatesDir, `${safeId}.md`);
  await Promise.all([
    writeAtomicJson(jsonPath, record),
    writeAtomicText(mdPath, formatDebateMarkdown(record)),
  ]);
  return {
    jsonPath,
    mdPath,
    relMdPath: path.posix.join('.agents/debate/debates', `${safeId}.md`),
  };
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
      return info ? { name, full, mtimeMs: info.mtimeMs } : null;
    }));
    const sorted = stats.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
    const loaded = await Promise.all(sorted.map(item => readJsonSafe(item.full, null)));
    return loaded.filter(Boolean);
  } catch {
    return [];
  }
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
  '严禁篡改受保护的测试套件、评测脚本或硬编码伪造通过结果',
  '严格控制变更边界：未经声明不得混改无关模块、公共配置或控制变量',
  '关键接口契约、边界逻辑或核心公式须与约定严格对齐，禁止用桩代码/TODO 糊弄',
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
      : '按既定方案推进实施，保持验证口径一致且改动边界受控。',
    immutablePaths: hasExplicitImmutable ? toList(input.immutablePaths) : [...DEFAULT_IMMUTABLE_PATHS],
    allowedPaths: toList(input.allowedPaths ?? []),
    lockedInvariants: hasExplicitInvariants ? toList(input.lockedInvariants) : [...DEFAULT_LOCKED_INVARIANTS],
    falsificationRule: typeof input.falsificationRule === 'string' && input.falsificationRule.trim()
      ? input.falsificationRule.trim()
      : '连续 3 次无新假设重复报错或核心验证结果显著劣化时停止盲改，携带日志与 Diff 回流群组复盘。',
    preservedRisks: toList(input.preservedRisks ?? []),
    createdAt: input.createdAt || now,
    updatedAt: now,
  };
}

export function formatContractMarkdown(contract) {
  const lines = [
    '# 执行监督契约（Supervision Contract）',
    '',
    `- **契约 ID**：\`${contract.id}\``,
    `- **来源研讨**：${contract.sourceDebateId ? `\`${contract.sourceDebateId}\`` : '独立督导创建'}`,
    `- **启用状态**：${contract.active ? '生效中' : '已暂停'}`,
    `- **更新时间**：${contract.updatedAt}`,
    '',
    '## 1. 核心执行目标',
    '',
    contract.objective,
    '',
    '## 2. 不可变保护路径（触碰即触发 CRITICAL 拦截）',
    '',
    ...(contract.immutablePaths.length > 0 ? contract.immutablePaths.map(p => `- \`${p}\``) : ['- (未限定)']),
    '',
    '## 3. 允许改动范围',
    '',
    ...(contract.allowedPaths.length > 0 ? contract.allowedPaths.map(p => `- \`${p}\``) : ['- 工作区内除不可变保护路径外的受控模块']),
    '',
    '## 4. 约束条件与硬红线（Invariants）',
    '',
    ...contract.lockedInvariants.map(item => `- ${item}`),
    '',
  ];

  if (contract.preservedRisks.length > 0) {
    lines.push('## 5. 群组研讨保留风险提示', '');
    for (const r of contract.preservedRisks) lines.push(`- ${r}`);
    lines.push('');
  }

  lines.push('## 6. 止损与回流条件', '', contract.falsificationRule, '');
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
  const raw = await readJsonSafe(jsonPath, null);
  return raw ? normalizeSupervisionContract(raw) : null;
}

export async function appendAuditRecord(cwd, sessionId, audit) {
  const root = workspaceDebateRoot(cwd);
  if (!root) return null;
  const auditsDir = path.join(root, 'audits');
  await mkdir(auditsDir, { recursive: true });
  const filePath = path.join(auditsDir, `${sanitizeFileSegment(sessionId)}.jsonl`);
  const entry = {
    id: audit.id || `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: audit.timestamp || new Date().toISOString(),
    ...audit,
  };
  await appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

export async function readAuditRecords(cwd, sessionId, limit = 30) {
  const root = workspaceDebateRoot(cwd);
  if (!root || !sessionId) return [];
  const filePath = path.join(root, 'audits', `${sanitizeFileSegment(sessionId)}.jsonl`);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
    return parsed.slice(-limit).reverse();
  } catch {
    return [];
  }
}

export function formatLedgerMarkdown(entries = []) {
  const lines = [
    '# 执行与验证台账（Verification Ledger）',
    '',
    '| 时间 | 回合 | 变更摘要 / 假设 | 验证结果 / 指标 | 督导结论 | 证据 / 日志 |',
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
  try {
    const raw = await readFile(jsonlPath, 'utf8');
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean)
      .slice(-limit);
  } catch {
    return [];
  }
}

export async function appendLedgerEntry(cwd, entry) {
  const root = workspaceDebateRoot(cwd);
  if (!root) return null;
  const ledgerDir = path.join(root, 'ledger');
  await mkdir(ledgerDir, { recursive: true });
  const jsonlPath = path.join(ledgerDir, 'experiments.jsonl');
  const mdPath = path.join(ledgerDir, 'EXPERIMENTS.md');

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
  const allEntries = await readLedgerEntries(cwd, 100);
  await writeAtomicText(mdPath, formatLedgerMarkdown(allEntries));
  return record;
}
