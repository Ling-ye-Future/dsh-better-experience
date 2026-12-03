export function extractFirstJsonObject(rawText = '') {
  const text = String(rawText ?? '').trim();
  if (!text) return null;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // Fall through to balanced brace scan.
    }
  }

  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractRoleMentions(text = '', validRoles = [], speakerRoleId = '') {
  const content = String(text ?? '');
  if (!content.includes('@')) return [];
  const found = [];

  for (const role of validRoles) {
    const compactName = role.name ? String(role.name).replace(/\s+/g, '') : '';
    const aliases = [role.id, role.badge, role.name, compactName].filter(Boolean);
    for (const alias of aliases) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`@${escaped}(?![a-zA-Z0-9_-])`, 'i');
      if (regex.test(content)) {
        if (role.id !== speakerRoleId && !found.includes(role.id)) {
          found.push(role.id);
        }
        break;
      }
    }
  }
  return found;
}

export function formatLocalClockTime(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function stripPatrolControlBlock(rawText = '') {
  const text = String(rawText ?? '');
  return text
    .replace(/\n*```(?:json)?\s*\{[\s\S]*$/i, '')
    .replace(/\n*```(?:j(?:s(?:o(?:n)?)?)?)?\s*$/i, '')
    .replace(/\n*\{\s*"(?:verdict|patrolVerdict|notifyMain|target|message)"[\s\S]*$/i, '')
    .trim();
}

export function parsePatrolAgentOutput(rawText = '') {
  if (!String(rawText ?? '').trim()) {
    return {
      cleanText: '本轮模型输出为空（瞬时异常），将在下一周期自动重试。',
      verdict: 'ERROR',
      isEmptyOutput: true,
      target: 'none',
      taskMessage: '',
      notifyMain: false,
      messageToMain: '',
      notifyGroup: false,
      messageToGroup: '',
    };
  }

  const parsed = extractFirstJsonObject(rawText);
  const rawVerdict = typeof parsed?.verdict === 'string'
    ? parsed.verdict.trim().toUpperCase()
    : (typeof parsed?.patrolVerdict === 'string' ? parsed.patrolVerdict.trim().toUpperCase() : '');
  const verdict = ['DONE', 'PROGRESSING', 'ANOMALY'].includes(rawVerdict)
    ? rawVerdict
    : (/\[\s*(?:VERDICT\s*:\s*)?DONE\s*\]/i.test(rawText)
      ? 'DONE'
      : /\[\s*(?:VERDICT\s*:\s*)?ANOMALY\s*\]/i.test(rawText)
        ? 'ANOMALY'
        : 'PROGRESSING');

  const rawTarget = typeof parsed?.target === 'string' ? parsed.target.trim().toLowerCase() : '';
  const genericMsg = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
  const explicitMainMsg = typeof parsed?.messageToMain === 'string' ? parsed.messageToMain.trim() : '';
  const explicitGroupMsg = typeof parsed?.messageToGroup === 'string' ? parsed.messageToGroup.trim() : '';

  let target = 'none';
  let taskMessage = '';
  if (rawTarget === 'group' || parsed?.notifyGroup === true || (!rawTarget && explicitGroupMsg)) {
    taskMessage = explicitGroupMsg || genericMsg;
    if (taskMessage) target = 'group';
  } else if (
    rawTarget === 'main'
    || parsed?.notifyMain === true
    || (parsed?.notifyMain === undefined && !rawTarget && (explicitMainMsg || genericMsg))
  ) {
    taskMessage = explicitMainMsg || genericMsg;
    if (taskMessage && rawTarget !== 'none' && parsed?.notifyMain !== false) {
      target = 'main';
    }
  }

  const notifyMain = target === 'main' && Boolean(taskMessage);
  const notifyGroup = target === 'group' && Boolean(taskMessage);
  const messageToMain = notifyMain ? taskMessage : '';
  const messageToGroup = notifyGroup ? taskMessage : '';

  let cleanText = stripPatrolControlBlock(rawText);
  if (!cleanText && typeof parsed?.report === 'string' && parsed.report.trim()) {
    cleanText = parsed.report.trim();
  }
  if (!cleanText && typeof parsed?.summary === 'string' && parsed.summary.trim()) {
    cleanText = parsed.summary.trim();
  }
  if (!cleanText) {
    cleanText = verdict === 'DONE'
      ? '核查完成：目标已全部达成。'
      : (taskMessage ? `下一步安排：${taskMessage}` : '已完成本轮检查，当前正常推进中。');
  }

  return {
    cleanText,
    verdict,
    isEmptyOutput: false,
    target,
    taskMessage,
    notifyMain,
    messageToMain,
    notifyGroup,
    messageToGroup,
  };
}

function normalizePatrolConfig(raw, prev = null) {
  if (!raw && !prev) return null;
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : {};
  const intervalMs = Number(src.intervalMs ?? base.intervalMs) || 0;
  const rawTrigger = src.trigger ?? base.trigger ?? 'timer';
  const trigger = rawTrigger === 'turn_end' ? 'turn_end' : 'timer';
  const rawChannel = src.targetChannel ?? base.targetChannel ?? 'main';
  const targetChannel = ['main', 'group', 'auto'].includes(rawChannel) ? rawChannel : 'main';
  const targetDebateId = typeof (src.targetDebateId ?? base.targetDebateId) === 'string'
    ? String(src.targetDebateId ?? base.targetDebateId).trim()
    : '';

  const parsedInterval = Math.floor(Number(src.intervalMinutes ?? base.intervalMinutes));
  const parsedMaxRuns = Math.floor(Number(src.maxRuns ?? base.maxRuns));

  return {
    enabled: Boolean(src.enabled ?? base.enabled ?? true),
    trigger,
    targetChannel,
    targetDebateId,
    intervalMinutes: parsedInterval >= 1 ? parsedInterval : 60,
    ...(intervalMs >= 50 ? { intervalMs } : {}),
    maxRuns: parsedMaxRuns >= 1 ? parsedMaxRuns : (trigger === 'turn_end' ? 10 : 15),
    runCount: Math.max(0, Number(src.runCount ?? base.runCount ?? 0)),
    lastVerdict: src.lastVerdict ?? base.lastVerdict ?? null,
    nextRunAt: trigger === 'turn_end'
      ? null
      : (src.nextRunAt !== undefined ? src.nextRunAt : (base.nextRunAt ?? null)),
  };
}

export { stripPatrolControlBlock, normalizePatrolConfig };
