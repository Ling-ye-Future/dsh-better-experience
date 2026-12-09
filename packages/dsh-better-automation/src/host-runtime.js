import { readService, resolveSessionAgent as sharedResolveSessionAgent } from '@local/dsh-better-shared/host';
import { buildHandoffExecutionPrompt, DebateEngine } from './debate-engine.js';
import { summarizeMainSessionEvents } from './evidence.js';
import { CHECKPOINT_KIND, findCheckpointInsertion } from './checkpoint.js';
import { buildSessionDeliveryMessage } from './model-router.js';
import { summarizeDebateRecord } from './record-summary.js';
import { computeWorkspaceKey, discoverColdSubtreeSessions, extractTitleFromEvents, listCandidateMainSessions, readSessionEventsWithColdFallback, resolveSessionCwdWithColdFallback, resolveWorkspaceMeta } from './session-bridge.js';
import { consumePendingHandoffsForSession, doesRecordInvolveSession, enqueuePendingHandoff, isMultiSessionConvergedRecord, listDebateRecords, listSessionDebateRecords, mayHavePendingHandoffs, readActiveContract, readAuditRecords, readConvergedDebateMirror, readDebateRecord, readPendingHandoffs, removePendingHandoff } from './storage.js';
import { SupervisorEngine } from './supervisor-engine.js';
import { SessionLineageTracker } from './host-session-projection.js';
import { LiveSseHub } from './host-sse.js';

