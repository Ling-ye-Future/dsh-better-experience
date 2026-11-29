import { useMemo, useRef, useState } from 'react';
import {
  AlarmClockMiniIcon,
  MoreHorizontalIcon,
  formatCountdown,
  formatShortTime,
  parsePositiveInt,
  useDismissiblePopover,
} from './shared.jsx';

function buildAutoRoundBlocks(messages = [], t) {
  const blocks = [];
  let current = null;

  for (const m of messages) {
    if (!m) continue;
    if (m.roleId === 'user') {
      blocks.push({
        id: m.id,
        isUser: true,
        round: m.patrolRound || 0,
        text: m.text || '',
        createdAt: m.createdAt || '',
      });
      continue;
    }
    if (m.roleId === 'system') {
      const txt = String(m.text ?? '').trim();
      if (!txt) continue;
      if (/自动避让/.test(txt)) {
        blocks.push({
          id: m.id,
          round: m.patrolRound || (blocks.filter(b => !b.isUser).length + 1),
          statusLabel: t('autoYieldedTag'),
          tone: 'warn',
          text: txt,
          systemNote: '',
          linkedDebateId: m.linkedDebateId || '',
          citations: [],
          createdAt: m.createdAt || '',
        });
        current = null;
      } else if (current) {
        current.systemNote = current.systemNote ? `${current.systemNote} · ${txt}` : txt;
        if (m.linkedDebateId) current.linkedDebateId = m.linkedDebateId;
        if (/派发协作任务/.test(txt) || m.linkedDebateId) current.statusLabel = t('autoDispatchedGroup');
        else if (/派发下一步|提醒主对话/.test(txt)) current.statusLabel = t('autoDispatchedMain');
      } else {
        blocks.push({
          id: m.id,
          round: m.patrolRound || 0,
          statusLabel: m.linkedDebateId ? t('autoDispatchedGroup') : '',
          tone: 'idle',
          text: txt,
          systemNote: '',
          linkedDebateId: m.linkedDebateId || '',
          citations: [],
          createdAt: m.createdAt || '',
        });
      }
      continue;
    }

    const rNum = m.patrolRound || (blocks.filter(b => !b.isUser && b.round > 0).length + 1);
    current = {
      id: m.id,
      round: rNum,
      statusLabel: t('autoRoundDone'),
      tone: 'pass',
      text: m.text || '',
      systemNote: '',
      linkedDebateId: m.linkedDebateId || '',
      citations: m.verifiedCitations || [],
      createdAt: m.createdAt || '',
    };
    blocks.push(current);
  }

  return blocks.reverse();
}

