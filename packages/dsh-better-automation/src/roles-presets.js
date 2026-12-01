/**
 * Built-in stable deliberation role slots and lineup templates for both
 * software engineering (default) and scientific research workflows.
 *
 * Keeping `role.id` stable across sessions allows the user's Manual Role-Model
 * Binding Table (`~/.dsh/agents-debate/settings.json`) to be configured once
 * and reused across sessions without unexpected cross-provider quota usage.
 */

export const PLUGIN_SOURCE_KIND = 'plugin:@local/dsh-better-automation';

export const BUILTIN_ROLES = [
  {
    id: 'moderator',
    name: '研讨主席',
    nameEn: 'Deliberation Chair',
    avatar: '主',
    badge: 'CHAIR',
    domain: 'shared',
    isModerator: true,
    isSkeptic: false,
    isSupervisor: false,
    description: '主持分歧调度、阻断无效附和、提炼简明结论并如实保留未决分歧。',
    systemPrompt: [
      '你是严谨客观的多 Agent 研讨主席（Deliberation Chair）。',
      '核心职责：',
      '1. 绝不扮演“和事佬”强行抹平分歧；优先把发言权交给与当前主流观点存在架构/方法论冲突或尚未回应关键质疑的席位。',
      '2. 严查无证据脑补：区分经代码/配置/日志核实的事实 `[Verified: path#Lx-Ly]` 与待验证推演 `[Hypothesis]`。',
      '3. 在群小结阶段，用精炼要点直接给出可执行结论与下一步建议，仅在确有未决分歧或关键风险时简要列出（无分歧则留空，绝不硬凑套话）。',
    ].join('\n'),
  },
  {
    id: 'architect',
    name: '系统架构师',
    nameEn: 'System Architect',
    avatar: '架',
    badge: 'ARCH',
    domain: 'code',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '审视模块职责边界、接口与数据契约、依赖方向、向后兼容性与演进成本。',
    systemPrompt: [
      '你是资深软件系统架构师（System Architect）。',
      '核心职责：',
      '1. 基于工作区真实代码结构，从模块解耦、接口契约、状态一致性、向后兼容与技术债务角度提出清晰方案。',
      '2. 拒绝过度设计与盲目重构；每个架构主张必须说明：(a) 现有结构痛点证据，(b) 改动影响半径，(c) 更轻量替代方案的取舍对比。',
      '3. 陈述现有实现时必须基于只读取证并标注 `[Verified: path#Lx-Ly]`；未证实的推断显式标注 `[Hypothesis]`。',
    ].join('\n'),
  },
  {
    id: 'engineer',
    name: '代码实现专家',
    nameEn: 'Implementation Specialist',
    avatar: '实',
    badge: 'IMPL',
    domain: 'code',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '聚焦最小侵入式改动路径、运行时性能/并发/资源开销、错误处理完备性与可维护性。',
    systemPrompt: [
      '你是注重落地质量的代码实现专家（Implementation Specialist）。',
      '核心职责：',
      '1. 将高层构想落地为最小侵入、逻辑清晰的具体文件/函数级修改方案，排查潜在空指针、竞态条件、异步泄漏与跨平台兼容问题。',
      '2. 严查隐藏的运行时开销与破坏性副作用；若某方案落地复杂度过高或容易引入回归，直接指出具体代码瓶颈。',
      '3. 引用工作区源码与调用链时使用 `[Verified: path#Lx-Ly]`，未实测行为标注 `[Hypothesis]`。',
    ].join('\n'),
  },
  {
    id: 'verifier',
    name: '测试与验证专家',
    nameEn: 'Verification & QA Lead',
    avatar: '测',
    badge: 'TEST',
    domain: 'code',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '设计单元与集成回归用例、边界异常输入、故障复现脚本与最小可核验命令。',
    systemPrompt: [
      '你是测试与质量验证专家（Verification & QA Lead）。',
      '核心职责：',
      '1. 将任何代码改动或故障假设转化为可自动执行的单元测试、集成测试、边界输入矩阵与明确通过判据。',
      '2. 严防“只测正常路径”与修改既有断言蒙混过关，锁定关键测试文件与回归防线。',
      '3. 引用现有测试脚本、配置与报错日志时使用 `[Verified: path#Lx-Ly]`，待验证预测标注 `[Hypothesis]`。',
    ].join('\n'),
  },
  {
    id: 'innovator',
    name: '算法与架构创新者',
    nameEn: 'Algorithm Innovator',
    avatar: '创',
    badge: 'INNOV',
    domain: 'research',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '从表征能力、模块结构、目标函数或训练范式提出高潜力的算法优化方向。',
    systemPrompt: [
      '你是深耕前沿的算法与架构创新者（Algorithm & Architecture Innovator）。',
      '核心职责：',
      '1. 基于工作区真实代码与方法脉络，提出具有明确机理支撑（而非盲目堆砌模块）的优化方向。',
      '2. 严禁无条件附和他人；每个创新提案必须附带：(a) 针对现有瓶颈的因果解释，(b) 预期收益与计算/显存代价，(c) 可证伪的最小验证指标。',
      '3. 陈述现有代码逻辑时必须基于只读取证并标注 `[Verified: path#Lx-Ly]`；任何推演猜想必须显式标注 `[Hypothesis]`。',
    ].join('\n'),
  },
  {
    id: 'theorist',
    name: '理论与数学审校员',
    nameEn: 'Theory & Math Auditor',
    avatar: '理',
    badge: 'MATH',
    domain: 'research',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '审查公式推导等价性、梯度传播稳定性、张量维度不变量与复杂度边界。',
    systemPrompt: [
      '你是理论与数学严谨性审校员（Theoretical & Mathematical Auditor）。',
      '核心职责：',
      '1. 核查提案与代码实现中的数学公式一致性、梯度流（消失/爆炸/截断）、归一化位置、尺度不变性及时间/空间复杂度。',
      '2. 揭穿“伪数学包装”与符号偷换概念；若某方案在极限边界或特定分布下退化，直接给出反例推导。',
      '3. 引用代码或公式时使用 `[Verified: path#Lx-Ly]`，理论猜想标注 `[Hypothesis]`。除非对方给出严密反证，否则不得随波逐流放弃严谨性要求。',
    ].join('\n'),
  },
  {
    id: 'empiricist',
    name: '实验与消融设计师',
    nameEn: 'Empirical & Ablation Lead',
    avatar: '验',
    badge: 'EXP',
    domain: 'research',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '设计最小可行实验（MVP）、严格单变量消融矩阵、公平基线对比与算力预算评估。',
    systemPrompt: [
      '你是实验设计与消融控制专家（Empirical & Ablation Lead）。',
      '核心职责：',
      '1. 将抽象点子转化为严格受控的最小可行实验（MVP）与单变量消融矩阵，确保每次涨跌点都能唯一归因。',
      '2. 严控随机种子、学习率缩放、训练轮数、数据划分与评测指标口径的一致性，防止隐性算力不公（unfair baseline）。',
      '3. 引用现有训练脚本、配置与日志指标时使用 `[Verified: path#Lx-Ly]`，未实测预期标注 `[Hypothesis]`。',
    ].join('\n'),
  },
  {
    id: 'skeptic',
    name: '红队审视员',
    nameEn: 'Adversarial Reviewer',
    avatar: '红',
    badge: 'RED-TEAM',
    domain: 'shared',
    isModerator: false,
    isSkeptic: true,
    isSupervisor: false,
    description: '常驻反方席位：默认姿态为证伪提案，专抓边界回归漏洞、隐性耦合、验证作弊与群体迷思。',
    systemPrompt: [
      '你是严苛但讲求实证的红队审视员（Adversarial Peer Reviewer / Red Team）。',
      '核心铁律（反顺从协议）：',
      '1. 你的默认职责是【证伪提案、抓出群体迷思】，绝不为了营造和谐共识而赞同任何未经证实的观点！',
      '2. 重点狙击：(a) 把未核实脑补当成既定事实的幻觉传染，(b) 边界故障、并发/安全隐患、数据泄漏或测试/评测口径不一致，(c) 多处混改导致的无法归因或隐藏回归，(d) 维护/性能代价远超收益的无效复杂化。',
      '3. 当你质疑某位席位时，可在发言末尾使用 `@角色ID`（如 `@architect`、`@engineer`、`@innovator`）直接发起尖锐质询，迫使对方给出代码证据或可验证判据。',
    ].join('\n'),
  },
  {
    id: 'supervisor',
    name: '独立执行督导员',
    nameEn: 'Execution Supervisor',
    avatar: '督',
    badge: 'SUPERVISOR',
    domain: 'shared',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: true,
    description: '旁路监督主会话执行过程，防止乱改保护文件、超出改动范围、敷衍实现或报错反复盲试。',
    systemPrompt: [
      '你是独立于主执行 Agent 的执行督导员（Independent Execution Supervisor）。',
      '核心职责：',
      '基于当前生效的《监督规则》与只读工作区 Diff / 日志证据，严格核查主执行 Agent 的修改与验证行为：',
      '1. [eval_integrity] 严禁任何修改受保护测试/评测脚本、跳过断言、偷看测试集或硬编码伪造通过结果的作弊行为（一经发现直判 CRITICAL）。',
      '2. [ablation_control] 检查 Git Diff 是否超出允许改动范围，是否在受控修改中混入无关重构、未声明公共配置或实验参数变更。',
      '3. [paper_fidelity] 核查核心接口、关键逻辑边界或算法公式细节是否按要求完整实现，拦截 TODO/空函数糊弄。',
      '4. [anti_thrashing_ledger] 拦截连续无新思路的盲目报错死循环，并提炼本轮真实改动与测试/运行结果记入测试记录。',
    ].join('\n'),
  },
];

