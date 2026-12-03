import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { useDocumentVisible, useElementInView } from '@local/dsh-better-shared/stage-modal';
import { NovelOrchestrationSurface, buildOrchestrationModel, openOrchestrationNode } from './orch-views.jsx';
import { formatShortTime, isDebatePhaseRunning, useDismissiblePopover } from './shared.jsx';
import { WorkflowCanvas } from './WorkflowCanvas.jsx';

const EMPTY_ORCH_LIST = Object.freeze([]);
const ORCH_MODE_STORAGE_KEY = 'dsh-automation:v1:orch-view-mode';
const ORCH_COLOR_STORAGE_KEY = 'dsh-automation:v1:orch-color-mode';
const VALID_ORCH_MODES = new Set(['metro', 'synapse', 'graph']);

function readInitialOrchMode(explicitMode) {
  if (explicitMode && VALID_ORCH_MODES.has(explicitMode)) return explicitMode;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(ORCH_MODE_STORAGE_KEY);
      if (saved && VALID_ORCH_MODES.has(saved)) return saved;
    }
  } catch {
    // Ignore storage read restrictions.
  }
  return 'metro';
}

function persistOrchMode(mode) {
  try {
    if (typeof window !== 'undefined' && window.localStorage && VALID_ORCH_MODES.has(mode)) {
      window.localStorage.setItem(ORCH_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage write restrictions.
  }
}

function readInitialColorful(explicitColorful) {
  if (typeof explicitColorful === 'boolean') return explicitColorful;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(ORCH_COLOR_STORAGE_KEY);
      if (saved === 'mono') return false;
      if (saved === 'color') return true;
    }
  } catch {
    // Ignore storage read restrictions.
  }
  return true;
}

function persistColorful(colorful) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(ORCH_COLOR_STORAGE_KEY, colorful ? 'color' : 'mono');
    }
  } catch {
    // Ignore storage write restrictions.
  }
}

