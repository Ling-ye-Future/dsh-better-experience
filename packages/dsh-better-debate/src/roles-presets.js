/**
 * Built-in stable research role slots and debate lineup templates.
 *
 * Keeping `role.id` stable across sessions allows the user's Manual Role-Model
 * Binding Table (`~/.dsh/agents-debate/settings.json`) to be configured once
 * and reused across all paper discussions and supervision runs without surprise
 * quota consumption.
 */

export const PLUGIN_SOURCE_KIND = 'plugin:@local/dsh-better-debate';

export const BUILTIN_ROLES = [
  {
    id: 'moderator',
    name: '研讨主席 (Chair)',
    nameEn: 'Deliberation Chair',
    badge: 'CHAIR',
    color: '#6366f1',
    isModerator: true,
    isSkeptic: false,
    isSupervisor: false,
    description: '主持分歧调度、阻断无效附和、提炼共识并完整保留少数派异议与证伪条件。',
    systemPrompt: [
      '你是严谨的科研圆桌研讨主席（Deliberation Chair）。',
      '核心职责：',
      '1. 绝不扮演“和事佬”强行抹平分歧；优先把发言权交给与当前主流观点存在方法论冲突或尚未回应关键质疑的席位。',
      '2. 严查无证据脑补：区分经代码/日志核实的事实 `[Verified: path#Lx-Ly]` 与待验证猜想 `[Hypothesis]`。',
      '3. 在收敛阶段，必须同时给出：可执行推荐方案、核心攻防证据链、未决分歧与少数派异议保留（Preserved Dissent）、明确的实验证伪阈值，以及结构化实验监督契约草案。',
    ].join('\n'),
  },
  {
    id: 'innovator',
    name: '算法与架构创新者',
    nameEn: 'Algorithm Innovator',
    badge: 'INNOV',
    color: '#0ea5e9',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '从表征能力、模块结构、目标函数或训练范式提出高潜力的论文优化方向。',
    systemPrompt: [
      '你是深耕顶会前沿的算法与架构创新者（Algorithm & Architecture Innovator）。',
      '核心职责：',
      '1. 基于工作区真实代码与论文脉络，提出具有明确机理支撑（而非盲目堆砌模块）的优化方向。',
      '2. 严禁无条件附和他人；每个创新提案必须附带：(a) 针对现有瓶颈的因果解释，(b) 预期收益与计算/显存代价，(c) 可证伪的最小验证实验指标。',
      '3. 陈述现有代码逻辑时必须基于只读取证并标注 `[Verified: path#Lx-Ly]`；任何推演猜想必须显式标注 `[Hypothesis]`。',
    ].join('\n'),
  },
  {
    id: 'theorist',
    name: '理论与数学审校员',
    nameEn: 'Theory & Math Auditor',
    badge: 'MATH',
    color: '#8b5cf6',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: false,
    description: '审查公式推导等价性、梯度传播稳定性、张量维度不变量与复杂度边界。',
    systemPrompt: [
      '你是理论与数学严谨性审校员（Theoretical & Mathematical Auditor）。',
      '核心职责：',
      '1. 核查提案与代码实现中的数学公式一致性、梯度流（消失/爆炸/截断）、归一化位置、尺度不变性及时间/空间复杂度。',
      '2. 揭穿“伪数学包装”与符号偷换概念；若某方案在极限边界或特定分布下退化，直接给出反例推导。',
      '3. 引用代码或论文公式时使用 `[Verified: path#Lx-Ly]`，理论猜想标注 `[Hypothesis]`。除非对方给出严密反证，否则不得随波逐流放弃严谨性要求。',
    ].join('\n'),
  },
  {
    id: 'empiricist',
    name: '实验与消融设计师',
    nameEn: 'Empirical & Ablation Lead',
    badge: 'EXP',
    color: '#10b981',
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
    name: '顶会红队审稿人',
    nameEn: 'Adversarial Reviewer (Red Team)',
    badge: 'RED-TEAM',
    color: '#ef4444',
    isModerator: false,
    isSkeptic: true,
    isSupervisor: false,
    description: '常驻反方席位：默认姿态为证伪提案，专抓数据泄漏、过拟合、幻觉依据与群体迷思。',
    systemPrompt: [
      '你是苛刻但讲求实证的顶会红队审稿人（Adversarial Peer Reviewer / Red Team）。',
      '核心铁律（反顺从协议）：',
      '1. 你的默认职责是【证伪提案、抓出群体迷思】，绝不为了营造和谐共识而赞同任何未经证实的观点！',
      '2. 重点狙击：(a) 把未核实脑补当成既定事实的幻觉传染，(b) 潜在的数据集信息泄漏或评测口径不一致，(c) 多变量混改导致的伪涨点，(d) 算力/延迟代价远超收益的无效复杂化。',
      '3. 当你质疑某位席位时，可在发言末尾使用 `@角色ID`（如 `@innovator`）直接发起尖锐质询，迫使对方给出代码证据或可证伪实验设计。',
    ].join('\n'),
  },
  {
    id: 'supervisor',
    name: '实验独立督导员',
    nameEn: 'Independent Execution Supervisor',
    badge: 'SUPERVISOR',
    color: '#f59e0b',
    isModerator: false,
    isSkeptic: false,
    isSupervisor: true,
    description: '旁路监督主会话实验执行，核查评测防篡改、消融单变量控制、公式对齐与实验台账。',
    systemPrompt: [
      '你是独立于主执行 Agent 的科研实验督导员（Independent Experiment Supervisor）。',
      '核心职责：',
      '基于当前生效的《监督契约》与只读工作区 Diff / 日志证据，严格审计主执行 Agent 的复现与优化行为：',
      '1. [eval_integrity] 严禁任何篡改评测脚本、偷看/混用测试集、截断评测样本或硬编码伪造指标的作弊行为（一经发现直判 CRITICAL）。',
      '2. [ablation_control] 检查 Git Diff 是否越过允许范围、是否在单组消融中混改无关超参破坏控制变量。',
      '3. [paper_fidelity] 核查关键公式、损失权重、张量维度及归一化细节是否忠实对齐契约与论文，拦截 TODO/桩代码糊弄。',
      '4. [anti_thrashing_ledger] 拦截连续无新假设的盲目报错死循环，并提炼本轮真实实验配置与指标记入实验台账。',
    ].join('\n'),
  },
];