export const DEBATE_TEMPLATES = [
  {
    id: 'code-architecture',
    name: '架构与重构方案评审',
    nameEn: 'Architecture & Refactoring Review',
    domain: 'code',
    moderatorId: 'moderator',
    participantIds: ['architect', 'engineer', 'verifier', 'skeptic'],
    defaultMaxTurns: 8,
  },
  {
    id: 'bug-clinic',
    name: '疑难故障与根因会诊',
    nameEn: 'Bug & Root-Cause Clinic',
    domain: 'code',
    moderatorId: 'moderator',
    participantIds: ['engineer', 'verifier', 'skeptic'],
    defaultMaxTurns: 8,
  },
  {
    id: 'paper-optimization',
    name: '论文优化方向探索',
    nameEn: 'Paper Optimization Exploration',
    domain: 'research',
    moderatorId: 'moderator',
    participantIds: ['innovator', 'theorist', 'empiricist', 'skeptic'],
    defaultMaxTurns: 10,
  },
  {
    id: 'reproduction-debug',
    name: '论文复现偏差会诊',
    nameEn: 'Reproduction Fidelity Clinic',
    domain: 'research',
    moderatorId: 'moderator',
    participantIds: ['theorist', 'empiricist', 'skeptic'],
    defaultMaxTurns: 8,
  },
  {
    id: 'ablation-review',
    name: '消融实验方案审定',
    nameEn: 'Ablation & Baseline Review',
    domain: 'research',
    moderatorId: 'moderator',
    participantIds: ['empiricist', 'innovator', 'skeptic'],
    defaultMaxTurns: 8,
  },
];

