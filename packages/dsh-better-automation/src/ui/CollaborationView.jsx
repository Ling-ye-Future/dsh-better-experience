import { useEffect, useMemo, useRef, useState } from 'react';
import {
  MessageThreadFeed,
  ModelRouteSelect,
  RefreshMiniIcon,
  SessionIndexList,
  SessionSubbarHeader,
  ThreadComposer,
  formatShortTime,
  getDebatePhaseLabel,
  isDebatePhaseControllable,
  isDebatePhaseRunning,
  useDismissiblePopover,
} from './shared.jsx';

export function CollaborationView({
  t,
  busy,
  currentSessionId = '',
  activeCollabId = '',
  activeGroup,
  groupItems,
  setupOpen,
  setSetupOpen,
  onBackToList,
  setupMode,
  onSwitchSetupMode,
  taskRows,
  onUpdateTaskRow,
  onAddTaskRow,
  onAddSkepticTaskRow,
  onRemoveTaskRow,
  candidateMainSessions = [],
  candidateSessionsLoading = false,
  candidateSessionsError = '',
  onToggleLinkedSession,
  onRefreshCandidateSessions,
  defaultOpenSessionPicker = false,
  onConsumeAutoPicker,
  sharedGoalInput,
  setSharedGoalInput,
  setupMaxTurns,
  setSetupMaxTurns,
  templates,
  templateId,
  onTemplateChange,
  visibleRoles,
  selectedRoleIds,
  onToggleParticipantRole,
  foldedCount,
  showAllRoles,
  setShowAllRoles,
  settings,
  topicInput,
  setTopicInput,
  allModelOptions,
  canStartCollabSetup,
  onStartCollab,
  onSelectGroup,
  onDeleteDebate,
  onDebateControl,
  continueSteps,
  setContinueSteps,
  onContinueDebate,
  onHandoff,
  pendingHandoffs = [],
  onCancelPendingHandoff,
  onCopyActionText,
  onReopenEmpirical,
  interjectInput,
  setInterjectInput,
  onInterject,
  streamingEntries,
  streamStore,
  activityEntries,
  foldedMsgIds,
  onToggleMsgFold,
  onSetAllFolded,
  openWorkspaceFile,
  hasFileOpener,
}) {
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [allFolded, setAllFolded] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(() => Boolean(defaultOpenSessionPicker));
  const [selectedDispatchIds, setSelectedDispatchIds] = useState(() => (
    Array.isArray(activeGroup?.synthesis?.sessionActions)
      ? activeGroup.synthesis.sessionActions.map(a => a.sessionId).filter(Boolean)
      : []
  ));
  const pickerRef = useRef(null);

  useDismissiblePopover(pickerOpen, setPickerOpen, pickerRef);

  useEffect(() => {
    if (defaultOpenSessionPicker) {
      setPickerOpen(true);
      if (candidateMainSessions.length === 0 && !candidateSessionsLoading) {
        onRefreshCandidateSessions?.();
      }
      onConsumeAutoPicker?.();
    }
  }, [defaultOpenSessionPicker, candidateMainSessions.length, candidateSessionsLoading, onRefreshCandidateSessions, onConsumeAutoPicker]);

  const sessionActions = useMemo(
    () => (Array.isArray(activeGroup?.synthesis?.sessionActions) ? activeGroup.synthesis.sessionActions : []),
    [activeGroup?.synthesis?.sessionActions],
  );
  const actionSignature = useMemo(
    () => `${activeGroup?.id || ''}::${sessionActions.map(a => a.sessionId).join(',')}`,
    [activeGroup?.id, sessionActions],
  );

  useEffect(() => {
    if (sessionActions.length > 0) {
      setSelectedDispatchIds(sessionActions.map(a => a.sessionId).filter(Boolean));
    } else {
      setSelectedDispatchIds([]);
    }
  }, [actionSignature]);

  const linkedIdsInSetup = useMemo(
    () => new Set(taskRows.map(r => r.linkedSessionId).filter(Boolean)),
    [taskRows],
  );
  const sameWsCandidates = useMemo(
    () => candidateMainSessions.filter(c => c.isSameWorkspace),
    [candidateMainSessions],
  );
  const otherWsCandidates = useMemo(
    () => candidateMainSessions.filter(c => !c.isSameWorkspace),
    [candidateMainSessions],
  );

  const showSetup = Boolean(setupOpen);
  const showList = !showSetup && !activeCollabId && !activeGroup;
  const effectiveSetupMode = setupMode === 'template' ? 'template' : 'tasks';

  const isControllable = Boolean(activeGroup && isDebatePhaseControllable(activeGroup.phase));
  const phaseLabel = activeGroup ? getDebatePhaseLabel(activeGroup.phase, t) : '';

  if (showSetup) {
    return (
      <>
        <div className="dad-subbar">
          <div className="dad-text-switch" role="tablist">
            <button
              type="button"
              className="dad-switch-btn"
              data-active={String(effectiveSetupMode === 'tasks')}
              onClick={() => onSwitchSetupMode('tasks')}
            >
              {t('modeTasks')}
            </button>
            <button
              type="button"
              className="dad-switch-btn"
              data-active={String(effectiveSetupMode === 'template')}
              onClick={() => onSwitchSetupMode('template')}
            >
              {t('modeTemplate')}
            </button>
          </div>

          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={() => setSetupOpen(false)}
          >
            {t('backBtn')}
          </button>
        </div>

        <div className="dad-body">
          {effectiveSetupMode === 'tasks' ? (
            <>
              <div className="dad-subtle">{t('modeTasksHint')}</div>

              <div ref={pickerRef} className="dad-session-picker-bar">
                <button
                  type="button"
                  className="dad-btn-ghost dad-btn-xs dad-session-picker-btn"
                  data-active={String(pickerOpen || linkedIdsInSetup.size > 0)}
                  onClick={() => {
                    const next = !pickerOpen;
                    setPickerOpen(next);
                    if (next) onRefreshCandidateSessions?.();
                  }}
                >
                  <span className="dad-sdot" data-tone="accent" />
                  <span>
                    {linkedIdsInSetup.size > 0
                      ? t('addLinkedSessionsCountBtn').replace('{count}', String(linkedIdsInSetup.size))
                      : t('addLinkedSessionsBtn')}
                  </span>
                </button>

                {taskRows.length < 7 && typeof onAddSkepticTaskRow === 'function' && (
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    onClick={onAddSkepticTaskRow}
                  >
                    {t('addSkepticSeatBtn')}
                  </button>
                )}

                {pickerOpen && (
                  <div className="dad-popover dad-popover-left dad-session-picker-pop" role="dialog" aria-label={t('sessionPickerTitle')}>
                    <div className="dad-space-between dad-session-picker-head">
                      <span className="dad-label">{t('sessionPickerTitle')}</span>
                      {typeof onRefreshCandidateSessions === 'function' && (
                        <button
                          type="button"
                          className="dad-icon-btn"
                          title={t('refresh')}
                          aria-label={t('refresh')}
                          disabled={candidateSessionsLoading}
                          onClick={() => onRefreshCandidateSessions()}
                        >
                          <RefreshMiniIcon size={12} />
                        </button>
                      )}
                    </div>

                    {candidateSessionsError && candidateMainSessions.length > 0 && (
                      <div className="dad-session-picker-error" role="alert">
                        <span className="dad-truncate">{t('sessionPickerLoadFailed')}</span>
                        {typeof onRefreshCandidateSessions === 'function' && (
                          <button
                            type="button"
                            className="dad-btn-link"
                            disabled={candidateSessionsLoading}
                            onClick={() => onRefreshCandidateSessions()}
                          >
                            {t('sessionPickerRetryBtn')}
                          </button>
                        )}
                      </div>
                    )}

                    {candidateMainSessions.length === 0 ? (
                      candidateSessionsLoading ? (
                        <div className="dad-subtle dad-session-picker-state" role="status">
                          {t('sessionPickerLoading')}
                        </div>
                      ) : candidateSessionsError ? (
                        <div className="dad-session-picker-error" role="alert">
                          <span className="dad-truncate">{t('sessionPickerLoadFailed')}</span>
                          {typeof onRefreshCandidateSessions === 'function' && (
                            <button
                              type="button"
                              className="dad-btn-link"
                              onClick={() => onRefreshCandidateSessions()}
                            >
                              {t('sessionPickerRetryBtn')}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div className="dad-subtle dad-session-picker-state">{t('sessionPickerEmpty')}</div>
                      )
                    ) : (
                      <div className="dad-session-picker-scroll">
                        {sameWsCandidates.length > 0 && (
                          <div className="dad-session-picker-group">
                            <div className="dad-session-picker-group-title">{t('sessionPickerSameWs')}</div>
                            {sameWsCandidates.map((cand) => {
                              const checked = linkedIdsInSetup.has(cand.id);
                              const dotTone = cand.isTurnActive ? 'pass' : (cand.isLive ? 'accent' : 'idle');
                              return (
                                <button
                                  key={cand.id}
                                  type="button"
                                  className="dad-session-picker-item"
                                  data-checked={String(checked)}
                                  onClick={() => onToggleLinkedSession?.(cand)}
                                >
                                  <span className="dad-session-check" aria-hidden="true">{checked ? '✓' : ''}</span>
                                  <span className="dad-sdot" data-tone={dotTone} />
                                  <span className="dad-session-ws-chip">{cand.workspaceLabel || 'ws'}</span>
                                  <span className="dad-truncate" style={{ flex: '1 1 auto', textAlign: 'left' }}>
                                    {cand.title || cand.id.slice(0, 8)}
                                  </span>
                                  <span className="dad-subtle dad-code">
                                    {cand.isCurrent
                                      ? t('sessionPickerCurrentTag')
                                      : (cand.isLive ? t('sessionPickerLiveTag') : t('sessionPickerColdTag'))}
                                    {cand.turnCount > 0 ? ` #${cand.turnCount}` : ''}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {otherWsCandidates.length > 0 && (
                          <div className="dad-session-picker-group">
                            <div className="dad-session-picker-group-title">{t('sessionPickerOtherWs')}</div>
                            {otherWsCandidates.map((cand) => {
                              const checked = linkedIdsInSetup.has(cand.id);
                              const dotTone = cand.isTurnActive ? 'pass' : (cand.isLive ? 'accent' : 'idle');
                              return (
                                <button
                                  key={cand.id}
                                  type="button"
                                  className="dad-session-picker-item"
                                  data-checked={String(checked)}
                                  onClick={() => onToggleLinkedSession?.(cand)}
                                >
                                  <span className="dad-session-check" aria-hidden="true">{checked ? '✓' : ''}</span>
                                  <span className="dad-sdot" data-tone={dotTone} />
                                  <span className="dad-session-ws-chip">{cand.workspaceLabel || 'ws'}</span>
                                  <span className="dad-truncate" style={{ flex: '1 1 auto', textAlign: 'left' }}>
                                    {cand.title || cand.id.slice(0, 8)}
                                  </span>
                                  <span className="dad-subtle dad-code">
                                    {cand.isLive ? t('sessionPickerLiveTag') : t('sessionPickerColdTag')}
                                    {cand.turnCount > 0 ? ` #${cand.turnCount}` : ''}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {taskRows.map((row, idx) => {
                const isLinkedSeat = Boolean(row.linkedSessionId);
                const seatLabel = isLinkedSeat
                  ? (row.sessionTitle || row.linkedSessionId.slice(0, 8))
                  : `${t('agentLabel').replace('{num}', String(idx + 1))}${row.isSkeptic ? ` · ${t('skepticTag')}` : ''}`;
                return (
                  <div key={row.id} className="dad-task-block" data-linked-session={String(isLinkedSeat)}>
                    <div className="dad-space-between">
                      <div className="dad-row-nowrap" style={{ minInlineSize: 0, flex: '1 1 auto' }}>
                        {isLinkedSeat ? (
                          <>
                            <span className="dad-sdot" data-tone="accent" />
                            <span className="dad-session-seat-chip">
                              {t('linkedSessionSeatTag')}
                              {row.workspaceLabel ? ` · ${row.workspaceLabel}` : ''}
                            </span>
                            <span className="dad-label dad-truncate" title={seatLabel}>{seatLabel}</span>
                          </>
                        ) : (
                          <span className="dad-meta">{seatLabel}</span>
                        )}
                      </div>
                      <div className="dad-row-nowrap">
                        <button
                          type="button"
                          className="dad-btn-ghost dad-btn-xs"
                          data-active={String(Boolean(row.route || row.showModel))}
                          onClick={() => onUpdateTaskRow(idx, { showModel: !row.showModel })}
                        >
                          {t('agentModelBtn')}
                        </button>
                        {(taskRows.length > 1 || isLinkedSeat) && (
                          <button
                            type="button"
                            className="dad-btn-ghost dad-btn-xs"
                            onClick={() => onRemoveTaskRow(idx)}
                            aria-label="remove member"
                          >
                            ×
                          </button>
                        )}
                      </div>
                    </div>

                    <textarea
                      rows={2}
                      className="dad-textarea"
                      placeholder={
                        isLinkedSeat
                          ? t('linkedSessionTaskPlaceholder')
                          : t('agentTaskPlaceholder').replace('{num}', String(idx + 1))
                      }
                      value={row.task}
                      onChange={e => onUpdateTaskRow(idx, { task: e.target.value })}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canStartCollabSetup && !busy) {
                          e.preventDefault();
                          void onStartCollab('tasks');
                        }
                      }}
                    />

                    {row.showModel && (
                      <ModelRouteSelect
                        value={row.route}
                        onChange={val => onUpdateTaskRow(idx, { route: val })}
                        allModelOptions={allModelOptions}
                        followLabel={isLinkedSeat ? t('linkedSessionFollowModel') : t('followMainModel')}
                        ariaLabel={seatLabel}
                      />
                    )}
                  </div>
                );
              })}

              {taskRows.length < 7 && (
                <div>
                  <button type="button" className="dad-btn-link" onClick={onAddTaskRow}>
                    {t('addAgentBtn')}
                  </button>
                </div>
              )}

              <input
                type="text"
                className="dad-input"
                placeholder={t('sharedGoalPlaceholder')}
                value={sharedGoalInput}
                onChange={e => setSharedGoalInput(e.target.value)}
              />
            </>
          ) : (
            <>
              <span className="dad-subtle">{t('templateLabel')}</span>
              <select
                className="dad-select"
                value={templateId}
                onChange={e => onTemplateChange(e.target.value)}
              >
                {templates.map(tpl => (
                  <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
                ))}
              </select>

              <div className="dad-row">
                {visibleRoles.map((r) => {
                  const pinned = settings?.roleBindings?.[r.id];
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className="dad-role-chip"
                      data-selected={String(selectedRoleIds.includes(r.id))}
                      onClick={() => onToggleParticipantRole(r.id)}
                      title={`${r.description}${pinned ? ` [${pinned.provider}/${pinned.model}]` : ''}`}
                    >
                      <span>{r.name}</span>
                      {r.isSkeptic && <span className="dad-subtle">({t('skepticTag')})</span>}
                    </button>
                  );
                })}
                {foldedCount > 0 && (
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    onClick={() => setShowAllRoles(v => !v)}
                  >
                    {showAllRoles ? t('lessRolesBtn') : t('moreRolesBtn').replace('{count}', String(foldedCount))}
                  </button>
                )}
              </div>

              <textarea
                rows={3}
                className="dad-textarea"
                placeholder={t('topicPlaceholder')}
                value={topicInput}
                onChange={e => setTopicInput(e.target.value)}
              />
            </>
          )}

          <div className="dad-space-between">
            <span className="dad-subtle">{t('maxTurnsLabel')}</span>
            <div className="dad-stepper-group">
              <button
                type="button"
                className="dad-step-op"
                onClick={() => setSetupMaxTurns(n => Math.max(2, n - 1))}
                aria-label="decrease max turns"
              >
                −
              </button>
              <span className="dad-step-val">
                {setupMaxTurns} {t('stepsUnit')}
              </span>
              <button
                type="button"
                className="dad-step-op"
                onClick={() => setSetupMaxTurns(n => Math.min(30, n + 1))}
                aria-label="increase max turns"
              >
                +
              </button>
            </div>
          </div>

          <button
            type="button"
            className="dad-btn dad-btn-primary"
            disabled={busy || !canStartCollabSetup}
            onClick={() => void onStartCollab(effectiveSetupMode)}
          >
            {(effectiveSetupMode === 'tasks' ? t('startGroupBtn') : t('startDebateBtn'))
              .replace('{turns}', String(setupMaxTurns))}
          </button>
        </div>
      </>
    );
  }

  if (showList) {
    return (
      <SessionIndexList
        title={t('groupDrawerTitle').replace('{count}', String(groupItems.length))}
        newLabel={t('newBtn')}
        emptyText={t('groupEmpty')}
        emptyNewLabel={t('newGroupBtn')}
        items={groupItems}
        onNew={() => setSetupOpen(true)}
        onSelectItem={onSelectGroup}
        renderItem={(item) => {
          const live = Boolean(item.running || isDebatePhaseRunning(item.phase));
          const dotTone = live ? 'pass' : (item.phase === 'paused' ? 'warn' : 'idle');
          const linkedCount = Array.isArray(item.linkedSessionIds) ? item.linkedSessionIds.length : 0;
          const isConverged = linkedCount >= 2;
          const itemPhase = getDebatePhaseLabel(item.phase, t);
          const seatCount = item.membersCount || (Array.isArray(item.participantsBrief) ? item.participantsBrief.length + 1 : 0);
          return (
            <>
              <div className="dad-space-between">
                <div className="dad-row-nowrap" style={{ flex: '1 1 auto', minInlineSize: 0 }}>
                  <span className="dad-sdot" data-tone={dotTone} />
                  <span className="dad-index-tag" data-accent={isConverged ? 'primary' : 'neutral'}>
                    {isConverged
                      ? t('orchConvergedHubBadge').replace('{count}', String(linkedCount))
                      : t('orchUnitGroup')}
                  </span>
                  <span className="dad-label dad-truncate" title={item.topic}>{item.topic}</span>
                </div>
                <span className="dad-subtle dad-code" style={{ flex: 'none' }}>
                  {`${item.turnCount ?? 0}/${item.maxTurns ?? 6}`}
                </span>
              </div>

              <div className="dad-space-between dad-index-meta">
                <div className="dad-row-nowrap" style={{ flex: '1 1 auto', minInlineSize: 0 }}>
                  <span className="dad-subtle dad-truncate">
                    {itemPhase}
                    {seatCount > 0 ? ` · ${t('membersCountTag').replace('{count}', String(seatCount))}` : ''}
                  </span>
                </div>
                {item.updatedAt && (
                  <span className="dad-subtle dad-code" style={{ flex: 'none' }}>
                    {formatShortTime(item.updatedAt)}
                  </span>
                )}
              </div>
            </>
          );
        }}
      />
    );
  }

  if (!activeGroup) {
    return (
      <div className="dad-chat-shell">
        <div className="dad-subbar">
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={() => onBackToList?.()}
          >
            {t('backBtn')}
          </button>
          <span className="dad-subtle">{t('loadingDetailHint')}</span>
        </div>
        <div className="dad-index-empty">
          <div className="dad-subtle">{t('loadingDetailHint')}</div>
        </div>
      </div>
    );
  }

  const summaryMainText = activeGroup.synthesis?.recommendedDirection
    || activeGroup.synthesis?.consensus
    || '';

  return (
    <div className="dad-chat-shell">
      <SessionSubbarHeader
        t={t}
        busy={busy}
        showDot={isControllable}
        dotTone={activeGroup.phase === 'paused' ? 'warn' : 'pass'}
        title={activeGroup.topic}
        metaBadge={`${activeGroup.turnCount ?? 0}/${activeGroup.maxTurns ?? 6}`}
        items={groupItems}
        activeId={activeGroup.id}
        emptyText={t('groupEmpty')}
        onBack={onBackToList}
        onSelectItem={onSelectGroup}
        renderItemDotTone={(item) => {
          const live = Boolean(item.running || isDebatePhaseRunning(item.phase));
          if (live) return 'pass';
          if (item.phase === 'paused') return 'warn';
          return '';
        }}
        renderItemRight={item => `${item.turnCount ?? 0}/${item.maxTurns ?? 6}`}
        actions={isControllable ? (
          <>
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              disabled={busy}
              onClick={() => void onDebateControl(activeGroup.phase === 'paused' ? 'resume' : 'pause', activeGroup.id)}
            >
              {t(activeGroup.phase === 'paused' ? 'resumeBtn' : 'pauseBtn')}
            </button>
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              disabled={busy}
              onClick={() => void onDebateControl('converge', activeGroup.id)}
            >
              {t('convergeBtn')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy}
            onClick={() => void onContinueDebate(continueSteps, false, activeGroup.id)}
          >
            {t('continueChatBtn')}
          </button>
        )}
        onNew={() => setSetupOpen(true)}
        hasFileOpener={hasFileOpener}
        openMinutesPath={`.agents/debate/debates/${activeGroup.id}.md`}
        openWorkspaceFile={openWorkspaceFile}
        renderMoreExtra={({ closeMoreMenu }) => (
          <>
            <div className="dad-space-between" style={{ padding: '4px 8px' }}>
              <span className="dad-subtle">{phaseLabel}</span>
              <div className="dad-stepper-group">
                <button
                  type="button"
                  className="dad-step-op"
                  onClick={() => setContinueSteps(s => Math.max(1, s - 1))}
                >
                  −
                </button>
                <span className="dad-step-val">+{continueSteps}</span>
                <button
                  type="button"
                  className="dad-step-op"
                  onClick={() => setContinueSteps(s => Math.min(20, s + 1))}
                >
                  +
                </button>
              </div>
            </div>
            <div className="dad-popover-sep" />
            <button
              type="button"
              className="dad-popover-item"
              disabled={busy}
              onClick={() => {
                closeMoreMenu();
                void onReopenEmpirical(activeGroup.id);
              }}
            >
              <span>{t('reopenShortBtn')}</span>
            </button>
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => {
                const next = !allFolded;
                setAllFolded(next);
                onSetAllFolded(activeGroup.messages || [], next);
                closeMoreMenu();
              }}
            >
              <span>{t(allFolded ? 'expandChatBtn' : 'collapseChatBtn')}</span>
            </button>
          </>
        )}
        onDelete={onDeleteDebate}
      />

      {activeGroup.synthesis && summaryMainText && (
        <div className="dad-pinned-summary">
          <div className="dad-space-between">
            <button
              type="button"
              className="dad-btn-ghost"
              style={{ padding: 0, minInlineSize: 0, flex: '1 1 auto', justifyContent: 'flex-start' }}
              onClick={() => setSummaryExpanded(v => !v)}
            >
              <span className="dad-sdot" data-tone="accent" />
              <span className="dad-label">{t('summaryShortLabel')}</span>
              <span className="dad-meta dad-truncate">{summaryMainText}</span>
              <span className="dad-subtle">{summaryExpanded ? '▴' : '▾'}</span>
            </button>

            {sessionActions.length > 0 ? (
              <div className="dad-row-nowrap" style={{ flex: 'none' }}>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs dad-btn-primary"
                  disabled={busy || selectedDispatchIds.length === 0}
                  onClick={() => void onHandoff(activeGroup.id, selectedDispatchIds)}
                >
                  {t('dispatchSelectedBtn').replace('{count}', String(selectedDispatchIds.length))}
                </button>
                {currentSessionId && (
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    disabled={busy}
                    onClick={() => void onHandoff(activeGroup.id, [currentSessionId])}
                  >
                    {t('handoffCurrentOnlyBtn')}
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                className="dad-btn-link"
                disabled={busy}
                onClick={() => void onHandoff(activeGroup.id)}
              >
                {t('handoffBtn')}
              </button>
            )}
          </div>

          {sessionActions.length > 0 && (
            <div className="dad-session-actions-list">
              <div className="dad-subtle">{t('sessionActionsTitle')}</div>
              {sessionActions.map((act) => {
                const checked = selectedDispatchIds.includes(act.sessionId);
                const pendingItem = pendingHandoffs.find(
                  p => p.targetSessionId === act.sessionId && p.debateId === activeGroup.id,
                );
                const receipt = pendingItem
                  ? { status: 'queued', pendingId: pendingItem.id }
                  : activeGroup.handoffReceipts?.[act.sessionId];
                const isDelivered = receipt?.status === 'delivered';
                const isQueued = receipt?.status === 'queued';

                return (
                  <div key={act.sessionId || act.roleId} className="dad-session-action-row" data-status={receipt?.status || 'none'}>
                    <label className="dad-session-action-main">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setSelectedDispatchIds(prev => (
                            prev.includes(act.sessionId)
                              ? prev.filter(x => x !== act.sessionId)
                              : [...prev, act.sessionId]
                          ));
                        }}
                      />
                      <span className="dad-session-action-body">
                        <span className="dad-row-nowrap">
                          {act.workspaceLabel && (
                            <span className="dad-session-ws-chip">{act.workspaceLabel}</span>
                          )}
                          <span className="dad-label dad-truncate">
                            {act.sessionTitle || act.roleId || act.sessionId}
                          </span>
                          {isDelivered && (
                            <span className="dad-receipt-tag" data-tone="pass">
                              ✓ {t('receiptDeliveredTag')}
                            </span>
                          )}
                          {isQueued && (
                            <span className="dad-receipt-tag" data-tone="warn">
                              ⏳ {t('receiptQueuedTag')}
                            </span>
                          )}
                        </span>
                        <span className="dad-meta">{act.summary}</span>
                      </span>
                    </label>

                    <div className="dad-row-nowrap" style={{ flex: 'none' }}>
                      {typeof onCopyActionText === 'function' && (
                        <button
                          type="button"
                          className="dad-btn-ghost dad-btn-xs"
                          onClick={() => onCopyActionText(act.summary)}
                        >
                          {t('copyActionBtn')}
                        </button>
                      )}
                      {isQueued && typeof onCancelPendingHandoff === 'function' && (
                        <button
                          type="button"
                          className="dad-btn-ghost dad-btn-xs"
                          disabled={busy}
                          onClick={() => void onCancelPendingHandoff({
                            pendingId: receipt?.pendingId || '',
                            targetSessionId: act.sessionId,
                            debateId: activeGroup.id,
                          })}
                        >
                          {t('cancelPendingBtn')}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {summaryExpanded && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div className="dad-msg-text">{summaryMainText}</div>
              {(activeGroup.synthesis.preservedDissent?.length > 0) && (
                <div className="dad-subtle">
                  <strong className="dad-meta">{t('dissentTitle')}：</strong>
                  {activeGroup.synthesis.preservedDissent.join('；')}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <MessageThreadFeed
        t={t}
        debateId={activeGroup.id || ''}
        streamStore={streamStore}
        introText={t('sysGroupCreated').replace('{count}', String(activeGroup.participants?.length || 0))}
        messages={activeGroup.messages || []}
        participants={activeGroup.participants || []}
        streamingEntries={streamingEntries}
        activityEntries={activityEntries}
        foldedMsgIds={foldedMsgIds}
        onToggleMsgFold={onToggleMsgFold}
        onOpenLinkedDebate={onSelectGroup}
        openWorkspaceFile={openWorkspaceFile}
      />

      <ThreadComposer
        participants={activeGroup.participants || []}
        showMentions
        placeholder={t('interjectPlaceholder')}
        value={interjectInput}
        onChange={setInterjectInput}
        onSubmit={() => void onInterject(activeGroup.id)}
        submitLabel={t('sendInterjectBtn')}
        disabled={busy}
      />
    </div>
  );
}
