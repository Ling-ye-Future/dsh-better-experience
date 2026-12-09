import { useState } from 'react';
import {
  AlarmClockMiniIcon,
  CountdownBadge,
  MessageThreadFeed,
  ModelRouteSelect,
  SessionIndexList,
  SessionSubbarHeader,
  ThreadComposer,
  isDebatePhaseRunning,
  parsePositiveInt,
} from './shared.jsx';

export function AutomationConsoleView({
  t,
  busy,
  activeAutoId = '',
  activeAuto,
  autoItems,
  availableGroupChats,
  setupOpen,
  setSetupOpen,
  onBackToList,
  autoSetupMode,
  onSwitchAutoSetupMode,
  autoGoalRow,
  onUpdateAutoGoalRow,
  patrolIntervalInput,
  setPatrolIntervalInput,
  patrolMaxRunsInput,
  setPatrolMaxRunsInput,
  patrolRunNow,
  setPatrolRunNow,
  botTargetChannel,
  setBotTargetChannel,
  botTargetDebateId,
  setBotTargetDebateId,
  botMaxRunsInput,
  setBotMaxRunsInput,
  botRunNow,
  setBotRunNow,
  allModelOptions,
  canStartAutoSetup,
  onStartAuto,
  onSelectAuto,
  onPatchPatrol,
  onContinueDebate,
  onDeleteDebate,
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
  onOpenCollab,
  onLocateMainCheckpoint,
  checkpointResult,
  hasFileOpener,
}) {
  const [allExpanded, setAllExpanded] = useState(false);
  const showSetup = Boolean(setupOpen);
  const showList = !showSetup && !activeAutoId && !activeAuto;
  const mode = autoSetupMode === 'patrol' ? 'patrol' : 'bot';
  const patrolIntervalMin = parsePositiveInt(patrolIntervalInput, 60, 1);
  const patrolMaxRuns = parsePositiveInt(patrolMaxRunsInput, 15, 1);
  const botMaxRuns = parsePositiveInt(botMaxRunsInput, 10, 1);

  if (showSetup) {
    return (
      <>
        <div className="dad-subbar">
          <div className="dad-text-switch" role="tablist">
            <button
              type="button"
              className="dad-switch-btn"
              data-active={String(mode === 'bot')}
              onClick={() => onSwitchAutoSetupMode('bot')}
            >
              {t('modeBot')}
            </button>
            <button
              type="button"
              className="dad-switch-btn"
              data-active={String(mode === 'patrol')}
              onClick={() => onSwitchAutoSetupMode('patrol')}
            >
              {t('modePatrol')}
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
          <div className="dad-subtle">
            {mode === 'bot' ? t('modeBotHint') : t('modePatrolHint')}
          </div>

          <div className="dad-task-block">
            <div className="dad-space-between">
              <div className="dad-row-nowrap">
                <span className="dad-mini-avatar">
                  {mode === 'patrol' ? <AlarmClockMiniIcon size={12} /> : 'B'}
                </span>
                <span className="dad-meta">{mode === 'bot' ? t('botAgentName') : t('patrolAgentName')}</span>
              </div>
              <button
                type="button"
                className="dad-btn-ghost dad-btn-xs"
                data-active={String(Boolean(autoGoalRow.route || autoGoalRow.showModel))}
                onClick={() => onUpdateAutoGoalRow({ showModel: !autoGoalRow.showModel })}
              >
                {t('agentModelBtn')}
              </button>
            </div>

            <textarea
              rows={3}
              className="dad-textarea"
              placeholder={mode === 'bot' ? t('botGoalPlaceholder') : t('patrolGoalPlaceholder')}
              value={autoGoalRow.task}
              onChange={e => onUpdateAutoGoalRow({ task: e.target.value })}
            />

            {autoGoalRow.showModel && (
              <ModelRouteSelect
                value={autoGoalRow.route}
                onChange={val => onUpdateAutoGoalRow({ route: val })}
                allModelOptions={allModelOptions}
                followLabel={t('followMainModel')}
                ariaLabel={mode === 'bot' ? t('botAgentName') : t('patrolAgentName')}
              />
            )}
          </div>

          {mode === 'patrol' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              <div className="dad-space-between">
                <span className="dad-meta">{t('patrolIntervalLabel')}</span>
                <div className="dad-num-wrap">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    className="dad-input dad-num-input"
                    value={patrolIntervalInput}
                    aria-label={t('patrolIntervalLabel')}
                    onChange={e => setPatrolIntervalInput(e.target.value)}
                    onBlur={() => setPatrolIntervalInput(String(parsePositiveInt(patrolIntervalInput, 60, 1)))}
                  />
                  <span className="dad-subtle">{t('minutesUnit')}</span>
                </div>
              </div>

              <div className="dad-space-between">
                <span className="dad-meta">{t('patrolMaxRunsLabel')}</span>
                <div className="dad-num-wrap">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    className="dad-input dad-num-input"
                    value={patrolMaxRunsInput}
                    aria-label={t('patrolMaxRunsLabel')}
                    onChange={e => setPatrolMaxRunsInput(e.target.value)}
                    onBlur={() => setPatrolMaxRunsInput(String(parsePositiveInt(patrolMaxRunsInput, 15, 1)))}
                  />
                  <span className="dad-subtle">{t('runsUnit')}</span>
                </div>
              </div>

              <label className="dad-row dad-meta">
                <input
                  type="checkbox"
                  checked={patrolRunNow}
                  onChange={e => setPatrolRunNow(e.target.checked)}
                />
                <span>{t('patrolRunNowLabel')}</span>
              </label>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              <div className="dad-space-between">
                <span className="dad-meta">{t('botTargetLabel')}</span>
                <div className="dad-row" style={{ gap: 4 }}>
                  {[
                    { id: 'main', label: t('botTargetMain') },
                    { id: 'group', label: t('botTargetGroup') },
                    { id: 'auto', label: t('botTargetAuto') },
                  ].map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      className="dad-role-chip"
                      data-selected={String(botTargetChannel === opt.id)}
                      onClick={() => setBotTargetChannel(opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {botTargetChannel !== 'main' && (
                <select
                  className="dad-select"
                  value={botTargetDebateId}
                  onChange={e => setBotTargetDebateId(e.target.value)}
                  aria-label={t('botGroupSelectLabel')}
                >
                  <option value="">{t('botGroupAutoOption')}</option>
                  {availableGroupChats.map(g => (
                    <option key={g.id} value={g.id}>{g.topic}</option>
                  ))}
                </select>
              )}

              <div className="dad-space-between">
                <span className="dad-meta">{t('botMaxRunsLabel')}</span>
                <div className="dad-num-wrap">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    className="dad-input dad-num-input"
                    value={botMaxRunsInput}
                    aria-label={t('botMaxRunsLabel')}
                    onChange={e => setBotMaxRunsInput(e.target.value)}
                    onBlur={() => setBotMaxRunsInput(String(parsePositiveInt(botMaxRunsInput, 10, 1)))}
                  />
                  <span className="dad-subtle">{t('runsUnit')}</span>
                </div>
              </div>

              <label className="dad-row dad-meta">
                <input
                  type="checkbox"
                  checked={botRunNow}
                  onChange={e => setBotRunNow(e.target.checked)}
                />
                <span>{t('botRunNowLabel')}</span>
              </label>
            </div>
          )}

          <button
            type="button"
            className="dad-btn dad-btn-primary"
            disabled={busy || !canStartAutoSetup}
            onClick={() => void onStartAuto(mode)}
          >
            {mode === 'bot'
              ? t('startBotBtn').replace('{max}', String(botMaxRuns))
              : t('startPatrolBtn').replace('{min}', String(patrolIntervalMin))}
          </button>
        </div>
      </>
    );
  }

  if (showList) {
    return (
      <SessionIndexList
        title={t('autoListTitle').replace('{count}', String(autoItems.length))}
        newLabel={t('newBtn')}
        emptyText={t('autoEmpty')}
        emptyNewLabel={t('newAutoBtn')}
        items={autoItems}
        onNew={() => setSetupOpen(true)}
        onSelectItem={onSelectAuto}
        renderItem={(item) => {
          const itemIsBot = Boolean(item.isBot);
          const itemRunning = Boolean(item.running);
          const itemEnabled = Boolean(item.patrolEnabled);
          const itemDone = !itemRunning && !itemEnabled && item.lastVerdict === 'DONE';
          const itemRuns = item.patrolRunCount ?? 0;
          const itemMax = item.patrolMaxRuns || (itemIsBot ? 10 : 15);
          const itemPct = Math.min(100, Math.round((itemRuns / Math.max(1, itemMax)) * 100));
          const dotTone = (itemRunning || itemEnabled) ? 'pass' : 'idle';
          const routeTag = itemIsBot
            ? (item.targetChannel === 'group'
              ? t('orchRouteToGroup')
              : item.targetChannel === 'auto'
                ? t('orchRouteToAuto')
                : t('orchRouteToMain'))
            : '';

          return (
            <>
              <div className="dad-space-between">
                <div className="dad-row-nowrap" style={{ flex: '1 1 auto', minInlineSize: 0 }}>
                  <span className="dad-sdot" data-tone={dotTone} />
                  <span className="dad-index-tag" data-accent={itemIsBot ? 'primary' : 'neutral'}>
                    {t(itemIsBot ? 'orchUnitBot' : 'orchUnitPatrol')}
                  </span>
                  <span className="dad-label dad-truncate" title={item.topic}>{item.topic}</span>
                </div>

                <div className="dad-row-nowrap" style={{ flex: 'none' }} onClick={e => e.stopPropagation()}>
                  {itemEnabled ? (
                    <button
                      type="button"
                      className="dad-btn-ghost dad-btn-xs"
                      disabled={busy}
                      onClick={() => void onPatchPatrol?.({ enabled: false }, item.id)}
                    >
                      {t(itemIsBot ? 'botPauseBtn' : 'patrolPauseBtn')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="dad-btn-ghost dad-btn-xs"
                      disabled={busy}
                      onClick={() => void onPatchPatrol?.({
                        enabled: true,
                        trigger: itemIsBot ? 'turn_end' : 'timer',
                        intervalMinutes: item.intervalMinutes || patrolIntervalMin,
                        maxRuns: itemMax,
                      }, item.id)}
                    >
                      {itemIsBot
                        ? t('botEnableBtn')
                        : t('patrolEnableBtn').replace('{min}', String(item.intervalMinutes || patrolIntervalMin))}
                    </button>
                  )}
                </div>
              </div>

              <div className="dad-thin-track">
                <div className="dad-thin-fill" style={{ inlineSize: `${itemPct}%` }} />
              </div>

              <div className="dad-space-between dad-index-meta">
                <span className="dad-subtle dad-truncate">
                  {itemRunning
                    ? t(itemIsBot ? 'phaseBotRunning' : 'phasePatrolRunning')
                    : itemDone
                      ? t('orchDoneTag')
                      : !itemEnabled
                        ? t(itemIsBot ? 'phaseBotIdle' : 'phasePatrolIdle')
                        : itemIsBot
                          ? routeTag
                          : (
                            <CountdownBadge
                              targetAt={item.nextRunAt}
                              format={nextStr => (
                                t('patrolActiveBadge')
                                  .replace('{next}', nextStr)
                                  .replace('{count}', String(itemRuns))
                                  .replace('{max}', String(itemMax))
                              )}
                            />
                          )}
                </span>
                <span className="dad-subtle dad-code" style={{ flex: 'none' }}>
                  {(itemIsBot ? t('botProgress') : t('patrolProgress'))
                    .replace('{current}', String(itemRuns))
                    .replace('{max}', String(itemMax))}
                </span>
              </div>
            </>
          );
        }}
      />
    );
  }

  if (!activeAuto) {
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

  const isBot = activeAuto.patrol?.trigger === 'turn_end';
  const isRunning = isDebatePhaseRunning(activeAuto.phase);
  const enabled = Boolean(activeAuto.patrol?.enabled);
  const runCount = activeAuto.patrol?.runCount ?? 0;
  const maxRuns = activeAuto.patrol?.maxRuns || (isBot ? 10 : 15);
  const pct = Math.min(100, Math.round((runCount / Math.max(1, maxRuns)) * 100));
  const goalTitle = activeAuto.participants?.[0]?.task || activeAuto.topic;

  const renderStatusSummary = () => {
    if (isRunning) return t(isBot ? 'phaseBotRunning' : 'phasePatrolRunning');
    if (activeAuto.patrol?.lastVerdict === 'DONE') return t('orchDoneTag');
    if (!enabled) return t(isBot ? 'phaseBotIdle' : 'phasePatrolIdle');
    if (isBot) {
      return t('botListeningBadge').replace('{count}', String(runCount)).replace('{max}', String(maxRuns));
    }
    return (
      <CountdownBadge
        targetAt={activeAuto.patrol?.nextRunAt}
        format={nextStr => (
          t('patrolActiveBadge')
            .replace('{next}', nextStr)
            .replace('{count}', String(runCount))
            .replace('{max}', String(maxRuns))
        )}
      />
    );
  };

  return (
    <div className="dad-chat-shell">
      <SessionSubbarHeader
        t={t}
        busy={busy}
        showDot
        dotTone={(isRunning || enabled) ? 'pass' : 'idle'}
        title={`${isBot ? t('botAgentName') : t('patrolAgentName')} · ${activeAuto.topic}`}
        titleAttr={activeAuto.topic}
        items={autoItems}
        activeId={activeAuto.id}
        emptyText={t('autoEmpty')}
        onBack={onBackToList}
        onSelectItem={onSelectAuto}
        renderItemDotTone={item => ((item.running || item.patrolEnabled) ? 'pass' : 'idle')}
        renderItemRight={item => (
          item.isBot
            ? `${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
            : <CountdownBadge targetAt={item.nextRunAt} />
        )}
        onNew={() => setSetupOpen(true)}
        hasFileOpener={hasFileOpener}
        openMinutesPath={`.agents/debate/debates/${activeAuto.id}.md`}
        openWorkspaceFile={openWorkspaceFile}
        renderMoreExtra={typeof onSetAllFolded === 'function' ? ({ closeMoreMenu }) => (
          <button
            type="button"
            className="dad-popover-item"
            onClick={() => {
              const nextExpanded = !allExpanded;
              setAllExpanded(nextExpanded);
              onSetAllFolded(activeAuto.messages || [], !nextExpanded);
              closeMoreMenu();
            }}
          >
            <span>{t(allExpanded ? 'collapseChatBtn' : 'expandChatBtn')}</span>
          </button>
        ) : undefined}
        onDelete={onDeleteDebate}
      />

      <div className="dad-flat-header">
        <div className="dad-space-between">
          <span className="dad-label dad-truncate" title={goalTitle}>{goalTitle}</span>
          <span className="dad-subtle dad-code" style={{ flex: 'none' }}>
            {(isBot ? t('botProgress') : t('patrolProgress'))
              .replace('{current}', String(runCount))
              .replace('{max}', String(maxRuns))}
          </span>
        </div>

        <div className="dad-thin-track">
          <div className="dad-thin-fill" style={{ inlineSize: `${pct}%` }} />
        </div>

        <div className="dad-space-between">
          <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
            <span className="dad-subtle dad-truncate">{renderStatusSummary()}</span>
            {isBot && (
              <select
                className="dad-select dad-select-compact"
                value={activeAuto.patrol?.targetChannel || 'main'}
                disabled={busy}
                onChange={e => void onPatchPatrol({ targetChannel: e.target.value }, activeAuto.id)}
                aria-label={t('botTargetLabel')}
              >
                <option value="main">{t('botTargetMain')}</option>
                <option value="group">{t('botTargetGroup')}</option>
                <option value="auto">{t('botTargetAuto')}</option>
              </select>
            )}
          </div>

          <div className="dad-row-nowrap" style={{ flex: 'none' }}>
            {enabled ? (
              <button
                type="button"
                className="dad-btn-ghost dad-btn-xs"
                disabled={busy}
                onClick={() => void onPatchPatrol({ enabled: false }, activeAuto.id)}
              >
                {t(isBot ? 'botPauseBtn' : 'patrolPauseBtn')}
              </button>
            ) : (
              <button
                type="button"
                className="dad-btn-ghost dad-btn-xs"
                disabled={busy}
                onClick={() => void onPatchPatrol({
                  enabled: true,
                  trigger: isBot ? 'turn_end' : 'timer',
                  intervalMinutes: activeAuto.patrol?.intervalMinutes || patrolIntervalMin,
                  maxRuns,
                }, activeAuto.id)}
              >
                {isBot
                  ? t('botEnableBtn')
                  : t('patrolEnableBtn').replace('{min}', String(activeAuto.patrol?.intervalMinutes || patrolIntervalMin))}
              </button>
            )}

            <button
              type="button"
              className="dad-btn dad-btn-xs dad-btn-primary"
              disabled={busy || isRunning}
              onClick={() => void onContinueDebate(1, true, activeAuto.id)}
            >
              {t(isBot ? 'botNowBtn' : 'patrolNowBtn')}
            </button>
          </div>
        </div>
      </div>

      <MessageThreadFeed
        t={t}
        sessionId={activeAuto.sessionId || ''}
        debateId={activeAuto.id || ''}
        streamStore={streamStore}
        introText={t(isBot ? 'sysBotCreated' : 'sysPatrolCreated').replace('{goal}', goalTitle)}
        messages={activeAuto.messages || []}
        participants={activeAuto.participants || []}
        isAutoThread
        isTimerPatrol={!isBot}
        streamingEntries={streamingEntries}
        activityEntries={activityEntries}
        foldedMsgIds={foldedMsgIds}
        onToggleMsgFold={onToggleMsgFold}
        onOpenLinkedDebate={onOpenCollab}
        onLocateMainCheckpoint={onLocateMainCheckpoint}
        checkpointResult={checkpointResult}
        openWorkspaceFile={openWorkspaceFile}
      />

      <ThreadComposer
        placeholder={isBot ? t('botInterjectPlaceholder') : t('patrolInterjectPlaceholder')}
        value={interjectInput}
        onChange={setInterjectInput}
        onSubmit={() => void onInterject(activeAuto.id)}
        submitLabel={t('autoFollowupBtn')}
        disabled={busy}
      />
    </div>
  );
}