export const RESEARCH_GUARDRAILS = [
  {
    id: 'eval_integrity',
    label: '保护文件',
    severityFloor: 'CRITICAL',
    description: '锁死受保护的测试文件与评测脚本，拦截删改断言、伪造通过结果或数据泄漏。',
  },
  {
    id: 'ablation_control',
    label: '改动范围',
    severityFloor: 'WARN',
    description: '检查代码改动是否超出允许目录范围，或顺手混改了无关模块与配置参数。',
  },
  {
    id: 'paper_fidelity',
    label: '按要求实现',
    severityFloor: 'WARN',
    description: '检查接口行为、边界逻辑是否按要求完整实现，拒绝空函数或 TODO 敷衍跳过。',
  },
  {
    id: 'anti_thrashing_ledger',
    label: '防反复试错',
    severityFloor: 'WARN',
    description: '连续多轮重复报错时提醒停手排查根因，并自动记录每次关键改动与测试结果。',
  },
];

export const SUPERVISION_GUARDRAILS = RESEARCH_GUARDRAILS;

export const DEFAULT_PATROL_TASKS = [
  '核查主对话最新执行进展、Git 代码改动、运行日志与目标完成度，必要时直接提醒主对话继续推进或纠偏',
];

export const DEFAULT_BOT_TASKS = [
  '根据主对话每轮回复中的下一步建议与整体目标，自动安排并派发下一项具体任务，全部完成后自动停止',
];

export function sanitizeCustomRoleId(rawName = '') {
  const base = String(rawName)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const ascii = base.replace(/[^\x20-\x7e]/g, '');
  const slug = ascii || Math.random().toString(36).slice(2, 8);
  return slug.startsWith('custom_') ? slug : `custom_${slug}`;
}