export function createHostRuntime(ctx, { globalDir, readDefaultStepAuditInterval } = {}) {
  const sseHub = new LiveSseHub();
  const lineageTracker = new SessionLineageTracker();

  const resolveSessionCwd = async (sessionId) => {
    const resolved = await resolveSessionCwdWithColdFallback(ctx, sessionId, {
      lineageNodes: lineageTracker.nodes,
    });
    return resolved || '';
  };

  const resolveSessionAgent = async (sessionId) => {
    try {
      return await sharedResolveSessionAgent(ctx, sessionId);
    } catch {
      return null;
    }
  };

  const snapshotSessionDeliveryAnchor = (sessionId) => {
    if (!sessionId) return { isTurnActive: false, turnBefore: 0, anchorMessageId: '' };
    const events = readService(ctx, 'sessions')?.get?.(sessionId)?.snapshotEvents?.() ?? [];
    const summary = summarizeMainSessionEvents(events);
    let anchorMessageId = '';
    let latestExplicitTurn = 0;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (!latestExplicitTurn && ev?.type === 'turn/start' && Number.isSafeInteger(ev.data?.turn) && ev.data.turn > 0) {
        latestExplicitTurn = ev.data.turn;
      }
      if (!anchorMessageId && (ev?.type === 'assistant/message' || ev?.type === 'user/message')) {
        const mid = ev.data?.id ?? ev.data?.messageId ?? ev.data?.message?.id;
        if (typeof mid === 'string' && mid.trim()) {
          anchorMessageId = mid.trim();
        }
      }
      if (latestExplicitTurn && anchorMessageId) break;
    }
    return {
      isTurnActive: Boolean(summary.isTurnActive),
      turnBefore: latestExplicitTurn || summary.turnCount || 0,
      anchorMessageId,
    };
  };

  const deliverMessageToSession = async (sessionId, text, { allowInjectWhenBusy = false, checkpoint } = {}) => {
    const cleanText = String(text ?? '').trim();
    if (!sessionId || !cleanText) return { delivered: false, mode: 'empty' };
    const agent = await resolveSessionAgent(sessionId);
    if (!agent) return { delivered: false, mode: 'no-agent' };
    const [wakeMessage, quietMessage] = await Promise.all([
      buildSessionDeliveryMessage(cleanText, { wake: true }),
      allowInjectWhenBusy && typeof agent.inject === 'function'
        ? buildSessionDeliveryMessage(cleanText, { wake: false })
        : undefined,
    ]);
    // Read activity after async message preparation, immediately before choosing delivery.
    const anchor = snapshotSessionDeliveryAnchor(sessionId);
    if (anchor.isTurnActive && !allowInjectWhenBusy) return { delivered: false, mode: 'busy-skipped' };
    const mode = anchor.isTurnActive && quietMessage ? 'inject'
      : !anchor.isTurnActive && typeof agent.steer === 'function' ? 'steer'
      : typeof agent.followup === 'function' ? 'followup' : null;
    if (!mode) return { delivered: false, mode: anchor.isTurnActive ? 'busy-unsupported' : 'unsupported' };

    const base = mode === 'inject' ? quietMessage : wakeMessage;
    const msg = checkpoint ? { ...base, source: { ...base.source, [CHECKPOINT_KIND]: { ...checkpoint, mode } } } : base;
    agent[mode](msg);
    const session = agent.session ?? readService(ctx, 'sessions')?.get?.(sessionId);
    const inserted = checkpoint ? findCheckpointInsertion(session?.snapshotEvents?.() ?? [], msg.id) : undefined;
    return {
      delivered: true,
      mode,
      messageId: msg.id,
      eventSeq: Number.isSafeInteger(inserted?.seq) ? inserted.seq : null,
      anchorMessageId: anchor.anchorMessageId,
      turnBefore: anchor.turnBefore,
    };
  };

  const clusterRefreshTimers = new Map();
  let scheduleClusterRefresh = () => {};

  const clearClusterRefreshTimers = () => {
    for (const timer of clusterRefreshTimers.values()) {
      clearTimeout(timer);
    }
    clusterRefreshTimers.clear();
  };

  const debateEngine = new DebateEngine({
    ctx,
    globalDir,
    onEvent: (sessionId, payload) => sseHub.publish(sessionId, payload),
    onRecordStateChange: (rec) => {
      if (rec?.sessionId) scheduleClusterRefresh(rec.sessionId);
    },
    onPatrolAnomaly: async (record, decision, round) => {
      if (!record?.sessionId) return { delivered: false };
      const msgBody = String(decision?.messageToMain ?? '').trim();
      if (!msgBody) return { delivered: false };
      const isBot = record.patrol?.trigger === 'turn_end';
      const goal = record.participants?.[0]?.task || record.sharedGoal || record.topic;
      const roundNo = round || record.patrol?.runCount || 1;
      const header = isBot
        ? `[自动推进 Bot · ${roundNo ? `第 ${roundNo} 步` : '下一步'}任务安排]`
        : `[定时巡检 · ${roundNo ? `第 ${roundNo} 次巡检` : '巡检'}跟进提醒]`;
      const prompt = [
        header,
        goal ? `${isBot ? '推进目标' : '巡检目标'}：${goal}` : '',
        '',
        msgBody,
      ].filter(Boolean).join('\n');
      const delivery = await deliverMessageToSession(record.sessionId, prompt, {
        allowInjectWhenBusy: true,
        checkpoint: { debateId: record.id, kind: isBot ? 'bot' : 'patrol', round: roundNo, excerpt: msgBody.slice(0, 120) },
      });
      return {
        ...delivery,
        header,
        excerpt: msgBody.slice(0, 120),
        deliveredAt: new Date().toISOString(),
      };
    },
  });

  // Defer startup scan of already-open main sessions off the synchronous Host boot tick.
  let startupRehydrateDisposed = false;
  const startupRehydrateTimer = setImmediate(() => {
    if (startupRehydrateDisposed) return;
    try {
      const sessionsSvc = readService(ctx, 'sessions');
      const iter = typeof sessionsSvc?.values === 'function'
        ? sessionsSvc.values()
        : (typeof sessionsSvc?.list === 'function' ? sessionsSvc.list() : null);
      if (iter && typeof iter[Symbol.iterator] === 'function') {
        for (const item of iter) {
          const sess = Array.isArray(item) ? item[1] : item;
          if (sess?.header?.origin === 'subagent') continue;
          const sid = sess?.header?.id;
          const scwd = sess?.header?.cwd;
          if (scwd) {
            void debateEngine.rehydrateWorkspacePatrols(scwd, sid).catch(() => { /* ignore */ });
          }
        }
      }
    } catch {
      // Ignore optional startup scan failure.
    }
  });
  startupRehydrateTimer?.unref?.();

  const supervisorEngine = new SupervisorEngine({
    ctx,
    globalDir,
    readDefaultStepAuditInterval,
    resolveSessionAgent,
    resolveSessionCwd,
    onEvent: (sessionId, payload) => sseHub.publish(sessionId, payload),
  });

  const storageOpts = globalDir ? { globalDir } : {};
  const MAX_PENDING_COLD_DISCOVERY = 256;
  const cachedClusterBySession = new Map();
  const pendingColdDiscoverySessions = new Set();
  const flushingHandoffSessions = new Set();

  const markPendingColdDiscovery = (sid) => {
    if (!sid) return;
    if (pendingColdDiscoverySessions.has(sid)) pendingColdDiscoverySessions.delete(sid);
    pendingColdDiscoverySessions.add(sid);
    while (pendingColdDiscoverySessions.size > MAX_PENDING_COLD_DISCOVERY) {
      const oldest = pendingColdDiscoverySessions.values().next().value;
      if (oldest === undefined) break;
      pendingColdDiscoverySessions.delete(oldest);
    }
  };

  const serializeTriggerRecord = (r, targetSid) => {
    const isBot = r.patrol.trigger === 'turn_end';
    const running = Boolean(debateEngine.activeRuns.has(r.id) && r.phase !== 'paused');
    return {
      id: r.id,
      sessionId: r.sessionId || targetSid,
      kind: isBot ? 'bot' : 'patrol',
      isBot,
      topic: r.topic || '',
      title: r.topic || '',
      enabled: Boolean(r.patrol.enabled),
      patrolEnabled: Boolean(r.patrol.enabled),
      running,
      runCount: r.patrol.runCount || 0,
      patrolRunCount: r.patrol.runCount || 0,
      maxRuns: r.patrol.maxRuns || 0,
      patrolMaxRuns: r.patrol.maxRuns || 0,
      intervalMinutes: r.patrol.intervalMinutes || 60,
      nextRunAt: r.patrol.nextRunAt || null,
      lastVerdict: r.patrol.lastVerdict || null,
      targetChannel: r.patrol.targetChannel || 'main',
      targetDebateId: r.patrol.targetDebateId || '',
    };
  };

  const refreshUnitLiveState = (unit, sessionsService) => {
    const sub = lineageTracker.getCompanionSubtree(unit.id, sessionsService);
    const memSup = supervisorEngine.getSessionStatus(unit.id);
    const prevSup = unit.companions?.supervise || {};
    const prevTriggers = Array.isArray(unit.companions?.triggers) ? unit.companions.triggers : [];
    const triggerMap = new Map(prevTriggers.map(tr => [tr.id, tr]));
    for (const rec of debateEngine.patrolRecords.values()) {
      if (!rec?.patrol || rec.sessionId !== unit.id) continue;
      triggerMap.set(rec.id, serializeTriggerRecord(rec, unit.id));
    }
    const refreshedTriggers = [...triggerMap.values()].slice(0, 10);
    const prevGroups = Array.isArray(unit.companions?.groups) ? unit.companions.groups : [];
    const groupMap = new Map(prevGroups.map(g => [g.id, g]));
    for (const run of debateEngine.activeRuns.values()) {
      const r = run?.record;
      if (!r?.id || r.patrol || isMultiSessionConvergedRecord(r)) continue;
      if (r.sessionId === unit.id) {
        groupMap.set(r.id, summarizeDebateRecord(r, { debateEngine, prevItem: groupMap.get(r.id) }));
      }
    }
    const refreshedGroups = [...groupMap.values()].map((g) => {
      const liveRun = debateEngine.activeRuns.get(g.id)?.record;
      return liveRun ? summarizeDebateRecord(liveRun, { debateEngine, prevItem: g }) : g;
    });
    return {
      ...unit,
      isTurnActive: Boolean(sub.node?.isTurnActive ?? unit.isTurnActive),
      turnCount: sub.node?.turnCount || unit.turnCount || 0,
      recentTools: (sub.node?.recentTools?.length ? sub.node.recentTools : unit.recentTools) || [],
      companions: {
        ...(unit.companions || {}),
        triggers: refreshedTriggers,
        sidechats: sub.sidechats,
        subagents: sub.subagents,
        groups: refreshedGroups,
        supervise: {
          ...prevSup,
          ...memSup,
          lastVerdict: memSup.lastVerdict && memSup.lastVerdict !== 'IDLE'
            ? memSup.lastVerdict
            : (prevSup.lastVerdict || 'IDLE'),
          contractObjective: prevSup.contractObjective || '',
          sourceDebateId: prevSup.sourceDebateId || '',
        },
      },
    };
  };

  const getSyncSessionOrchestration = (sessionId, scope = ctx) => {
    const cachedCanonical = cachedClusterBySession.get(sessionId) || [];
    const sessionsService = readService(scope, 'sessions');
    const refreshedCanonical = cachedCanonical.map(u => refreshUnitLiveState(u, sessionsService));
    const refreshedPeers = refreshedCanonical.filter(u => !u.isCurrent);
    return lineageTracker.getSnapshot(sessionId, {
      ctx: scope,
      debateEngine,
      peerMains: refreshedPeers,
      canonicalMainSessions: refreshedCanonical,
    });
  };

  const buildSessionOrchestration = async (sessionId, {
    cwd = '',
    recentDebates = null,
    clientHints = [],
    clientCompanionHints = [],
    webScope = ctx,
    skipColdDiscovery = false,
  } = {}) => {
    if (!sessionId) {
      return { main: null, sidechats: [], subagents: [], peerMains: [], canonicalMainSessions: [], events: [] };
    }
    const scope = webScope || ctx;
    if (Array.isArray(clientCompanionHints) && clientCompanionHints.length > 0) {
      lineageTracker.ingestSubtreeDescriptors(clientCompanionHints);
    }
    const resolvedCwd = cwd || (await resolveSessionCwdWithColdFallback(scope, sessionId, {
      lineageNodes: lineageTracker.nodes,
      clientHints,
    }));
    const mainWsMeta = resolveWorkspaceMeta(scope, { sessionId, cwd: resolvedCwd });
    const debates = Array.isArray(recentDebates)
      ? recentDebates
      : await listSessionDebateRecords(resolvedCwd, sessionId, { limit: 15, ...storageOpts });

    /** targetSessionId -> { linkedDebateIds: Set, seatHints: object, receipt: object } */
    const sessionBuckets = new Map();
    const upsertSessionBucket = (targetSid, debateRec) => {
      if (!targetSid) return;
      let bucket = sessionBuckets.get(targetSid);
      if (!bucket) {
        bucket = { linkedDebateIds: new Set(), seatHints: null, receipt: null };
        sessionBuckets.set(targetSid, bucket);
      }
      if (debateRec?.id) bucket.linkedDebateIds.add(debateRec.id);
      const seat = (debateRec?.participants || []).find(p => p?.linkedSessionId === targetSid);
      if (seat && !bucket.seatHints) bucket.seatHints = seat;
      const recReceipt = debateRec?.handoffReceipts?.[targetSid];
      if (recReceipt && !bucket.receipt) {
        bucket.receipt = { ...recReceipt, debateId: debateRec.id };
      }
    };

    const allCandidateDebates = [
      ...[...debateEngine.activeRuns.values()].map(r => r.record).filter(Boolean),
      ...debates,
    ];
    const seenDebateIds = new Set();
    const orderedSessionIds = [];
    const pushOrderedSid = (sid) => {
      const clean = String(sid ?? '').trim();
      if (clean && !orderedSessionIds.includes(clean)) orderedSessionIds.push(clean);
    };

    for (const d of allCandidateDebates) {
      if (!d?.id || d.patrol || seenDebateIds.has(d.id)) continue;
      seenDebateIds.add(d.id);
      if (!isMultiSessionConvergedRecord(d) || !doesRecordInvolveSession(d, sessionId)) continue;
      if (d.sessionId) pushOrderedSid(d.sessionId);
      for (const p of (d.participants || [])) {
        if (p?.linkedSessionId) pushOrderedSid(p.linkedSessionId);
      }
      for (const sid of (d.linkedSessionIds || [])) {
        pushOrderedSid(sid);
      }
      for (const sid of debateEngine.collectParticipatingSessionIds(d)) {
        pushOrderedSid(sid);
        upsertSessionBucket(sid, d);
      }
    }

    const hasConvergence = orderedSessionIds.length >= 2;
    if (!skipColdDiscovery) {
      pendingColdDiscoverySessions.delete(sessionId);
      const coldSubtree = await discoverColdSubtreeSessions(
        scope,
        hasConvergence ? orderedSessionIds : [sessionId],
        { knownIds: lineageTracker.nodes },
      ).catch(() => []);
      if (coldSubtree.length > 0) {
        lineageTracker.ingestSubtreeDescriptors(coldSubtree);
      }
    } else {
      markPendingColdDiscovery(sessionId);
    }

    const pendingItems = hasConvergence ? await readPendingHandoffs(storageOpts) : [];
    const sessionsService = readService(scope, 'sessions');
    const projections = readService(scope, 'sessionProjections');
    const peerRecordsByCwd = new Map();
    const contractByCwd = new Map();

    const readCachedWorkspaceDebates = async (unitCwd) => {
      if (!unitCwd) return [];
      const wsCacheKey = computeWorkspaceKey(unitCwd) || unitCwd;
      if (!peerRecordsByCwd.has(wsCacheKey)) {
        peerRecordsByCwd.set(wsCacheKey, await listDebateRecords(unitCwd, 60).catch(() => []));
      }
      return peerRecordsByCwd.get(wsCacheKey) || [];
    };

    const readCachedWorkspaceContract = async (unitCwd) => {
      if (!unitCwd) return null;
      const wsCacheKey = computeWorkspaceKey(unitCwd) || unitCwd;
      if (!contractByCwd.has(wsCacheKey)) {
        contractByCwd.set(wsCacheKey, await readActiveContract(unitCwd).catch(() => null));
      }
      return contractByCwd.get(wsCacheKey) || null;
    };

    const canonicalMainSessions = hasConvergence
      ? await Promise.all(orderedSessionIds.slice(0, 10).map(async (targetSid, canonicalIndex) => {
        const bucket = sessionBuckets.get(targetSid) || null;
        const [{ events, isLive, header }, rawUnitCwd] = await Promise.all([
          readSessionEventsWithColdFallback(scope, targetSid),
          targetSid === sessionId && resolvedCwd
            ? resolvedCwd
            : resolveSessionCwdWithColdFallback(scope, targetSid, {
              lineageNodes: lineageTracker.nodes,
              clientHints,
            }),
        ]);
        const unitCwd = rawUnitCwd || header?.cwd || '';
        const wsMeta = resolveWorkspaceMeta(scope, { sessionId: targetSid, cwd: unitCwd });
        const effectiveWsKey = wsMeta.workspaceKey || bucket?.seatHints?.workspaceKey || '';
        const effectiveWsLabel = (wsMeta.workspaceLabel && wsMeta.workspaceLabel !== 'workspace')
          ? wsMeta.workspaceLabel
          : (bucket?.seatHints?.workspaceLabel || wsMeta.workspaceLabel || 'workspace');
        const isSameWorkspace = Boolean(
          mainWsMeta.workspaceKey && effectiveWsKey && mainWsMeta.workspaceKey === effectiveWsKey,
        );

        const subTree = lineageTracker.getCompanionSubtree(targetSid, sessionsService);
        const evSummary = events.length > 0 ? summarizeMainSessionEvents(events) : null;
        const cleanSeatName = String(bucket?.seatHints?.sessionTitle || bucket?.seatHints?.name || '')
          .replace(/^\[[^\]]+\]\s*/, '')
          .trim();
        const title = subTree.node?.title
          || String(header?.title || '').trim()
          || (events.length > 0 ? extractTitleFromEvents(events) : '')
          || cleanSeatName
          || '';

        const [unitDebates, unitContract, unitAudits] = await Promise.all([
          readCachedWorkspaceDebates(unitCwd),
          readCachedWorkspaceContract(unitCwd),
          unitCwd ? readAuditRecords(unitCwd, targetSid, 1).catch(() => []) : [],
        ]);

        const triggerMap = new Map();
        for (const rec of debateEngine.patrolRecords.values()) {
          if (rec?.patrol && rec.sessionId === targetSid) triggerMap.set(rec.id, rec);
        }
        for (const rec of unitDebates) {
          if (!rec?.patrol || triggerMap.has(rec.id)) continue;
          if (rec.sessionId === targetSid || (!rec.sessionId && targetSid === sessionId)) {
            triggerMap.set(rec.id, rec);
          }
        }
        const sortedTriggers = [...triggerMap.values()].sort(
          (a, b) => (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0),
        );
        const triggers = sortedTriggers.slice(0, 10).map(r => serializeTriggerRecord(r, targetSid));

        // Gather this participating session's own single-session group chats (`localGroups`)
        const localGroupMap = new Map();
        for (const run of debateEngine.activeRuns.values()) {
          const r = run?.record;
          if (!r?.id || r.patrol || isMultiSessionConvergedRecord(r)) continue;
          if (r.sessionId === targetSid) localGroupMap.set(r.id, r);
        }
        for (const rec of unitDebates) {
          if (!rec?.id || rec.patrol || isMultiSessionConvergedRecord(rec) || localGroupMap.has(rec.id)) continue;
          if (rec.sessionId === targetSid || (!rec.sessionId && targetSid === sessionId)) {
            localGroupMap.set(rec.id, rec);
          }
        }
        const groups = [...localGroupMap.values()]
          .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0))
          .slice(0, 8)
          .map(r => summarizeDebateRecord(r, { debateEngine }));

        const supMem = supervisorEngine.getSessionStatus(targetSid);
        const latestAudit = Array.isArray(unitAudits) && unitAudits.length > 0 ? unitAudits[0] : null;
        const effectiveVerdict = supMem.lastVerdict && supMem.lastVerdict !== 'IDLE'
          ? supMem.lastVerdict
          : (latestAudit?.verdict || 'IDLE');
        const supervise = {
          ...supMem,
          lastVerdict: effectiveVerdict,
          contractObjective: unitContract?.objective || '',
          sourceDebateId: unitContract?.sourceDebateId || '',
          triggeredDimensions: Array.isArray(latestAudit?.triggeredDimensions) ? latestAudit.triggeredDimensions : [],
        };

        const liveSess = sessionsService?.get?.(targetSid);
        const projPlanActive = liveSess
          ? Boolean(projections?.snapshot?.(liveSess, ['plan'])?.values?.plan?.active)
          : false;
        const gate = debateEngine.getTurnGateState(targetSid);

        const pendingHit = pendingItems.find(x => x.targetSessionId === targetSid);
        const handoffReceipt = pendingHit
          ? {
            status: 'queued',
            mode: 'pending-wake',
            pendingId: pendingHit.id,
            debateId: pendingHit.debateId,
            summary: pendingHit.summary || '',
            at: pendingHit.createdAt,
          }
          : (bucket?.receipt || null);

        return {
          id: targetSid,
          isCurrent: targetSid === sessionId,
          canonicalIndex,
          title,
          workspaceKey: effectiveWsKey,
          workspaceLabel: effectiveWsLabel,
          isSameWorkspace,
          isLive,
          isTurnActive: evSummary ? evSummary.isTurnActive : Boolean(subTree.node?.isTurnActive),
          turnCount: evSummary && evSummary.turnCount > 0 ? evSummary.turnCount : (subTree.node?.turnCount || 0),
          lastEndReason: evSummary?.lastEndReason || subTree.node?.lastEndReason || '',
          recentTools: (evSummary?.recentTools?.length ? evSummary.recentTools : subTree.node?.recentTools) || [],
          askedUser: Boolean(gate.askedUser),
          exitedPlan: Boolean(gate.exitedPlan),
          planActive: Boolean(projPlanActive || gate.planActive),
          botPending: Boolean(gate.botPending),
          linkedDebateIds: bucket ? [...bucket.linkedDebateIds] : [],
          handoffReceipt,
          updatedAt: subTree.node?.updatedAt || header?.createdAt || null,
          companions: {
            triggers,
            sidechats: subTree.sidechats,
            subagents: subTree.subagents,
            groups,
            supervise,
          },
        };
      }))
      : [];

    const peerMains = canonicalMainSessions.filter(m => !m.isCurrent);

    if (cachedClusterBySession.size >= 128 && !cachedClusterBySession.has(sessionId)) {
      const oldest = cachedClusterBySession.keys().next().value;
      if (oldest) cachedClusterBySession.delete(oldest);
    }
    cachedClusterBySession.set(sessionId, canonicalMainSessions);

    const snap = lineageTracker.getSnapshot(sessionId, {
      ctx: scope,
      debateEngine,
      peerMains,
      canonicalMainSessions,
    });
    if (snap.main) {
      if (mainWsMeta.workspaceKey) {
        snap.main.workspaceKey = mainWsMeta.workspaceKey;
        snap.main.workspaceLabel = mainWsMeta.workspaceLabel;
      }
      const selfCanonical = canonicalMainSessions.find(m => m.isCurrent);
      if (selfCanonical) {
        if (!snap.main.title && selfCanonical.title) snap.main.title = selfCanonical.title;
        if (selfCanonical.handoffReceipt) snap.main.handoffReceipt = selfCanonical.handoffReceipt;
      }
    }
    return snap;
  };

  const collectClusterSessionIds = (seedSessionId, extraSessionIds = []) => {
    const notifySet = new Set();
    if (seedSessionId) notifySet.add(seedSessionId);
    for (const sid of extraSessionIds) {
      if (sid) notifySet.add(sid);
    }
    const cached = seedSessionId ? cachedClusterBySession.get(seedSessionId) : null;
    if (Array.isArray(cached)) {
      for (const unit of cached) {
        if (unit?.id) notifySet.add(unit.id);
      }
    }
    for (const run of debateEngine.activeRuns.values()) {
      if (!run?.record || !isMultiSessionConvergedRecord(run.record)) continue;
      if (seedSessionId && doesRecordInvolveSession(run.record, seedSessionId)) {
        for (const sid of debateEngine.collectParticipatingSessionIds(run.record)) {
          notifySet.add(sid);
        }
      }
    }
    return notifySet;
  };

  const hasClusterSubscribers = (seedSessionId, extraSessionIds = []) => {
    if (sseHub.hasSubscribers(seedSessionId)) return true;
    const clusterIds = collectClusterSessionIds(seedSessionId, extraSessionIds);
    for (const sid of clusterIds) {
      if (sseHub.hasSubscribers(sid)) return true;
    }
    return false;
  };

  const publishOrchestrationCluster = async (seedSessionId, extraSessionIds = [], webScope = ctx) => {
    const notifySet = collectClusterSessionIds(seedSessionId, extraSessionIds);
    const subscribedSids = [...notifySet].filter(sid => sseHub.hasSubscribers(sid));
    if (subscribedSids.length === 0) return;
    await Promise.all(subscribedSids.map(async (sid) => {
      const orch = await buildSessionOrchestration(sid, { webScope }).catch(() => getSyncSessionOrchestration(sid, webScope));
      sseHub.publish(sid, { type: 'orchestration/session', sessionOrchestration: orch });
    }));
  };

  scheduleClusterRefresh = (seedSessionId) => {
    const sid = String(seedSessionId ?? '').trim();
    if (!sid || debateEngine.disposed) return;
    const prev = clusterRefreshTimers.get(sid);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      clusterRefreshTimers.delete(sid);
      if (debateEngine.disposed) return;
      void publishOrchestrationCluster(sid).catch(() => {});
    }, 65);
    timer.unref?.();
    clusterRefreshTimers.set(sid, timer);
  };

  const resolveDebateSnapshotAcrossCluster = async (cwd, sessionId, explicitDebateId = '') => {
    const snap = await debateEngine.getSessionDebateSnapshot(cwd, sessionId, explicitDebateId);
    if (!explicitDebateId || snap?.id === explicitDebateId) return snap;
    const cachedUnits = sessionId ? cachedClusterBySession.get(sessionId) : null;
    if (Array.isArray(cachedUnits)) {
      for (const u of cachedUnits) {
        if (!u?.id || u.id === sessionId) continue;
        const peerCwd = await resolveSessionCwd(u.id);
        if (!peerCwd) continue;
        const peerLoaded = await readDebateRecord(peerCwd, explicitDebateId);
        if (peerLoaded) return peerLoaded;
      }
    }
    return snap;
  };

  const flushPendingHandoffsForSession = async (targetSessionId) => {
    const sid = String(targetSessionId ?? '').trim();
    if (!sid || flushingHandoffSessions.has(sid)) return [];
    if (!mayHavePendingHandoffs(sid, storageOpts)) return [];
    const agent = await resolveSessionAgent(sid);
    if (!agent) return [];

    flushingHandoffSessions.add(sid);
    try {
      const allPending = await readPendingHandoffs(storageOpts);
      if (!allPending.some(it => it.targetSessionId === sid)) return [];

      const consumed = await consumePendingHandoffsForSession(sid, storageOpts);
      const flushed = [];
      for (const item of consumed) {
        const delivery = await deliverMessageToSession(sid, item.prompt, { allowInjectWhenBusy: true });
        if (!delivery.delivered && delivery.mode === 'no-agent') {
          await enqueuePendingHandoff(item, storageOpts);
          continue;
        }
        lineageTracker.recordHandoff(sid, {
          debateId: item.debateId || '',
          topic: item.topic || '',
          delivered: delivery.delivered,
          mode: delivery.mode,
        });
        if (delivery.delivered && item.debateId) {
          const targetCwd = await resolveSessionCwd(sid);
          const rec = debateEngine.activeRuns.get(item.debateId)?.record
            || (targetCwd ? await readDebateRecord(targetCwd, item.debateId) : null)
            || (await readConvergedDebateMirror(item.debateId, storageOpts));
          if (rec) {
            rec.handoffReceipts = {
              ...(rec.handoffReceipts || {}),
              [sid]: {
                status: 'delivered',
                mode: delivery.mode,
                flushedFromQueue: true,
                at: new Date().toISOString(),
              },
            };
            rec.updatedAt = new Date().toISOString();
            await debateEngine.persistRecordAcrossParticipatingWorkspaces(rec, targetCwd);
            debateEngine.emitForRecord(rec, 'debate/state', {
              debateId: rec.id,
              phase: rec.phase,
              record: rec,
            });
          }
        }
        flushed.push({ ...item, delivered: delivery.delivered, mode: delivery.mode });
      }
      if (flushed.length > 0) {
        await publishOrchestrationCluster(sid);
      }
      return flushed;
    } finally {
      flushingHandoffSessions.delete(sid);
    }
  };

  const cancelPendingHandoff = async ({
    sessionId = '',
    cwd = '',
    pendingId = '',
    targetSessionId = '',
    debateId = '',
  } = {}) => {
    const existing = await readPendingHandoffs(storageOpts);
    const matched = existing.find((x) => {
      if (pendingId && x.id === pendingId) return true;
      if (targetSessionId && debateId && x.targetSessionId === targetSessionId && x.debateId === debateId) return true;
      return false;
    });
    const removed = await removePendingHandoff({ id: pendingId, targetSessionId, debateId }, storageOpts);
    const effectiveDebateId = debateId || matched?.debateId || '';
    const effectiveTargetSid = targetSessionId || matched?.targetSessionId || '';
    const resolvedCwd = cwd || (sessionId ? await resolveSessionCwd(sessionId) : '');

    let activeDebate = null;
    if (effectiveDebateId) {
      activeDebate = debateEngine.activeRuns.get(effectiveDebateId)?.record
        || (resolvedCwd ? await readDebateRecord(resolvedCwd, effectiveDebateId) : null)
        || (await readConvergedDebateMirror(effectiveDebateId, storageOpts));
      if (activeDebate && effectiveTargetSid && activeDebate.handoffReceipts?.[effectiveTargetSid]?.status === 'queued') {
        const nextReceipts = { ...activeDebate.handoffReceipts };
        delete nextReceipts[effectiveTargetSid];
        activeDebate.handoffReceipts = nextReceipts;
        activeDebate.updatedAt = new Date().toISOString();
        await debateEngine.persistRecordAcrossParticipatingWorkspaces(activeDebate, resolvedCwd);
        debateEngine.emitForRecord(activeDebate, 'debate/state', {
          debateId: activeDebate.id,
          phase: activeDebate.phase,
          record: activeDebate,
        });
      }
    }

    const pendingHandoffs = await readPendingHandoffs(storageOpts);
    const affectedSids = activeDebate ? debateEngine.collectParticipatingSessionIds(activeDebate) : [];
    await publishOrchestrationCluster(sessionId, [effectiveTargetSid, ...affectedSids]);
    return { ok: true, removed, activeDebate, pendingHandoffs };
  };

  const handoffDebateToSession = async ({ sessionId, cwd, debateId = '', targetSessionIds } = {}) => {
    const resolvedCwd = cwd || (await resolveSessionCwd(sessionId));
    const debate = (debateId && debateEngine.activeRuns.get(debateId)?.record)
      || (debateId && resolvedCwd ? await readDebateRecord(resolvedCwd, debateId) : null)
      || (debateId ? await readConvergedDebateMirror(debateId, storageOpts) : null)
      || (await debateEngine.getSessionDebateSnapshot(resolvedCwd, sessionId, debateId));

    const explicitTargets = Array.isArray(targetSessionIds)
      ? [...new Set(targetSessionIds.map(s => String(s ?? '').trim()).filter(Boolean))]
      : [];
    const targets = explicitTargets.length > 0
      ? explicitTargets
      : (sessionId ? [sessionId] : []);

    const nowIso = new Date().toISOString();
    const results = [];
    let receiptsMutated = false;

    for (const targetSid of targets) {
      const prompt = buildHandoffExecutionPrompt(debate, { targetSessionId: targetSid });
      const matchedAction = debate?.synthesis?.sessionActions?.find(a => a?.sessionId === targetSid);
      const seat = debate?.participants?.find(p => p?.linkedSessionId === targetSid);
      const wsLabel = matchedAction?.workspaceLabel || seat?.workspaceLabel || '';
      const sessTitle = matchedAction?.sessionTitle || seat?.sessionTitle || seat?.name || '';

      const delivery = await deliverMessageToSession(targetSid, prompt, { allowInjectWhenBusy: true });
      if (delivery.delivered) {
        await removePendingHandoff(
          { targetSessionId: targetSid, debateId: debate?.id || debateId || '' },
          storageOpts,
        );
        if (debate) {
          debate.handoffReceipts = {
            ...(debate.handoffReceipts || {}),
            [targetSid]: { status: 'delivered', mode: delivery.mode, at: nowIso },
          };
          receiptsMutated = true;
        }
        lineageTracker.recordHandoff(targetSid, {
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          delivered: true,
          mode: delivery.mode,
        });
        results.push({ sessionId: targetSid, delivered: true, queued: false, mode: delivery.mode, prompt });
      } else if (delivery.mode === 'no-agent') {
        const queued = await enqueuePendingHandoff({
          targetSessionId: targetSid,
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          workspaceLabel: wsLabel,
          sessionTitle: sessTitle,
          summary: matchedAction?.summary || '',
          prompt,
          createdAt: nowIso,
        }, storageOpts);
        if (debate) {
          debate.handoffReceipts = {
            ...(debate.handoffReceipts || {}),
            [targetSid]: {
              status: 'queued',
              mode: 'pending-wake',
              pendingId: queued?.id || '',
              at: nowIso,
            },
          };
          receiptsMutated = true;
        }
        lineageTracker.recordHandoff(targetSid, {
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          delivered: false,
          mode: 'pending-wake',
        });
        results.push({
          sessionId: targetSid,
          delivered: false,
          queued: true,
          mode: 'pending-wake',
          pendingId: queued?.id || '',
          prompt,
        });
      } else {
        lineageTracker.recordHandoff(targetSid, {
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          delivered: false,
          mode: delivery.mode,
        });
        results.push({ sessionId: targetSid, delivered: false, queued: false, mode: delivery.mode, prompt });
      }
    }

    if (debate && receiptsMutated) {
      debate.updatedAt = nowIso;
      await debateEngine.persistRecordAcrossParticipatingWorkspaces(debate, resolvedCwd);
      debateEngine.emitForRecord(debate, 'debate/state', {
        debateId: debate.id,
        phase: debate.phase,
        record: debate,
      });
    }

    const debateParticipating = debate ? debateEngine.collectParticipatingSessionIds(debate) : [];
    await publishOrchestrationCluster(sessionId, [...targets, ...debateParticipating]);

    const primary = results.find(r => r.sessionId === sessionId) || results[0] || {
      delivered: false,
      queued: false,
      mode: 'empty',
      prompt: buildHandoffExecutionPrompt(debate),
    };
    const deliveredCount = results.filter(r => r.delivered).length;
    const queuedCount = results.filter(r => r.queued).length;
    const pendingHandoffs = await readPendingHandoffs(storageOpts);

    return {
      ok: true,
      delivered: primary.delivered,
      queued: primary.queued,
      mode: primary.mode,
      prompt: primary.prompt,
      deliveredCount,
      queuedCount,
      results: results.map(({ prompt: _p, ...rest }) => rest),
      activeDebate: debate || null,
      pendingHandoffs,
    };
  };

  const listSessionsForOrchestration = async ({ sessionId = '', cwd = '', clientHints = [], webScope = ctx } = {}) => {
    const resolvedCwd = cwd || (sessionId ? await resolveSessionCwd(sessionId) : '');
    return listCandidateMainSessions(webScope || ctx, {
      currentSessionId: sessionId,
      currentCwd: resolvedCwd,
      lineageNodes: lineageTracker.nodes,
      clientHints,
    });
  };

  const disposeAll = () => {
    startupRehydrateDisposed = true;
    clearImmediate(startupRehydrateTimer);
    clearClusterRefreshTimers();
    debateEngine.disposeAll();
    supervisorEngine.disposeAll();
    lineageTracker.nodes.clear();
    cachedClusterBySession.clear();
    pendingColdDiscoverySessions.clear();
    flushingHandoffSessions.clear();
    sseHub.closeAll();
  };

  return {
    sseHub,
    lineageTracker,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    resolveSessionAgent,
    handoffDebateToSession,
    hasPendingHandoffsForSession: sid => Boolean(sid && mayHavePendingHandoffs(sid, storageOpts)),
    flushPendingHandoffsForSession,
    cancelPendingHandoff,
    buildSessionOrchestration,
    getSyncSessionOrchestration,
    hasClusterSubscribers,
    publishOrchestrationCluster,
    hasPendingColdDiscovery: sessionId => pendingColdDiscoverySessions.has(sessionId),
    scheduleClusterRefresh,
    clearClusterRefreshTimers,
    disposeAll,
    resolveDebateSnapshotAcrossCluster,
    listSessionsForOrchestration,
  };
}
