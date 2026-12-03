import { cleanDisplayTitle } from './orch-node-actions.js';

function normalizeTriggerEntry(tr) {
  const isBot = typeof tr.isBot === 'boolean' ? tr.isBot : tr.kind === 'bot';
  const patrolEnabled = typeof tr.patrolEnabled === 'boolean' ? tr.patrolEnabled : Boolean(tr.enabled);
  const patrolRunCount = tr.patrolRunCount ?? tr.runCount ?? 0;
  const patrolMaxRuns = tr.patrolMaxRuns ?? tr.maxRuns ?? 0;
  return {
    ...tr,
    isBot,
    kind: isBot ? 'bot' : 'patrol',
    topic: tr.topic ?? tr.title ?? '',
    patrolEnabled,
    enabled: patrolEnabled,
    running: Boolean(tr.running),
    patrolRunCount,
    runCount: patrolRunCount,
    patrolMaxRuns,
    maxRuns: patrolMaxRuns,
    nextRunAt: tr.nextRunAt || null,
    lastVerdict: tr.lastVerdict || '',
    targetChannel: tr.targetChannel || 'main',
    targetDebateId: tr.targetDebateId || '',
  };
}

function mergeCompanionById(primary = [], fallback = []) {
  const out = [];
  const seen = new Set();
  for (const list of [primary, fallback]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export function isGroupConverged(g, { peerMains = [], canonicalUnits = [] } = {}) {
  if (!g) return false;
  const lIds = Array.isArray(g.linkedSessionIds) ? g.linkedSessionIds : [];
  if (lIds.length >= 2) return true;
  if (peerMains.some(pm => pm?.linkedDebateIds?.includes(g.id))) return true;
  if (canonicalUnits.filter(u => u?.linkedDebateIds?.includes(g.id)).length >= 2) return true;
  return false;
}

function collectRawGroupSessionIds(g) {
  const out = [];
  const push = (rawId) => {
    const id = String(rawId ?? '').trim();
    if (id && !out.includes(id)) out.push(id);
  };
  if (!g) return out;
  for (const lid of (Array.isArray(g.linkedSessionIds) ? g.linkedSessionIds : [])) {
    push(lid);
  }
  for (const pb of (Array.isArray(g.participantsBrief) ? g.participantsBrief : [])) {
    if (pb?.linkedSessionId) push(pb.linkedSessionId);
  }
  if (out.length > 0 && g.sessionId) push(g.sessionId);
  return out;
}

export function resolveGroupParticipantSessionIds(groupNode, sessionUnits = []) {
  const validIds = sessionUnits.map(u => String(u?.id || u?.sessionId || '').trim()).filter(Boolean);
  const validSet = new Set(validIds);
  if (validIds.length === 0 || !groupNode) return [];

  if (groupNode.kind === 'archive' && Array.isArray(groupNode.archivedItems)) {
    const union = [];
    const seen = new Set();
    for (const item of groupNode.archivedItems) {
      for (const sid of resolveGroupParticipantSessionIds(item, sessionUnits)) {
        if (!seen.has(sid)) {
          seen.add(sid);
          union.push(sid);
        }
      }
    }
    return union.length > 0 ? union : validIds;
  }

  const g = groupNode.group || groupNode;
  const gid = String(g?.id || '').trim();
  const matched = [];
  const pushValid = (rawId) => {
    const id = String(rawId ?? '').trim();
    if (id && validSet.has(id) && !matched.includes(id)) matched.push(id);
  };

  for (const sid of collectRawGroupSessionIds(g)) {
    pushValid(sid);
  }
  if (gid) {
    for (const u of sessionUnits) {
      const uid = String(u?.id || u?.sessionId || '').trim();
      const linked = u?.linkedDebateIds || u?.unit?.linkedDebateIds || u?.peer?.linkedDebateIds || [];
      if (uid && Array.isArray(linked) && linked.includes(gid)) {
        pushValid(uid);
      }
    }
  }

  // Fallback only for legacy records missing all explicit participant metadata
  return matched.length > 0 ? matched : validIds;
}

export function resolveParticipantSessionBriefs(participantIds = [], sessionUnits = []) {
  if (!Array.isArray(participantIds) || participantIds.length === 0 || !Array.isArray(sessionUnits) || sessionUnits.length === 0) {
    return [];
  }
  const unitById = new Map();
  for (const raw of sessionUnits) {
    const u = raw?.unit || raw;
    const uid = String(u?.id || raw?.id || raw?.sessionId || '').trim();
    if (uid && !unitById.has(uid)) unitById.set(uid, u);
  }
  const out = [];
  const seen = new Set();
  for (const rawId of participantIds) {
    const sid = String(rawId ?? '').trim();
    if (!sid || seen.has(sid)) continue;
    const u = unitById.get(sid);
    if (!u) continue;
    seen.add(sid);
    out.push({
      id: sid,
      title: cleanDisplayTitle(u.title) || sid.slice(0, 8),
      workspaceLabel: String(u.workspaceLabel || '').trim(),
      isCurrent: Boolean(u.isCurrent),
      isLive: u.isLive !== false,
      isTurnActive: Boolean(u.isTurnActive),
    });
  }
  return out;
}

export function LinkedSessionChips({ t, sessions = [] }) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  return (
    <div className="dad-hud-linked-sessions" data-linked-sessions-strip="true">
      <span className="dad-hud-linked-label">{t('orchHudLinkedSessions')}：</span>
      <div className="dad-hud-linked-chips">
        {sessions.map((s) => {
          const dotTone = s.isTurnActive ? 'pass' : (s.isLive ? 'accent' : 'idle');
          return (
            <span
              key={s.id}
              className="dad-hud-session-chip"
              data-current={String(Boolean(s.isCurrent))}
              data-session-id={s.id}
              title={s.workspaceLabel ? `[${s.workspaceLabel}] ${s.title}` : s.title}
            >
              <span className="dad-sdot" data-tone={dotTone} />
              {s.workspaceLabel && (
                <span className="dad-hud-session-ws">[{s.workspaceLabel}]</span>
              )}
              <span className="dad-truncate">{s.title}</span>
              {s.isCurrent && (
                <span className="dad-hud-session-cur">{t('sessionPickerCurrentTag')}</span>
              )}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Produces a deterministic, cross-session-identical ordered list of participating main session units
 * whenever a multi-main-session converged group chat exists.
 */
export function resolveCanonicalSessionUnits({
  sessionId = '',
  mainInfo = null,
  triggerItems = [],
  allTriggerItems = null,
  sidechats = [],
  subagents = [],
  superviseState = null,
  activeVerdict = 'IDLE',
  contractObjective = '',
  contractSourceId = '',
  recentAudits = [],
  peerMains = [],
  canonicalMainSessions = [],
  groupItems = [],
}) {
  const effectiveSessionId = sessionId || mainInfo?.id || '';
  const latestAudit = Array.isArray(recentAudits) && recentAudits.length > 0 ? recentAudits[0] : null;

  const allConvergedGroups = groupItems.filter(g => isGroupConverged(g, {
    peerMains,
    canonicalUnits: canonicalMainSessions,
  }));
  const convergedGroup = allConvergedGroups[0] || null;

  const hasConvergence = Boolean(
    convergedGroup && (peerMains.length > 0 || canonicalMainSessions.length >= 2),
  );
  if (!hasConvergence) {
    return { hasConvergence: false, convergedGroup: null, convergedGroups: [], units: [] };
  }

  const canonicalLookup = new Map();
  for (const c of canonicalMainSessions) {
    if (c?.id) canonicalLookup.set(c.id, c);
  }
  const peerLookup = new Map();
  for (const p of peerMains) {
    if (p?.id) peerLookup.set(p.id, p);
  }

  const orderedIds = [];
  const pushId = (rawId) => {
    const id = String(rawId ?? '').trim();
    if (id && !orderedIds.includes(id)) orderedIds.push(id);
  };

  if (canonicalMainSessions.length >= 2) {
    for (const c of canonicalMainSessions) pushId(c?.id);
  } else {
    for (const cg of allConvergedGroups) {
      if (cg.sessionId) pushId(cg.sessionId);
      for (const pb of (cg.participantsBrief || [])) {
        if (pb?.linkedSessionId) pushId(pb.linkedSessionId);
      }
      for (const lid of (cg.linkedSessionIds || [])) {
        pushId(lid);
      }
    }
    if (effectiveSessionId) pushId(effectiveSessionId);
    for (const pm of peerMains) pushId(pm?.id);
  }

  const resolveLinkedDebateIdsForSession = (sid, explicitIds = []) => {
    const out = [];
    const push = (rawId) => {
      const id = String(rawId ?? '').trim();
      if (id && !out.includes(id)) out.push(id);
    };
    for (const id of (Array.isArray(explicitIds) ? explicitIds : [])) push(id);
    for (const cg of allConvergedGroups) {
      if (!cg?.id) continue;
      const rawSids = collectRawGroupSessionIds(cg);
      if (rawSids.includes(sid)) push(cg.id);
    }
    if (out.length === 0 && convergedGroup?.id) push(convergedGroup.id);
    return out;
  };

  const resolveReceiptForSession = (sid, explicitReceipt = null) => {
    if (explicitReceipt) return explicitReceipt;
    if (!sid) return null;
    for (const cg of allConvergedGroups) {
      if (cg?.handoffReceipts?.[sid]) {
        return { ...cg.handoffReceipts[sid], debateId: cg.id };
      }
    }
    return null;
  };

  const selfCanonical = effectiveSessionId ? canonicalLookup.get(effectiveSessionId) : null;
  const ownFilteredTriggers = triggerItems
    .filter(it => !it?.sessionId || !effectiveSessionId || it.sessionId === effectiveSessionId)
    .map(normalizeTriggerEntry);
  const selfTriggers = mergeCompanionById(ownFilteredTriggers, selfCanonical?.companions?.triggers || [])
    .map(normalizeTriggerEntry);

  const ownSingleGroups = groupItems.filter(
    g => g && !g.isPatrol
      && !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions })
      && (!g.sessionId || !effectiveSessionId || g.sessionId === effectiveSessionId),
  );
  const selfGroups = mergeCompanionById(
    ownSingleGroups,
    (selfCanonical?.companions?.groups || []).filter(
      g => !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions }),
    ),
  );

  const selfReceipt = resolveReceiptForSession(
    effectiveSessionId,
    selfCanonical?.handoffReceipt || mainInfo?.handoffReceipt || null,
  );

  const selfUnit = effectiveSessionId ? {
    id: effectiveSessionId,
    isCurrent: true,
    title: mainInfo?.title || selfCanonical?.title || '',
    workspaceKey: mainInfo?.workspaceKey || selfCanonical?.workspaceKey || '',
    workspaceLabel: mainInfo?.workspaceLabel || selfCanonical?.workspaceLabel || '',
    isLive: true,
    isTurnActive: Boolean(mainInfo?.isTurnActive ?? selfCanonical?.isTurnActive),
    turnCount: Number(mainInfo?.turnCount ?? selfCanonical?.turnCount) || 0,
    recentTools: (mainInfo?.recentTools?.length ? mainInfo.recentTools : selfCanonical?.recentTools) || [],
    askedUser: Boolean(mainInfo?.askedUser ?? selfCanonical?.askedUser),
    exitedPlan: Boolean(mainInfo?.exitedPlan ?? selfCanonical?.exitedPlan),
    planActive: Boolean(mainInfo?.planActive ?? selfCanonical?.planActive),
    botPending: Boolean(mainInfo?.botPending ?? selfCanonical?.botPending),
    linkedDebateIds: resolveLinkedDebateIdsForSession(effectiveSessionId, selfCanonical?.linkedDebateIds),
    handoffReceipt: selfReceipt,
    triggers: selfTriggers,
    sidechats: mergeCompanionById(sidechats, selfCanonical?.companions?.sidechats || []),
    subagents: mergeCompanionById(subagents, selfCanonical?.companions?.subagents || []),
    groups: selfGroups,
    supervise: {
      active: Boolean(superviseState?.active ?? selfCanonical?.companions?.supervise?.active),
      auditing: Boolean(superviseState?.auditing ?? selfCanonical?.companions?.supervise?.auditing),
      lastVerdict: activeVerdict !== 'IDLE'
        ? activeVerdict
        : (selfCanonical?.companions?.supervise?.lastVerdict || 'IDLE'),
      contractObjective: contractObjective || selfCanonical?.companions?.supervise?.contractObjective || '',
      sourceDebateId: contractSourceId || selfCanonical?.companions?.supervise?.sourceDebateId || '',
      triggeredDimensions: Array.isArray(latestAudit?.triggeredDimensions)
        ? latestAudit.triggeredDimensions
        : (selfCanonical?.companions?.supervise?.triggeredDimensions || []),
    },
  } : null;

  const effectiveTriggerPool = Array.isArray(allTriggerItems) ? allTriggerItems : triggerItems;

  const units = [];
  for (const sid of orderedIds) {
    if (selfUnit && sid === selfUnit.id) {
      units.push(selfUnit);
      continue;
    }
    const src = canonicalLookup.get(sid) || peerLookup.get(sid);
    if (!src) continue;
    const fallbackReceipt = resolveReceiptForSession(sid, src.handoffReceipt || null);
    const rawSup = src.companions?.supervise || {};
    const peerLocalGroups = mergeCompanionById(
      (src.companions?.groups || []).filter(
        g => !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions }),
      ),
      groupItems.filter(
        g => g && !g.isPatrol
          && g.sessionId === sid
          && !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions }),
      ),
    );
    const peerTriggers = mergeCompanionById(
      (src.companions?.triggers || []).map(normalizeTriggerEntry),
      effectiveTriggerPool
        .filter(tr => tr && tr.sessionId === sid)
        .map(normalizeTriggerEntry),
    );
    units.push({
      id: sid,
      isCurrent: Boolean(effectiveSessionId && sid === effectiveSessionId),
      title: src.title || '',
      workspaceKey: src.workspaceKey || '',
      workspaceLabel: src.workspaceLabel || '',
      isLive: src.isLive !== false,
      isTurnActive: Boolean(src.isTurnActive),
      turnCount: Number(src.turnCount) || 0,
      recentTools: src.recentTools || [],
      askedUser: Boolean(src.askedUser),
      exitedPlan: Boolean(src.exitedPlan),
      planActive: Boolean(src.planActive),
      botPending: Boolean(src.botPending),
      linkedDebateIds: resolveLinkedDebateIdsForSession(sid, src.linkedDebateIds),
      handoffReceipt: fallbackReceipt,
      triggers: peerTriggers,
      sidechats: src.companions?.sidechats || [],
      subagents: src.companions?.subagents || [],
      groups: peerLocalGroups,
      supervise: {
        active: Boolean(rawSup.active),
        auditing: Boolean(rawSup.auditing),
        lastVerdict: rawSup.lastVerdict || 'IDLE',
        contractObjective: rawSup.contractObjective || '',
        sourceDebateId: rawSup.sourceDebateId || '',
        triggeredDimensions: Array.isArray(rawSup.triggeredDimensions) ? rawSup.triggeredDimensions : [],
      },
    });
  }

  return {
    hasConvergence: units.length >= 2,
    convergedGroup: units.length >= 2 ? convergedGroup : null,
    convergedGroups: units.length >= 2 ? allConvergedGroups : [],
    units: units.length >= 2 ? units : [],
  };
}

export { normalizeTriggerEntry };