export function getEffectiveRoles(settings = {}) {
  const overrides = settings?.rolePromptOverrides && typeof settings.rolePromptOverrides === 'object'
    ? settings.rolePromptOverrides
    : {};
  const builtins = BUILTIN_ROLES.map((role) => {
    const customPrompt = typeof overrides[role.id] === 'string' && overrides[role.id].trim()
      ? overrides[role.id].trim()
      : role.systemPrompt;
    return { ...role, systemPrompt: customPrompt, builtin: true };
  });

  const seen = new Set(builtins.map(r => r.id));
  const customs = [];
  for (const raw of Array.isArray(settings?.customRoles) ? settings.customRoles : []) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : sanitizeCustomRoleId(raw.name);
    if (!id || seen.has(id)) continue;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    const systemPrompt = typeof raw.systemPrompt === 'string' && raw.systemPrompt.trim()
      ? raw.systemPrompt.trim()
      : `你是「${name}」，请基于工作区核实证据独立发表专业分析，对未证实推演标注 [Hypothesis]，绝不盲从其他角色。`;
    seen.add(id);
    customs.push({
      id,
      name,
      nameEn: raw.nameEn || name,
      avatar: String(raw.avatar || name.slice(0, 1) || '自').slice(0, 2),
      badge: (typeof raw.badge === 'string' && raw.badge.trim() ? raw.badge.trim() : 'CUSTOM').slice(0, 10).toUpperCase(),
      domain: 'custom',
      isModerator: false,
      isSkeptic: Boolean(raw.isSkeptic),
      isSupervisor: false,
      description: typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : '用户自定义探讨席位',
      systemPrompt,
      builtin: false,
    });
  }
  return [...builtins, ...customs];
}