export function AutomationConsoleView({
  t,
  nowMs,
  busy,
  activeAuto,
  autoItems,
  availableGroupChats,
  setupOpen,
  setSetupOpen,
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
  activityEntries,
  openWorkspaceFile,
  onOpenCollab,
  hasFileOpener,
}) {
  const [taskMenuOpen, setTaskMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const [expandedIds, setExpandedIds] = useState({});

  const subbarRef = useRef(null);
  useDismissiblePopover(taskMenuOpen, setTaskMenuOpen, subbarRef);
  useDismissiblePopover(moreMenuOpen, setMoreMenuOpen, subbarRef);

  const showSetup = !activeAuto || setupOpen;
  const mode = autoSetupMode === 'patrol' ? 'patrol' : 'bot';
  const patrolIntervalMin = parsePositiveInt(patrolIntervalInput, 60, 1);
  const patrolMaxRuns = parsePositiveInt(patrolMaxRunsInput, 15, 1);
  const botMaxRuns = parsePositiveInt(botMaxRunsInput, 10, 1);

  const roundBlocks = useMemo(
    () => buildAutoRoundBlocks(activeAuto?.messages || [], t),
    [activeAuto?.messages, t],
  );
  const latestRoundId = useMemo(
    () => roundBlocks.find(b => !b.isUser)?.id || '',
    [roundBlocks],
  );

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

          {activeAuto && (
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
              <select
                className="dad-select"
                value={autoGoalRow.route}
                onChange={e => onUpdateAutoGoalRow({ route: e.target.value })}
              >
                <option value="">{t('followMainModel')}</option>
                {allModelOptions.map(group => (
                  <optgroup key={group.label} label={group.label}>
                    {group.items.map(item => (
                      <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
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

  const isBot = activeAuto.patrol?.trigger === 'turn_end';
  const isRunning = ['blind_round', 'free_debate', 'synthesizing'].includes(activeAuto.phase);
  const enabled = Boolean(activeAuto.patrol?.enabled);
  const runCount = activeAuto.patrol?.runCount ?? 0;
  const maxRuns = activeAuto.patrol?.maxRuns || (isBot ? 10 : 15);
  const pct = Math.min(100, Math.round((runCount / Math.max(1, maxRuns)) * 100));
  const goalTitle = activeAuto.participants?.[0]?.task || activeAuto.topic;

  const statusSummary = isRunning
    ? t(isBot ? 'phaseBotRunning' : 'phasePatrolRunning')
    : activeAuto.patrol?.lastVerdict === 'DONE'
      ? t('orchDoneTag')
      : enabled
        ? (isBot
          ? t('botListeningBadge').replace('{count}', String(runCount)).replace('{max}', String(maxRuns))
          : t('patrolActiveBadge')
            .replace('{next}', formatCountdown(activeAuto.patrol?.nextRunAt, nowMs))
            .replace('{count}', String(runCount))
            .replace('{max}', String(maxRuns)))
        : t(isBot ? 'phaseBotIdle' : 'phasePatrolIdle');

  return (
    <div className="dad-chat-shell">
      {/* Minimal Single-Line Header */}
      <div ref={subbarRef} className="dad-subbar">
        <button
          type="button"
          className="dad-btn-ghost"
          style={{ paddingInlineStart: 2, minInlineSize: 0, flex: '1 1 auto', justifyContent: 'flex-start' }}
          onClick={() => {
            setMoreMenuOpen(false);
            setTaskMenuOpen(v => !v);
          }}
        >
          <span className="dad-sdot" data-tone={(isRunning || enabled) ? 'pass' : 'idle'} />
          <span className="dad-label dad-truncate">
            {isBot ? t('botAgentName') : t('patrolAgentName')} · {activeAuto.topic}
          </span>
          <span className="dad-subtle">▾</span>
        </button>

        <div className="dad-row-nowrap" style={{ flex: 'none' }}>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={() => {
              setTaskMenuOpen(false);
              setMoreMenuOpen(false);
              setSetupOpen(true);
            }}
          >
            {t('newBtn')}
          </button>

          <button
            type="button"
            className="dad-icon-btn"
            title={t('moreActionsTitle')}
            aria-label={t('moreActionsTitle')}
            data-active={String(moreMenuOpen)}
            onClick={() => {
              setTaskMenuOpen(false);
              setConfirmDeleteId('');
              setMoreMenuOpen(v => !v);
            }}
          >
            <MoreHorizontalIcon size={14} />
          </button>
        </div>

        {taskMenuOpen && (
          <div className="dad-popover dad-popover-left" role="menu">
            {autoItems.map((item) => {
              const live = Boolean(item.running || item.patrolEnabled);
              return (
                <button
                  key={item.id}
                  type="button"
                  className="dad-popover-item"
                  data-current={String(item.id === activeAuto.id)}
                  onClick={() => {
                    setTaskMenuOpen(false);
                    onSelectAuto(item.id);
                  }}
                >
                  <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                    <span className="dad-sdot" data-tone={live ? 'pass' : 'idle'} />
                    <span className="dad-truncate">{item.topic}</span>
                  </div>
                  <span className="dad-subtle dad-code">
                    {item.isBot
                      ? `${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
                      : formatCountdown(item.nextRunAt, nowMs)}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {moreMenuOpen && (
          <div className="dad-popover dad-popover-right" role="menu">
            {hasFileOpener && (
              <button
                type="button"
                className="dad-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  openWorkspaceFile(`.agents/debate/debates/${activeAuto.id}.md`);
                }}
              >
                <span>{t('openMinutesBtn')}</span>
              </button>
            )}

            {confirmDeleteId === activeAuto.id ? (
              <div className="dad-space-between" style={{ padding: '4px 8px' }}>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs dad-btn-danger"
                  disabled={busy}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setConfirmDeleteId('');
                    void onDeleteDebate(activeAuto.id);
                  }}
                >
                  {t('confirmShortBtn')}
                </button>
                <button
                  type="button"
                  className="dad-btn-ghost dad-btn-xs"
                  onClick={() => setConfirmDeleteId('')}
                >
                  {t('cancelBtn')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="dad-popover-item"
                data-danger="true"
                onClick={() => setConfirmDeleteId(activeAuto.id)}
              >
                <span>{t('deleteGroupBtn')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Flat Status Strip + 2px Thin Progress Line */}
      <div className="dad-flat-header">
        <div className="dad-space-between">
          <span className="dad-label dad-truncate" title={goalTitle}>{goalTitle}</span>
          <span className="dad-subtle dad-code">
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
            <span className="dad-subtle dad-truncate">{statusSummary}</span>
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

      {/* Flush Hairline-Divided Round Log */}
      <div className="dad-flat-list">
        {streamingEntries.map(stream => (
          <div key={stream.tempMessageId || stream.roleId} className="dad-flat-row">
            <div className="dad-space-between dad-subtle">
              <strong className="dad-label">{stream.roleName} · {t('speakingSuffix')}</strong>
            </div>
            <div className="dad-msg-text">{stream.text}</div>
          </div>
        ))}

        {activityEntries.map(act => (
          <div key={act.roleId} className="dad-flat-row">
            <div className="dad-subtle">{act.roleName} {act.detail}</div>
          </div>
        ))}

        {roundBlocks.length === 0 && streamingEntries.length === 0 ? (
          <div className="dad-empty">{isBot ? t('modeBotHint') : t('modePatrolHint')}</div>
        ) : (
          roundBlocks.map((blk) => {
            if (blk.isUser) {
              return (
                <div key={blk.id} className="dad-flat-row">
                  <div className="dad-space-between dad-subtle">
                    <span className="dad-label">我</span>
                    {blk.createdAt && <span className="dad-code">{formatShortTime(blk.createdAt)}</span>}
                  </div>
                  <div className="dad-meta">{blk.text}</div>
                </div>
              );
            }

            const defaultOpen = blk.id === latestRoundId;
            const open = expandedIds[blk.id] !== undefined ? expandedIds[blk.id] : defaultOpen;

            return (
              <div
                key={blk.id}
                className={`dad-flat-row dad-flat-row-interactive ${blk.tone === 'warn' ? 'dad-left-warn' : ''}`}
                onClick={() => setExpandedIds(prev => ({ ...prev, [blk.id]: !open }))}
              >
                <div className="dad-space-between">
                  <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                    {blk.round > 0 && <span className="dad-label dad-code">#{blk.round}</span>}
                    {blk.statusLabel && <span className="dad-meta">{blk.statusLabel}</span>}
                    {!open && <span className="dad-subtle dad-truncate">{blk.text}</span>}
                  </div>
                  <span className="dad-subtle dad-code">
                    {blk.createdAt ? formatShortTime(blk.createdAt) : ''} {open ? '▴' : '▾'}
                  </span>
                </div>

                {open && (
                  <div onClick={e => e.stopPropagation()} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div className="dad-msg-text">{blk.text}</div>
                    {blk.systemNote && <div className="dad-subtle">{blk.systemNote}</div>}
                    {(blk.citations?.length > 0 || blk.linkedDebateId) && (
                      <div className="dad-row">
                        {(blk.citations || []).map((vc, idx) => (
                          <button
                            key={`${vc.ref}-${idx}`}
                            type="button"
                            className="dad-cite-link"
                            onClick={() => openWorkspaceFile(vc.path)}
                          >
                            ↳ {vc.ref}
                          </button>
                        ))}
                        {blk.linkedDebateId && (
                          <button
                            type="button"
                            className="dad-btn-link"
                            onClick={() => onOpenCollab(blk.linkedDebateId)}
                          >
                            {t('viewGroupChatBtn')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Minimal Bottom Instruction Input */}
      <div className="dad-chat-composer">
        <div className="dad-composer-row">
          <input
            type="text"
            className="dad-input"
            style={{ flex: 1 }}
            placeholder={isBot ? t('botInterjectPlaceholder') : t('patrolInterjectPlaceholder')}
            value={interjectInput}
            onChange={e => setInterjectInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void onInterject(activeAuto.id);
              }
            }}
          />
          <button
            type="button"
            className="dad-btn dad-btn-primary"
            disabled={busy || !interjectInput.trim()}
            onClick={() => void onInterject(activeAuto.id)}
          >
            {t('autoFollowupBtn')}
          </button>
        </div>
      </div>
    </div>
  );
}
