export const BASE_ACTIONABLE_KINDS = new Set(['bot', 'patrol', 'group', 'supervise']);
export function cleanDisplayTitle(raw) {
  return String(raw ?? '')
    .replace(/`+/g, '')
    .replace(/^['"\s]+|['"\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function summarizeToolTrail(recentTools, maxGroups = 3) {
  if (!Array.isArray(recentTools) || recentTools.length === 0) return [];
  const collapsed = [];
  for (const rawName of recentTools) {
    const name = String(rawName ?? '').trim();
    if (!name) continue;
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.name === name) {
      prev.count += 1;
    } else {
      collapsed.push({ name, count: 1 });
    }
  }
  return collapsed.slice(-maxGroups).map(g => (g.count > 1 ? `${g.name} ×${g.count}` : g.name));
}

export function isNodeActionable(node) {
  if (!node) return false;
  if (node.kind === 'archive') {
    return Array.isArray(node.archivedItems) && node.archivedItems.some(it => isNodeActionable(it));
  }
  if (BASE_ACTIONABLE_KINDS.has(node.kind)) return true;
  return Boolean(node.actionable);
}

export function openOrchestrationNode(node, handlers = {}) {
  if (!node) return;
  const {
    onOpenAuto,
    onOpenCollab,
    onOpenSupervise,
    onOpenSidechat,
    onOpenSubagent,
    onOpenQuickSetup,
    onLocateMainCheckpoint,
  } = handlers;

  if (node.kind === 'bot' || node.kind === 'patrol') onOpenAuto?.(node.item.id);
  else if (node.kind === 'group') onOpenCollab?.(node.group.id);
  else if (node.kind === 'peer-main' && node.linkedDebateId) onOpenCollab?.(node.linkedDebateId);
  else if ((node.kind === 'peer-bot' || node.kind === 'peer-patrol' || node.kind === 'peer-supervise') && node.linkedDebateId) {
    onOpenCollab?.(node.linkedDebateId);
  }
  else if (node.kind === 'supervise') onOpenSupervise?.();
  else if (node.kind === 'sidechat' && node.sidechat) onOpenSidechat?.(node.sidechat.id, node.sidechat.title, node.sidechat.parentSession);
  else if (node.kind === 'subagent' && node.subagent) onOpenSubagent?.(node.subagent.id, node.subagent.parentSession);
  else if (node.kind === 'placeholder') onOpenQuickSetup?.('bot');
  else if (node.kind === 'main' && node.latestCheckpoint) onLocateMainCheckpoint?.(node.latestCheckpoint);
}
