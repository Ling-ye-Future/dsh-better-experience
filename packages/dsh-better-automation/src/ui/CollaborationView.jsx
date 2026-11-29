import { useState } from 'react';
import {
  MessageThreadFeed,
  ModelRouteSelect,
  SessionSubbarHeader,
  ThreadComposer,
  getDebatePhaseLabel,
  isDebatePhaseControllable,
  isDebatePhaseRunning,
} from './shared.jsx';

export function CollaborationView({
  t,
  busy,
  activeGroup,
  groupItems,
  setupOpen,
  setSetupOpen,
  setupMode,
  onSwitchSetupMode,
  taskRows,
  onUpdateTaskRow,
  onAddTaskRow,
  onRemoveTaskRow,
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
  onReopenEmpirical,
  interjectInput,
  setInterjectInput,
  onInterject,
  streamingEntries,
  activityEntries,
  foldedMsgIds,
  onToggleMsgFold,
  onSetAllFolded,
  openWorkspaceFile,
  hasFileOpener,
}) {
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [allFolded, setAllFolded] = useState(false);

  const showSetup = !activeGroup || setupOpen;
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

          {activeGroup && (
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              onClick={() => setSetupOpen(false)}
            >
              {t('backBtn')}
            </button>
          )}
        </div>

        <div className="dad-body">
          {effectiveSetupMode === 'tasks' ? (
            <>
              <div className="dad-subtle">{t('modeTasksHint')}</div>

              {taskRows.map((row, idx) => (
                <div key={row.id} className="dad-task-block">
                  <div className="dad-space-between">
                    <span className="dad-meta">{t('agentLabel').replace('{num}', String(idx + 1))}</span>
                    <div className="dad-row-nowrap">
                      <button
                        type="button"
                        className="dad-btn-ghost dad-btn-xs"
                        data-active={String(Boolean(row.route || row.showModel))}
                        onClick={() => onUpdateTaskRow(idx, { showModel: !row.showModel })}
                      >
                        {t('agentModelBtn')}
                      </button>
                      {taskRows.length > 1 && (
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
                    placeholder={t('agentTaskPlaceholder').replace('{num}', String(idx + 1))}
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
                      followLabel={t('followMainModel')}
                      ariaLabel={t('agentLabel').replace('{num}', String(idx + 1))}
                    />
                  )}
                </div>
              ))}

              {taskRows.length < 6 && (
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

            <button
              type="button"
              className="dad-btn-link"
              disabled={busy}
              onClick={() => void onHandoff(activeGroup.id)}
            >
              {t('handoffBtn')}
            </button>
          </div>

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