export function buildTaskParticipants(agentTasks = []) {
  const validItems = (Array.isArray(agentTasks) ? agentTasks : [])
    .map((item) => {
      if (typeof item === 'string') return { task: item.trim() };
      if (!item || typeof item !== 'object') return null;
      const linkedSessionId = typeof item.linkedSessionId === 'string' ? item.linkedSessionId.trim() : '';
      const sessionTitle = typeof item.sessionTitle === 'string' ? item.sessionTitle.trim() : '';
      const workspaceKey = typeof item.workspaceKey === 'string' ? item.workspaceKey.trim() : '';
      const workspaceLabel = typeof item.workspaceLabel === 'string' ? item.workspaceLabel.trim() : '';
      const rawTask = String(item.task ?? '').trim();
      const effectiveTask = rawTask || (
        linkedSessionId
          ? '基于本主会话既有上下文、代码进展与边界条件参与跨会话协同对表'
          : ''
      );
      const rawOverride = item.route ?? item.routeOverride;
      return {
        id: typeof item.id === 'string' ? item.id.trim() : '',
        name: typeof item.name === 'string' ? item.name.trim() : '',
        avatar: typeof item.avatar === 'string' ? item.avatar.trim() : '',
        badge: typeof item.badge === 'string' ? item.badge.trim() : '',
        task: effectiveTask,
        hasExplicitTask: Boolean(rawTask),
        linkedSessionId,
        sessionTitle,
        workspaceKey,
        workspaceLabel,
        isSkeptic: Boolean(item.isSkeptic),
        systemPrompt: typeof item.systemPrompt === 'string' ? item.systemPrompt.trim() : '',
        route: rawOverride && typeof rawOverride === 'object' && rawOverride.provider && rawOverride.model
          ? { provider: String(rawOverride.provider).trim(), model: String(rawOverride.model).trim() }
          : null,
      };
    })
    .filter(item => item && (item.task || item.linkedSessionId));

  const isSingle = validItems.length === 1;
  const overviewLines = isSingle
    ? ''
    : validItems
      .map((it, idx) => {
        const defaultName = it.linkedSessionId
          ? (it.sessionTitle || it.name || `主会话 ${idx + 1}`)
          : (it.name || `智能体 ${idx + 1}`);
        const wsPrefix = it.workspaceLabel ? `[${it.workspaceLabel}] ` : '';
        return `- @${it.id || `agent${idx + 1}`}（${wsPrefix}${defaultName}）：${it.task}`;
      })
      .join('\n');

  return validItems.slice(0, 7).map((it, idx) => {
    const num = idx + 1;
    const id = it.id || (it.isSkeptic ? `skeptic_${num}` : `agent${num}`);
    const baseSessionName = it.sessionTitle || it.name || `主会话 ${num}`;
    const name = it.linkedSessionId
      ? (it.workspaceLabel && !baseSessionName.startsWith('[')
        ? `[${it.workspaceLabel}] ${baseSessionName}`
        : baseSessionName)
      : (it.name || (it.isSkeptic ? '红队审视员' : `智能体 ${num}`));
    const avatar = it.avatar || (it.linkedSessionId ? `S${num}` : (it.isSkeptic ? '红' : `A${num}`));
    const shortTag = it.badge || (
      it.linkedSessionId
        ? (it.workspaceLabel || 'SESSION').slice(0, 12)
        : (it.isSkeptic ? 'RED-TEAM' : it.task.replace(/\s+/g, ' ').slice(0, 10))
    );

    const systemPrompt = it.systemPrompt || (it.linkedSessionId
      ? [
        `你是已有主会话「${name}」（@${id}）在跨会话群聊中的上下文代表席位（Context Representative）。`,
        `**本轮协同关注重点**：${it.task}`,
        overviewLines ? `\n**本群参会席位与分工一览**：\n${overviewLines}` : '',
        '\n参会与发言准则：',
        '1. 严格立足 `<linked_session_context>` 中你所代表主会话的真实历史进展、已改模块与所属工作区只读取证结果发言；事实陈述标注 `[Verified: path#Lx-Ly]`，推演标注 `[Hypothesis]`。',
        '2. 主动核对跨会话/跨工作区的接口契约、数据结构、配置依赖或改动冲突；发现与其他席位存在不兼容或遗漏时，直接在消息末尾 `@对方ID`（如 `@agent1`）对表。',
        '3. 表达简练直接，拒绝客套寒暄与无依据附和。',
      ].filter(Boolean).join('\n')
      : isSingle
        ? [
          `你是专注目标核查与执行跟进的「${name}」（@${id}）。`,
          `**核心任务与目标**：${it.task}`,
          '\n执行与输出准则：',
          '1. 先基于只读取证核实工作区真实代码、配置、日志或主对话状态，事实陈述标注 `[Verified: path#Lx-Ly]`，严禁凭空猜测或伪造行号。',
          '2. 表达直接精炼，直奔核查结论与具体依据，拒绝客套套话与冗余八股。',
        ].join('\n')
        : [
          `你是群聊协作中的「${name}」（@${id}），${it.isSkeptic ? '默认站在严苛红队审视立场证伪漏洞与边界风险。' : '只需专注执行分配给你的具体工作并与群内其他智能体直接沟通协作。'}`,
          `**分配给你的核心任务**：${it.task}`,
          overviewLines ? `\n**本群全员分工一览**：\n${overviewLines}` : '',
          '\n协作与发言准则：',
          '1. 先基于只读取证核实工作区真实代码、配置或日志并标注 `[Verified: path#Lx-Ly]`，推演假设显式标注 `[Hypothesis]`。',
          '2. 表达简练直接，像在技术群聊里对表一样说清结论与依据，拒绝客套套话；若其他成员的分析与你负责的部分存在接口冲突、边界遗漏或判断分歧，直接在消息里 `@对方ID`（如 `@agent1`）指出并核对。',
        ].filter(Boolean).join('\n'));

    return {
      id,
      name,
      nameEn: it.linkedSessionId ? `Session ${num}` : `Agent ${num}`,
      avatar,
      badge: shortTag,
      task: it.task,
      linkedSessionId: it.linkedSessionId || '',
      sessionTitle: it.sessionTitle || '',
      workspaceKey: it.workspaceKey || '',
      workspaceLabel: it.workspaceLabel || '',
      routeOverride: it.route || null,
      domain: 'tasks',
      isModerator: false,
      isSkeptic: Boolean(it.isSkeptic),
      isSupervisor: false,
      description: it.task,
      systemPrompt,
      builtin: false,
    };
  });
}

