export function buildHandoffExecutionPrompt(debateRecord, { targetSessionId = '' } = {}) {
  const syn = debateRecord?.synthesis;
  const fallbackBody = (debateRecord?.messages || [])
    .filter(m => m.roleId !== 'system' && m.roleId !== 'user')
    .slice(-3)
    .map(m => `- **${m.roleName}**：${m.text}`)
    .join('\n');
  const body = syn?.recommendedDirection || fallbackBody || debateRecord?.topic || '请结合上下文推进执行。';
  const matchedAction = targetSessionId && Array.isArray(syn?.sessionActions)
    ? syn.sessionActions.find(a => a?.sessionId === targetSessionId)
    : null;
  const dissentLines = (syn?.preservedDissent || [])
    .map(d => `- ${d}`)
    .join('\n');

  return [
    `<debate_execution_handoff debate_id="${debateRecord?.id || 'manual'}">`,
    `## 群聊讨论结论：${debateRecord?.topic || '执行任务'}`,
    matchedAction?.summary
      ? `\n### 本主会话专属执行事项（${matchedAction.sessionTitle || '当前会话'}）\n${matchedAction.summary}`
      : '',
    `\n### ${matchedAction?.summary ? '跨会话协同共识与背景' : '核心结论与下一步'}`,
    body,
    dissentLines ? `\n### 待留意的分歧与边界风险\n${dissentLines}` : '',
    '</debate_execution_handoff>',
  ].filter(Boolean).join('\n');
}
