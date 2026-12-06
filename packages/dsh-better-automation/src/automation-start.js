import { createHash } from 'node:crypto';
import { CHECKPOINT_KIND } from './checkpoint.js';

const KINDS = ['bot', 'patrol'];
// Node timers have a signed 32-bit delay; larger delays otherwise fire early.
const MAX_INTERVAL = Math.floor(2_147_483_647 / 60_000);
const MAX_GOAL = 16_000;

function positiveInt(value, fallback, label, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(label + ' must be an integer 1–' + max);
  return value;
}

export function automationStartInput(input) {
  const { kind, goal, maxRuns, intervalMinutes, runImmediately } = input ?? {};
  if (!KINDS.includes(kind)) throw new Error('kind must be bot or patrol');
  if (typeof goal !== 'string' || !goal.trim() || goal.length > MAX_GOAL) throw new Error('Provide a non-empty automation goal (at most ' + MAX_GOAL + ' characters)');
  if (kind === 'bot' && intervalMinutes !== undefined) throw new Error('intervalMinutes only applies to timed patrol');
  if (runImmediately !== undefined && typeof runImmediately !== 'boolean') throw new Error('runImmediately must be a boolean');
  return { kind, goal: goal.trim(), maxRuns: positiveInt(maxRuns, kind === 'bot' ? 10 : 15, 'maxRuns'),
    runImmediately: runImmediately ?? true,
    ...(kind === 'patrol' ? { intervalMinutes: positiveInt(intervalMinutes, 60, 'intervalMinutes', MAX_INTERVAL) } : {}) };
}

export function startAutomation(startDebate, { sessionId, cwd, input, seat, targetChannel, targetDebateId, automationStartId }) {
  if (!sessionId || !cwd) throw new Error('The current session workspace is unavailable');
  const options = automationStartInput(input);
  const isBot = options.kind === 'bot';
  return startDebate({ sessionId, cwd, automationStartId, mode: 'tasks', maxTurns: 1,
    agentTasks: [{ name: seat?.name || (isBot ? '推进助手' : '巡检助手'),
      avatar: seat?.avatar || (isBot ? 'Bot' : 'P'), task: options.goal, route: seat?.route }],
    patrol: { enabled: true, trigger: isBot ? 'turn_end' : 'timer', maxRuns: options.maxRuns,
      ...(isBot ? { targetChannel, targetDebateId } : { intervalMinutes: options.intervalMinutes }) },
    runImmediately: options.runImmediately,
  });
}

// The tool is not itself a consent surface. Require a direct, unquoted request
// in the latest admitted human message of the executing turn, not a referenced
// document, old instruction, model output, schedule, or the bot's own delivery.
function explicitStartKind(events, kind) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type === 'turn/start' || ev.type === 'turn/end') return false;
    if (ev.type !== 'user/message' || ev.surfaceOp !== 'append') continue;
    const { source, content } = ev.data;
    if (source?.kind !== 'user' || source[CHECKPOINT_KIND]) return false;
    const text = content?.filter(block => block.type === 'text').map(block => block.text).join(' ').trim() ?? '';
    if (!text || /(?:不要启动|别启动|不启动|无需启动|不用启动|暂不启动|不执行|\b(?:don't|do not|never)\s+(?:start|launch|enable)\b)/iu.test(text)) return false;
    const verb = kind === 'bot'
      ? /^(?:(?:请|帮我|为我|现在|立即|给我|麻烦你|在当前会话)\s*)*(?:(?:启动|开启|启用|打开|拉起)\s*(?:(?:当前会话的|一个|这个|一下)\s*)*(?:自动推进\s*(?:Bot)?|Bot)|(?:please\s+)?(?:start|launch|enable)\s+(?:(?:the|an?|auto[- ]advance)\s+)*bot\b)/iu
      : /^(?:(?:请|帮我|为我|现在|立即|给我|麻烦你|在当前会话)\s*)*(?:(?:启动|开启|启用|打开|拉起|设置|创建)\s*(?:(?:当前会话的|一个|这个|一下)\s*)*(?:定时巡检|巡检)|(?:please\s+)?(?:start|launch|enable|set up)\s+(?:(?:the|an?|scheduled|timed)\s+)*patrol\b)/iu;
    return !/^[^，。,.\n]{0,48}(?:是否|能否|怎么|如何|[？?])/u.test(text) && verb.test(text);
  }
  return false;
}

const str = { type: 'string' };
const bool = { type: 'boolean' };
const int = { type: 'integer', minimum: 1 };
const kindSchema = { ...str, enum: KINDS };
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
export function makeAutomationStartTool({ start, enabled, planning }) {
  const eligible = (session) => Boolean(session?.header?.id && session.header.cwd && session.header.origin !== 'subagent');
  const pending = new Map();
  return {
    options: { when: ({ agent }) => enabled() && eligible(agent?.session) && !planning(agent.session) },
    definition: {
      name: 'automation_start',
      description: 'Start Bot or timed patrol in this main session only, after a direct user request (e.g. 启动自动推进 Bot or 开启定时巡检). Do not use for suggestions or during plan review.',
      parameters: object({ kind: kindSchema, goal: { ...str, minLength: 1, maxLength: MAX_GOAL },
        maxRuns: int, runImmediately: bool, intervalMinutes: { ...int, maximum: MAX_INTERVAL } }, ['kind', 'goal']),
      output: {
        schema: object({ debateId: str, kind: kindSchema, status: { ...str, enum: ['running', 'armed', 'stopped'] },
          goal: str, maxRuns: int, runImmediately: bool, intervalMinutes: int },
        ['debateId', 'kind', 'status', 'goal', 'maxRuns', 'runImmediately']),
        render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (!eligible(session)) throw new Error('Automation can only be started in the current main session');
        if (!enabled()) throw new Error('Automation is disabled');
        if (planning(session)) throw new Error('Automation cannot be started in plan mode');
        exec.signal?.throwIfAborted();
        const options = automationStartInput(args);
        if (!explicitStartKind(session.snapshotEvents?.() ?? [], options.kind)) {
          throw new Error('Ask the user for a direct start request such as “启动自动推进 Bot” or “开启定时巡检”.');
        }
        if (typeof exec.callId !== 'string' || !exec.callId) throw new Error('Host tool call identity is unavailable');
        const automationStartId = 'debate_auto_' + createHash('sha256')
          .update(JSON.stringify([session.header.id, exec.callId])).digest('hex').slice(0, 40);
        let started = pending.get(automationStartId);
        if (!started) {
          started = Promise.resolve(start({ sessionId: session.header.id, cwd: session.header.cwd,
            input: options, automationStartId }));
          pending.set(automationStartId, started);
        }
        try {
          const { debateId, record, completion } = await started;
          completion?.catch?.(() => {});
          const patrol = record.patrol;
          const isBot = patrol.trigger === 'turn_end';
          return { debateId, kind: isBot ? 'bot' : 'patrol',
            status: !patrol.enabled ? 'stopped' : record.phase === 'free_debate' ? 'running' : 'armed',
            goal: record.participants[0].task, maxRuns: patrol.maxRuns, runImmediately: record.runImmediately,
            ...(!isBot ? { intervalMinutes: patrol.intervalMinutes } : {}) };
        } finally {
          if (pending.get(automationStartId) === started) pending.delete(automationStartId);
        }
      },
    },
  };
}