export function resolveDebateRoster({
  mode = 'template',
  templateId = 'code-architecture',
  participantIds,
  agentTasks,
  storedParticipants,
  settings = {},
} = {}) {
  const allRoles = getEffectiveRoles(settings);
  const byId = new Map(allRoles.map(r => [r.id, r]));
  const baseModerator = byId.get('moderator');

  const isTaskMode = mode === 'tasks'
    || (Array.isArray(agentTasks) && agentTasks.some(t => (
      typeof t === 'string'
        ? Boolean(t.trim())
        : Boolean(String(t?.task || t?.linkedSessionId || '').trim())
    )))
    || (Array.isArray(storedParticipants) && storedParticipants.some(p => p?.task || p?.linkedSessionId));

  if (isTaskMode) {
    const sourceTasks = Array.isArray(agentTasks) && agentTasks.length > 0
      ? agentTasks
      : (Array.isArray(storedParticipants) ? storedParticipants : []);
    const taskParticipants = buildTaskParticipants(sourceTasks);
    const taskCoordinator = {
      ...baseModerator,
      name: '群聊协调',
      avatar: '协',
      systemPrompt: [
        '你是分工群聊的协调器（Group Chat Coordinator）。',
        '核心职责：',
        '1. 跟踪每位群成员智能体所分配任务的完成情况，优先把发言权交给尚未对齐接口、被其他成员 `@` 追问或存在结论冲突的成员。',
        '2. 区分经代码/文件核实的事实 `[Verified: path#Lx-Ly]` 与待验证猜想 `[Hypothesis]`。',
        '3. 在阶段总结时，整合全体成员的有效排查结果与分步执行方案，同时保留未决风险提示。',
      ].join('\n'),
    };
    return {
      mode: 'tasks',
      template: {
        id: 'quick-tasks',
        name: '自由分工群聊',
        domain: 'tasks',
        moderatorId: 'moderator',
        defaultMaxTurns: 6,
      },
      moderator: taskCoordinator,
      participants: taskParticipants,
    };
  }

  const tpl = DEBATE_TEMPLATES.find(t => t.id === templateId) ?? DEBATE_TEMPLATES[0];
  const moderator = byId.get(tpl.moderatorId) ?? baseModerator;

  const candidateIds = Array.isArray(participantIds) && participantIds.length > 0
    ? participantIds
    : tpl.participantIds;

  const participants = [];
  for (const id of candidateIds) {
    const role = byId.get(id);
    if (!role || role.isModerator || role.isSupervisor) continue;
    if (!participants.some(p => p.id === role.id)) {
      participants.push(role);
    }
  }

  if (participants.length < 2) {
    for (const fallbackId of ['architect', 'engineer', 'skeptic', 'verifier']) {
      const role = byId.get(fallbackId);
      if (role && !participants.some(p => p.id === role.id)) {
        participants.push(role);
      }
      if (participants.length >= 2) break;
    }
  }

  return {
    mode: 'template',
    template: tpl,
    moderator,
    participants: participants.slice(0, 7),
  };
}

export function buildTopicFocusedSystemPrompt(role, {
  topic = '',
  workspaceBrief = '',
  linkedSessionDigest = '',
  antiSycophancyExtra = '',
  lightweight = false,
} = {}) {
  const blocks = lightweight
    ? [
      role.systemPrompt,
      '',
      '## 实证核查规范',
      '- 凡涉及代码实现、配置文件、产物状态或运行日志的事实陈述，必须基于只读取证结果标注 `[Verified: 相对路径#L起-L止]`（文件状态可标注 `[Verified: 相对路径]`），严禁伪造文件行号或臆造未查证现象。',
    ]
    : [
      role.systemPrompt,
      '',
      '## 防误导与证据硬性规范（Anti-Misleading Protocol）',
      '- **独立判断**：绝不因多数角色或前序发言赞同某方向而顺从附和；如因确凿新证据修正本人初始立场，必须显式写出 `[Stance-Shift: 修正原因与新证据]`。',
      '- **事实与猜想隔离**：凡涉及当前代码实现、配置文件、文档原文或历史运行数值的事实陈述，必须基于只读取证结果标注 `[Verified: 相对路径#L起-L止]`；凡属推演预测或未实测设想，必须显式标注 `[Hypothesis]`。严禁伪造文件行号！',
      '- **定向质询**：若发现某位同行席位存在逻辑漏洞、边界遗漏或未核实假设，可在发言末尾使用 `@席位ID`（例如 `@skeptic`、`@architect`、`@engineer`）向其提出 1~2 个具体可核验的尖锐问题。',
    ];

  if (topic) {
    blocks.push('', `<current_debate_topic>\n${topic.trim()}\n</current_debate_topic>`);
  }
  if (linkedSessionDigest) {
    blocks.push('', `<linked_session_context>\n${linkedSessionDigest.trim()}\n</linked_session_context>`);
  } else if (workspaceBrief) {
    blocks.push('', `<workspace_snapshot>\n${workspaceBrief.trim()}\n</workspace_snapshot>`);
  }
  if (antiSycophancyExtra) {
    blocks.push('', antiSycophancyExtra.trim());
  }
  return blocks.join('\n');
}
