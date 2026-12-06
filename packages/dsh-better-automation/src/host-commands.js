

export function registerHostCommands(ctx, {
  getCfg,
  debateEngine,
  supervisorEngine,
  resolveSessionCwd,
  handoffDebateToSession,
}) {
  ctx.inject(['commands'], (cmdScope) => {
    const disposers = [];
    const reg = (def) => {
      const off = cmdScope.commands.register(def);
      if (typeof off === 'function') disposers.push(off);
    };

    reg({
      name: 'debate',
      description: '启动多 Agent 防误导群组探讨，或执行 handoff / reopen 闭环操作',
      input: { hint: '<议题 | handoff | reopen [说明] | status>' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableDebate) {
          return { kind: 'error', text: '群组探讨功能已在插件设置中关闭。' };
        }
        const sessionId = agent?.session?.header?.id;
        const cwd = agent?.session?.header?.cwd || (await resolveSessionCwd(sessionId));
        const input = String(rawInput ?? '').trim();

        if (!input || input === 'status') {
          const cur = await debateEngine.getSessionDebateSnapshot(cwd, sessionId);
          if (!cur) return { kind: 'success', text: '当前工作区尚无群组探讨记录。用法：/debate <架构方案评审、故障会诊或研究议题>' };
          return {
            kind: 'success',
            text: `当前探讨 [${cur.id}] 状态: ${cur.phase}（已交锋 ${cur.turnCount}/${cur.maxTurns} 步）— 议题：${cur.topic}`,
          };
        }

        if (input === 'handoff' || input.startsWith('handoff ')) {
          await handoffDebateToSession({ sessionId, cwd });
          return {
            kind: 'success',
            text: '已将群聊核心结论发送至主会话执行。',
          };
        }

        if (input === 'reopen' || input.startsWith('reopen ')) {
          const note = input.slice('reopen'.length).trim();
          const bundle = await supervisorEngine.collectEmpiricalFeedbackBundle(sessionId, cwd);
          const reopened = await debateEngine.reopenWithEmpiricalResult({
            cwd,
            sessionId,
            userNote: note,
            ...bundle,
          });
          reopened.completion?.catch?.(() => {});
          return {
            kind: 'success',
            text: `已携带最新代码改动、测试记录与运行日志拉回群组 [${reopened.debateId}] 启动二轮会诊（请在右侧“更好的自动化”面板查看实时流）。`,
          };
        }

        const started = await debateEngine.startDebate({
          sessionId,
          cwd,
          topic: input,
        });
        started.completion?.catch?.(() => {});
        return {
          kind: 'success',
          text: `已启动四重防误导群组探讨 [${started.debateId}]（阶段一：物理盲审独立立论中… 请在右侧“群聊与督导”面板实时查看与插话）。`,
        };
      },
    });

    reg({
      name: 'supervise',
      description: '开启/关闭独立 Agent 执行督导，或立即检查代码改动与保护规则',
      input: { hint: '[on | off | audit | <自定义本轮目标>]' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableSupervisor) {
          return { kind: 'error', text: '执行督导功能已在插件设置中关闭。' };
        }
        const sessionId = agent?.session?.header?.id;
        const cwd = agent?.session?.header?.cwd || (await resolveSessionCwd(sessionId));
        const arg = String(rawInput ?? '').trim();
        const lower = arg.toLowerCase();

        if (lower === 'off') {
          await supervisorEngine.setSupervisionActive(sessionId, false, { cwd });
          return { kind: 'success', text: '已关闭当前会话的独立执行督导。' };
        }

        if (lower === 'audit') {
          if (!supervisorEngine.isSessionSupervised(sessionId)) {
            await supervisorEngine.setSupervisionActive(sessionId, true, { cwd });
          }
          const audit = await supervisorEngine.auditNow(sessionId, { cwd, trigger: 'slash-audit' });
          return {
            kind: 'success',
            text: `督导巡检完成 [${audit.verdict}]：${audit.summary}`,
          };
        }

        const contractPatch = arg && lower !== 'on'
          ? { objective: arg }
          : undefined;
        const { contract } = await supervisorEngine.setSupervisionActive(sessionId, true, {
          cwd,
          contractPatch,
        });
        return {
          kind: 'success',
          text: `独立执行督导已开启（本轮目标：${contract?.objective || '默认监督规则'}）。使用 /supervise audit 可立即巡检，/supervise off 关闭。`,
        };
      },
    });

    if (typeof cmdScope.effect === 'function') {
      cmdScope.effect(() => () => {
        for (const fn of disposers) fn();
      }, 'dsh-agents-debate: slash commands');
    }
  });
}