export const OrchestrationView = memo(function OrchestrationView({
  t,
  sessionId = '',
  busy,
  defaultOrchMode,
  defaultColorful,
  initialFocusedDomainId = '',
  customNodePos = {},
  setCustomNodePos,
  activeCollabId,
  activeAutoId,
  recentDebates,
  sessionOrch,
  superviseState,
  activeVerdict,
  contractObjective,
  activeContractMeta,
  recentAudits,
  onOpenCollab,
  onOpenAuto,
  onOpenSidechat,
  onOpenSubagent,
  onLocateMainCheckpoint,
  onOpenQuickSetup,
  onOpenSupervise,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
}) {
  const [viewMode, setViewMode] = useState(() => readInitialOrchMode(defaultOrchMode));
  const [colorful, setColorful] = useState(() => readInitialColorful(defaultColorful));
  const [activeOnly, setActiveOnly] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const subbarRef = useRef(null);
  const orchShellRef = useRef(null);
  const docVisible = useDocumentVisible();
  const shellInView = useElementInView(orchShellRef);
  const animPaused = !docVisible || !shellInView;
  useDismissiblePopover(quickAddOpen, setQuickAddOpen, subbarRef);

  const selectViewMode = useCallback((nextMode) => {
    setViewMode(nextMode);
    persistOrchMode(nextMode);
  }, []);

  const toggleColorful = useCallback(() => {
    setColorful((prev) => {
      const next = !prev;
      persistColorful(next);
      return next;
    });
  }, []);

  const mainInfo = sessionOrch?.main || null;
  const effectiveSessionId = sessionId || mainInfo?.id || '';
  const allTriggerItems = useMemo(
    () => recentDebates.filter(d => d.isPatrol),
    [recentDebates],
  );
  const triggerItems = useMemo(
    () => allTriggerItems.filter(d => (!d.sessionId || !effectiveSessionId || d.sessionId === effectiveSessionId)),
    [allTriggerItems, effectiveSessionId],
  );
  const clusterSessionIds = useMemo(() => {
    const ids = new Set();
    if (effectiveSessionId) ids.add(effectiveSessionId);
    for (const p of (sessionOrch?.peerMains || [])) {
      if (p?.id) ids.add(p.id);
    }
    for (const c of (sessionOrch?.canonicalMainSessions || [])) {
      if (c?.id) ids.add(c.id);
    }
    return ids;
  }, [effectiveSessionId, sessionOrch?.peerMains, sessionOrch?.canonicalMainSessions]);

  const groupItems = useMemo(
    () => recentDebates.filter(d => !d.isPatrol && (
      !d.sessionId
      || !effectiveSessionId
      || d.sessionId === effectiveSessionId
      || (Array.isArray(d.linkedSessionIds) && d.linkedSessionIds.includes(effectiveSessionId))
      || (
        Array.isArray(d.linkedSessionIds)
        && d.linkedSessionIds.length >= 2
        && d.linkedSessionIds.some(sid => clusterSessionIds.has(sid))
      )
    )),
    [recentDebates, effectiveSessionId, clusterSessionIds],
  );
  const contractSourceId = activeContractMeta?.sourceDebateId || '';

  const sidechats = sessionOrch?.sidechats || EMPTY_ORCH_LIST;
  const subagents = sessionOrch?.subagents || EMPTY_ORCH_LIST;
  const peerMains = sessionOrch?.peerMains || EMPTY_ORCH_LIST;
  const canonicalMainSessions = sessionOrch?.canonicalMainSessions || EMPTY_ORCH_LIST;
  const mainVerdict = mainInfo?.isTurnActive
    ? 'PASS'
    : (mainInfo?.askedUser || mainInfo?.planActive || mainInfo?.exitedPlan)
      ? 'WARN'
      : 'IDLE';
  const mainStatusLabel = mainInfo?.isTurnActive
    ? t('orchMainRunning').replace('{turn}', String(mainInfo.turnCount || 1))
    : mainInfo?.askedUser
      ? t('orchMainYieldAsk')
      : (mainInfo?.planActive || mainInfo?.exitedPlan)
        ? t('orchMainYieldPlan')
        : mainInfo?.botPending
          ? t('orchMainBotPending')
          : t('orchMainIdle');

  const timelineEvents = useMemo(() => {
    const merged = [];
    for (const ev of sessionOrch?.events || []) {
      merged.push({
        id: ev.id,
        unit: ev.unit === 'sidechat' ? 'sidechat' : ev.unit === 'subagent' ? 'subagent' : 'main',
        text: ev.text,
        createdAt: ev.createdAt || '',
        debateId: ev.debateId || '',
        sidechatId: ev.sidechatId || '',
        subagentId: ev.subagentId || '',
        parentSession: ev.parentSession || '',
        isAuto: false,
      });
    }
    for (const d of recentDebates) {
      for (const m of d.milestones || []) {
        merged.push({
          id: m.id,
          unit: d.isBot ? 'bot' : d.isPatrol ? 'patrol' : 'group',
          text: m.text,
          createdAt: m.createdAt || d.updatedAt || '',
          debateId: m.linkedDebateId || m.debateId || d.id,
          mainCheckpoint: m.mainCheckpoint || null,
          isAuto: Boolean(d.isPatrol && !m.linkedDebateId),
        });
      }
    }
    for (const a of (recentAudits || []).slice(0, 10)) {
      merged.push({
        id: `audit_${a.id}`,
        unit: 'supervise',
        text: `[${a.verdict}] ${a.summary || ''}`,
        createdAt: a.timestamp || '',
        isSupervise: true,
      });
    }
    return merged
      .sort((x, y) => (Date.parse(y.createdAt || '') || 0) - (Date.parse(x.createdAt || '') || 0))
      .slice(0, 24);
  }, [sessionOrch?.events, recentDebates, recentAudits]);

  const latestMainCheckpoint = useMemo(
    () => timelineEvents.find(ev => ev.mainCheckpoint)?.mainCheckpoint || null,
    [timelineEvents],
  );

  const isNovelMode = viewMode === 'metro' || viewMode === 'synapse';

  const orchModel = useMemo(() => {
    if (!isNovelMode) return null;
    return buildOrchestrationModel({
      t,
      sessionId: effectiveSessionId,
      activeOnly,
      maxDonePerKind: 2,
      activeCollabId,
      activeAutoId,
      triggerItems,
      allTriggerItems,
      groupItems,
      mainInfo,
      mainVerdict,
      mainStatusLabel,
      sidechats,
      subagents,
      peerMains,
      canonicalMainSessions,
      canOpenSidechat: typeof onOpenSidechat === 'function',
      canOpenSubagent: typeof onOpenSubagent === 'function',
      canLocateCheckpoint: typeof onLocateMainCheckpoint === 'function',
      latestMainCheckpoint,
      superviseState,
      activeVerdict,
      contractObjective,
      contractSourceId,
      recentAudits,
    });
  }, [
    isNovelMode,
    t,
    effectiveSessionId,
    activeOnly,
    activeCollabId,
    activeAutoId,
    triggerItems,
    allTriggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    sidechats,
    subagents,
    peerMains,
    canonicalMainSessions,
    onOpenSidechat,
    onOpenSubagent,
    onLocateMainCheckpoint,
    latestMainCheckpoint,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    recentAudits,
  ]);

  const hasAnyCompletedInGraph = useMemo(() => {
    if (isNovelMode) return false;
    const isTrigDone = (it) => {
      const isLive = Boolean(it.running || it.patrolEnabled || it.enabled);
      const runCount = it.patrolRunCount ?? it.runCount ?? 0;
      const maxRuns = it.patrolMaxRuns ?? it.maxRuns ?? 0;
      return !isLive && (it.lastVerdict === 'DONE' || (maxRuns > 0 && runCount >= maxRuns));
    };
    const isChildDone = item => !item.isTurnActive && !['error', 'blocked', 'max-tokens', 'aborted'].includes(item.lastEndReason);
    const isGroupDone = g => !g.running && !isDebatePhaseRunning(g.phase) && g.phase !== 'paused' && ['completed', 'aborted'].includes(g.phase);
    return triggerItems.some(isTrigDone)
      || sidechats.some(isChildDone)
      || subagents.some(isChildDone)
      || groupItems.some(isGroupDone)
      || canonicalMainSessions.some(u => (
        (u.companions?.triggers || []).some(isTrigDone)
        || (u.companions?.sidechats || []).some(isChildDone)
        || (u.companions?.subagents || []).some(isChildDone)
        || (u.companions?.groups || []).some(isGroupDone)
      ));
  }, [isNovelMode, triggerItems, sidechats, subagents, groupItems, canonicalMainSessions]);

  const hasAnyCompleted = isNovelMode ? Boolean(orchModel?.hasAnyCompleted) : hasAnyCompletedInGraph;

  const handleOpenOrchNode = useCallback(node => openOrchestrationNode(node, {
    onOpenAuto,
    onOpenCollab,
    onOpenSupervise,
    onOpenSidechat,
    onOpenSubagent,
    onOpenQuickSetup,
    onLocateMainCheckpoint,
  }), [
    onOpenAuto,
    onOpenCollab,
    onOpenSupervise,
    onOpenSidechat,
    onOpenSubagent,
    onOpenQuickSetup,
    onLocateMainCheckpoint,
  ]);

  const unitLabelOf = (unit) => {
    if (unit === 'bot') return t('orchUnitBot');
    if (unit === 'patrol') return t('orchUnitPatrol');
    if (unit === 'sidechat') return t('orchUnitSidechat');
    if (unit === 'subagent') return t('orchUnitSub');
    if (unit === 'group') return t('orchUnitGroup');
    if (unit === 'supervise') return t('orchUnitSupervise');
    return t('orchUnitMain');
  };

  const unitRoleOf = (unit) => {
    if (unit === 'bot' || unit === 'patrol') return 'driver';
    if (unit === 'sidechat') return 'sidechat';
    if (unit === 'subagent') return 'subagent';
    if (unit === 'group') return 'collab';
    if (unit === 'supervise') return 'supervise';
    return 'main';
  };

  const latestEvent = timelineEvents[0] || null;

  return (
    <div
      ref={orchShellRef}
      className="dad-orch-shell"
      data-colorful={String(colorful)}
      data-anim-paused={animPaused ? 'true' : undefined}
    >
      <div ref={subbarRef} className="dad-subbar">
        <div className="dad-text-switch" role="tablist">
          {[
            ['metro', 'orchViewMetro'],
            ['synapse', 'orchViewSynapse'],
            ['graph', 'orchViewGraph'],
          ].map(([modeId, labelKey]) => (
            <button
              key={modeId}
              type="button"
              role="tab"
              aria-selected={viewMode === modeId}
              className="dad-switch-btn"
              data-active={String(viewMode === modeId)}
              onClick={() => selectViewMode(modeId)}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        <div className="dad-row-nowrap" style={{ flex: 'none' }}>
          {(hasAnyCompleted || activeOnly) && (
            <button
              type="button"
              className="dad-filter-chip"
              title={t('orchActiveOnlyTitle')}
              data-active={String(activeOnly)}
              onClick={() => setActiveOnly(v => !v)}
            >
              {t('orchActiveOnlyBtn')}
            </button>
          )}

          <button
            type="button"
            className="dad-filter-chip"
            title={t('orchColorTitle')}
            aria-pressed={colorful}
            data-active={String(colorful)}
            onClick={toggleColorful}
          >
            {t('orchColorBtn')}
          </button>

          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            data-active={String(quickAddOpen)}
            onClick={() => setQuickAddOpen(v => !v)}
          >
            {t('newQuickMenu')}
          </button>
        </div>

        {quickAddOpen && (
          <div className="dad-popover dad-popover-right" role="menu">
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('bot'); }}
            >
              <span>{t('orchQuickAddBot')}</span>
            </button>
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('patrol'); }}
            >
              <span>{t('orchQuickAddPatrol')}</span>
            </button>
            <div className="dad-popover-sep" />
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('tasks'); }}
            >
              <span>{t('orchQuickAddGroup')}</span>
            </button>
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('multi-session'); }}
            >
              <span>{t('orchQuickAddMultiSession')}</span>
            </button>
          </div>
        )}
      </div>

      {isNovelMode ? (
        <NovelOrchestrationSurface
          mode={viewMode}
          t={t}
          busy={busy}
          model={orchModel}
          superviseState={superviseState}
          initialFocusedDomainId={initialFocusedDomainId}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
          onCancelPendingHandoff={onCancelPendingHandoff}
          onCopyActionText={onCopyActionText}
          onOpenNode={handleOpenOrchNode}
        />
      ) : (
        <WorkflowCanvas
          t={t}
          sessionId={effectiveSessionId}
          busy={busy}
          activeOnly={activeOnly}
          customNodePos={customNodePos}
          setCustomNodePos={setCustomNodePos}
          activeCollabId={activeCollabId}
          activeAutoId={activeAutoId}
          triggerItems={triggerItems}
          allTriggerItems={allTriggerItems}
          groupItems={groupItems}
          mainInfo={mainInfo}
          mainVerdict={mainVerdict}
          mainStatusLabel={mainStatusLabel}
          sidechats={sidechats}
          subagents={subagents}
          peerMains={peerMains}
          canonicalMainSessions={canonicalMainSessions}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
          contractObjective={contractObjective}
          contractSourceId={contractSourceId}
          recentAudits={recentAudits}
          onOpenCollab={onOpenCollab}
          onOpenAuto={onOpenAuto}
          onOpenSidechat={onOpenSidechat}
          onOpenSubagent={onOpenSubagent}
          onOpenQuickSetup={onOpenQuickSetup}
          onOpenSupervise={onOpenSupervise}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
          onCancelPendingHandoff={onCancelPendingHandoff}
          onCopyActionText={onCopyActionText}
        />
      )}

      <div className="dad-orch-drawer">
        <button
          type="button"
          className="dad-orch-drawer-toggle"
          onClick={() => setDrawerOpen(v => !v)}
        >
          <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
            <span className="dad-label">{t('orchTimelineTitle')}</span>
            {timelineEvents.length > 0 && <span className="dad-subtle">({timelineEvents.length})</span>}
            <span className="dad-subtle dad-truncate">
              {latestEvent ? `${formatShortTime(latestEvent.createdAt)} · ${latestEvent.text}` : t('orchTimelineEmpty')}
            </span>
          </div>
          <span className="dad-subtle">{drawerOpen ? '▾' : '▴'}</span>
        </button>

        {drawerOpen && (
          <div className="dad-orch-drawer-body">
            {timelineEvents.length === 0 ? (
              <div className="dad-subtle" style={{ paddingTop: 6 }}>{t('orchTimelineEmpty')}</div>
            ) : (
              timelineEvents.map(ev => (
                <div key={ev.id} className="dad-flat-row">
                  <div className="dad-space-between">
                    <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                      {ev.createdAt && <span className="dad-subtle dad-code">{formatShortTime(ev.createdAt)}</span>}
                      <span
                        className="dad-role-badge"
                        data-role={unitRoleOf(ev.unit)}
                        data-state="muted"
                      >
                        {unitLabelOf(ev.unit)}
                      </span>
                      <span className="dad-meta dad-truncate">{ev.text}</span>
                    </div>
                    <div className="dad-row-nowrap" style={{ flex: 'none' }}>
                      {ev.mainCheckpoint && typeof onLocateMainCheckpoint === 'function' && (
                        <button
                          type="button"
                          className="dad-btn-link dad-checkpoint-locate-btn"
                          title={t('locateInMainTitle')}
                          onClick={() => onLocateMainCheckpoint(ev.mainCheckpoint)}
                        >
                          {t('orchLocateMainBtn')}
                        </button>
                      )}
                      {(ev.debateId || ev.isSupervise || (ev.sidechatId && onOpenSidechat) || (ev.subagentId && onOpenSubagent)) && (
                        <button
                          type="button"
                          className="dad-btn-link"
                          onClick={() => {
                            if (ev.isSupervise) onOpenSupervise();
                            else if (ev.sidechatId && onOpenSidechat) onOpenSidechat(ev.sidechatId, '', ev.parentSession);
                            else if (ev.subagentId && onOpenSubagent) onOpenSubagent(ev.subagentId, ev.parentSession);
                            else if (ev.isAuto) onOpenAuto(ev.debateId);
                            else if (ev.debateId) onOpenCollab(ev.debateId);
                          }}
                        >
                          {t('orchJumpBtn')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
});