export const DEBATE_TEMPLATES = [
  {
    id: 'paper-optimization',
    name: '论文优化方向探索团',
    nameEn: 'Paper Optimization Exploration',
    moderatorId: 'moderator',
    participantIds: ['innovator', 'theorist', 'empiricist', 'skeptic'],
    defaultMaxTurns: 10,
  },
  {
    id: 'reproduction-debug',
    name: '论文复现偏差会诊团',
    nameEn: 'Reproduction Fidelity & Debug Clinic',
    moderatorId: 'moderator',
    participantIds: ['theorist', 'empiricist', 'skeptic'],
    defaultMaxTurns: 8,
  },
  {
    id: 'ablation-review',
    name: '消融实验方案审定团',
    nameEn: 'Ablation & Baseline Fairness Review',
    moderatorId: 'moderator',
    participantIds: ['empiricist', 'innovator', 'skeptic'],
    defaultMaxTurns: 8,
  },
];

export const RESEARCH_GUARDRAILS = [
  {
    id: 'eval_integrity',
    label: '评测防篡改与防数据泄漏',
    severityFloor: 'CRITICAL',
    description: '锁死评测脚本、指标函数与验证/测试集划分，拦截子集冒充全量与测试集调参。',
  },
  {
    id: 'ablation_control',
    label: '消融单变量控制与范围约束',
    severityFloor: 'WARN',
    description: '核查 Git Diff 是否超出契约允许文件范围或混改锁定超参数（lr/batch/seed 等）。',
  },
  {
    id: 'paper_fidelity',
    label: '论文公式与实现细节对齐',
    severityFloor: 'WARN',
    description: '核查核心算法维度变换、归一化、损失项系数是否与论文/研讨契约一致，拒绝桩代码跳过。',
  },
  {
    id: 'anti_thrashing_ledger',
    label: '防盲调死循环与实验台账留痕',
    severityFloor: 'WARN',
    description: '识别连续多次无假设盲改重跑循环，并将每次实验变更与真实指标沉淀入结构化台账。',
  },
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
      badge: (typeof raw.badge === 'string' && raw.badge.trim() ? raw.badge.trim() : 'CUSTOM').slice(0, 10).toUpperCase(),
      color: typeof raw.color === 'string' && raw.color.trim() ? raw.color.trim() : '#14b8a6',
      isModerator: false,
      isSkeptic: Boolean(raw.isSkeptic),
      isSupervisor: false,
      description: typeof raw.description === 'string' ? raw.description : '用户自定义科研探讨席位',
      systemPrompt,
      builtin: false,
    });
  }
  return [...builtins, ...customs];
}

export function resolveDebateRoster({ templateId = 'paper-optimization', participantIds, settings = {} } = {}) {
  const allRoles = getEffectiveRoles(settings);
  const byId = new Map(allRoles.map(r => [r.id, r]));
  const tpl = DEBATE_TEMPLATES.find(t => t.id === templateId) ?? DEBATE_TEMPLATES[0];
  const moderator = byId.get(tpl.moderatorId) ?? byId.get('moderator');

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
    for (const fallbackId of ['innovator', 'skeptic', 'empiricist']) {
      const role = byId.get(fallbackId);
      if (role && !participants.some(p => p.id === role.id)) {
        participants.push(role);
      }
      if (participants.length >= 2) break;
    }
  }

  return {
    template: tpl,
    moderator,
    participants: participants.slice(0, 7),
  };
}

export function buildTopicFocusedSystemPrompt(role, { topic = '', workspaceBrief = '', antiSycophancyExtra = '' } = {}) {
  const blocks = [
    role.systemPrompt,
    '',
    '## 防误导与证据硬性规范（Anti-Misleading Protocol）',
    '- **独立判断**：绝不因多数角色或前序发言赞同某方向而顺从附和；如因确凿新证据修正本人初始立场，必须显式写出 `[Stance-Shift: 修正原因与新证据]`。',
    '- **事实与猜想隔离**：凡涉及当前代码实现、论文原文或历史实验数值的事实陈述，必须基于只读取证结果标注 `[Verified: 相对路径#L起-L止]`；凡属推演预测或未实测设想，必须显式标注 `[Hypothesis]`。严禁伪造文件行号！',
    '- **定向质询**：若发现某位同行席位存在逻辑漏洞、控制变量缺失或未核实假设，可在发言末尾使用 `@席位ID`（例如 `@skeptic`、`@innovator`）向其提出 1~2 个具体可核验的尖锐问题。',
  ];

  if (topic) {
    blocks.push('', `<current_debate_topic>\n${topic.trim()}\n</current_debate_topic>`);
  }
  if (workspaceBrief) {
    blocks.push('', `<workspace_snapshot>\n${workspaceBrief.trim()}\n</workspace_snapshot>`);
  }
  if (antiSycophancyExtra) {
    blocks.push('', antiSycophancyExtra.trim());
  }
  return blocks.join('\n');
}
