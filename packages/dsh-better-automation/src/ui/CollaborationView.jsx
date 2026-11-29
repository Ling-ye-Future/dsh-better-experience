import { useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontalIcon, formatShortTime, useDismissiblePopover } from './shared.jsx';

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
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const [allFolded, setAllFolded] = useState(false);

  const subbarRef = useRef(null);
  const feedRef = useRef(null);
  const inputRef = useRef(null);

  useDismissiblePopover(sessionMenuOpen, setSessionMenuOpen, subbarRef);
  useDismissiblePopover(moreMenuOpen, setMoreMenuOpen, subbarRef);

  const showSetup = !activeGroup || setupOpen;
  const effectiveSetupMode = setupMode === 'template' ? 'template' : 'tasks';

  const participantById = useMemo(() => {
    const map = new Map();
    for (const p of activeGroup?.participants || []) {
      map.set(p.id, p);
    }
    return map;
  }, [activeGroup?.participants]);

  const isRunning = Boolean(
    activeGroup && ['blind_round', 'free_debate', 'synthesizing', 'paused'].includes(activeGroup.phase),
  );

  const phaseLabel = activeGroup
    ? activeGroup.phase === 'blind_round'
      ? t('phaseBlind')
      : activeGroup.phase === 'free_debate'
        ? t('phaseFree')
        : activeGroup.phase === 'synthesizing'
          ? t('phaseSynth')
          : activeGroup.phase === 'paused'
            ? t('phasePaused')
            : activeGroup.phase === 'completed'
              ? t('phaseCompleted')
              : activeGroup.phase === 'aborted'
                ? t('phaseAborted')
                : t('phaseError')
    : '';

  const messageCount = activeGroup?.messages?.length || 0;
  const streamingCount = streamingEntries.length;
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 140) el.scrollTop = el.scrollHeight;
  }, [messageCount, streamingCount, activeGroup?.synthesis]);

  const appendMention = (roleId) => {
    setInterjectInput((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${roleId} `;
    });
    inputRef.current?.focus?.();
  };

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
                    <select
                      className="dad-select"
                      value={row.route}
                      onChange={e => onUpdateTaskRow(idx, { route: e.target.value })}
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

  return (
    <div className="dad-chat-shell">
      {/* Single 36px Minimalist Session & Playback Bar */}
      <div ref={subbarRef} className="dad-subbar">
        <button
          type="button"
          className="dad-btn-ghost"
          style={{ paddingInlineStart: 2, minInlineSize: 0, flex: '1 1 auto', justifyContent: 'flex-start' }}
          onClick={() => {
            setMoreMenuOpen(false);
            setSessionMenuOpen(v => !v);
          }}
        >
          {isRunning && <span className="dad-sdot" data-tone={activeGroup.phase === 'paused' ? 'warn' : 'pass'} />}
          <span className="dad-label dad-truncate" title={activeGroup.topic}>{activeGroup.topic}</span>
          <span className="dad-subtle dad-code">
            {activeGroup.turnCount ?? 0}/{activeGroup.maxTurns ?? 6}
          </span>
          <span className="dad-subtle">▾</span>
        </button>

        <div className="dad-row-nowrap" style={{ flex: 'none' }}>
          {isRunning ? (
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

          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={() => {
              setSessionMenuOpen(false);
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
              setSessionMenuOpen(false);
              setConfirmDeleteId('');
              setMoreMenuOpen(v => !v);
            }}
          >
            <MoreHorizontalIcon size={14} />
          </button>
        </div>

        {/* Session Switcher Popover (Only Multi-Agent Group Sessions) */}
        {sessionMenuOpen && (
          <div className="dad-popover dad-popover-left" role="menu">
            {groupItems.length === 0 ? (
              <div className="dad-subtle" style={{ padding: '6px 8px' }}>{t('groupEmpty')}</div>
            ) : (
              groupItems.map((item) => {
                const isCurrent = item.id === activeGroup.id;
                const live = Boolean(item.running || ['blind_round', 'free_debate', 'synthesizing'].includes(item.phase));
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="dad-popover-item"
                    data-current={String(isCurrent)}
                    onClick={() => {
                      setSessionMenuOpen(false);
                      onSelectGroup(item.id);
                    }}
                  >
                    <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                      {live && <span className="dad-sdot" data-tone="pass" />}
                      <span className="dad-truncate">{item.topic}</span>
                    </div>
                    <span className="dad-subtle dad-code">{item.turnCount ?? 0}/{item.maxTurns ?? 6}</span>
                  </button>
                );
              })
            )}
          </div>
        )}

        {/* Overflow Menu */}
        {moreMenuOpen && (
          <div className="dad-popover dad-popover-right" role="menu">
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

            {hasFileOpener && (
              <button
                type="button"
                className="dad-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  openWorkspaceFile(`.agents/debate/debates/${activeGroup.id}.md`);
                }}
              >
                <span>{t('openMinutesBtn')}</span>
              </button>
            )}

            <button
              type="button"
              className="dad-popover-item"
              disabled={busy}
              onClick={() => {
                setMoreMenuOpen(false);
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
                setMoreMenuOpen(false);
              }}
            >
              <span>{t(allFolded ? 'expandChatBtn' : 'collapseChatBtn')}</span>
            </button>

            <div className="dad-popover-sep" />

            {confirmDeleteId === activeGroup.id ? (
              <div className="dad-space-between" style={{ padding: '4px 8px' }}>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs dad-btn-danger"
                  disabled={busy}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setConfirmDeleteId('');
                    void onDeleteDebate(activeGroup.id);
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
                onClick={() => setConfirmDeleteId(activeGroup.id)}
              >
                <span>{t('deleteGroupBtn')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Left-Accent Collapsible Pinned Summary Strip */}
      {activeGroup.synthesis && (
        <div className="dad-pinned-summary">
          <div className="dad-space-between">
            <button
              type="button"
              className="dad-btn-ghost"
              style={{ padding: 0, minInlineSize: 0, flex: '1 1 auto', justifyContent: 'flex-start' }}
              onClick={() => setSummaryExpanded(v => !v)}
            >
              <span className="dad-label">{t('summaryShortLabel')}</span>
              <span className="dad-meta dad-truncate">{activeGroup.synthesis.recommendedDirection}</span>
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
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="dad-msg-text">{activeGroup.synthesis.recommendedDirection}</div>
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

      {/* Minimalist Editorial Message Thread */}
      <div ref={feedRef} className="dad-thread-feed">
        <div className="dad-sys-line">
          <span>{t('sysGroupCreated').replace('{count}', String(activeGroup.participants?.length || 0))}</span>
        </div>

        {(activeGroup.messages || []).map((msg) => {
          if (msg.roleId === 'system') {
            return (
              <div key={msg.id} className="dad-sys-line">
                <span>{msg.text}</span>
                {msg.linkedDebateId && (
                  <button
                    type="button"
                    className="dad-btn-link"
                    onClick={() => onSelectGroup(msg.linkedDebateId)}
                  >
                    {t('viewGroupChatBtn')}
                  </button>
                )}
              </div>
            );
          }

          if (msg.roleId === 'user') {
            return (
              <div key={msg.id} className="dad-thread-self">
                <div className="dad-space-between dad-subtle">
                  <strong className="dad-label">{msg.roleName || '我'}</strong>
                  {msg.createdAt && <span className="dad-code">{formatShortTime(msg.createdAt)}</span>}
                </div>
                <div className="dad-msg-text">{msg.text}</div>
              </div>
            );
          }

          const participant = participantById.get(msg.roleId);
          const avatarText = msg.roleAvatar
            || participant?.avatar
            || String(msg.roleName || msg.roleId || 'A').slice(0, 1);
          const isSkeptic = Boolean(participant?.isSkeptic || msg.roleId === 'skeptic');
          const roleNote = msg.isBlindOpening
            ? t('blindBadge')
            : msg.mentionHop > 0
              ? `${t('hopBadge')} ${msg.mentionHop}/2`
              : isSkeptic
                ? t('skepticTag')
                : '';
          const isFolded = Boolean(foldedMsgIds[msg.id]);

          return (
            <div key={msg.id} className="dad-thread-item">
              <div className="dad-thread-head">
                <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                  <span className="dad-mini-avatar" data-skeptic={String(isSkeptic)}>{avatarText}</span>
                  <strong className="dad-label">{msg.roleName || msg.roleId}</strong>
                  {roleNote && <span>· {roleNote}</span>}
                </div>

                <div className="dad-row-nowrap">
                  {msg.createdAt && <span className="dad-code">{formatShortTime(msg.createdAt)}</span>}
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    onClick={() => onToggleMsgFold(msg.id)}
                  >
                    {isFolded ? t('unfoldMsgBtn') : t('foldMsgBtn')}
                  </button>
                </div>
              </div>

              <div className="dad-thread-body">
                {msg.moderatorNote && !isFolded && (
                  <div className="dad-subtle">{t('moderatorPrefix')}{msg.moderatorNote}</div>
                )}

                {isFolded ? (
                  <div className="dad-msg-folded">{msg.text}</div>
                ) : (
                  <div className="dad-msg-text">{msg.text}</div>
                )}

                {!isFolded && ((msg.verifiedCitations?.length > 0) || (msg.unverifiedClaims?.length > 0)) && (
                  <div className="dad-row">
                    {(msg.verifiedCitations || []).map((vc, i) => (
                      <button
                        key={`${vc.ref}-${i}`}
                        type="button"
                        className="dad-cite-link"
                        onClick={() => openWorkspaceFile(vc.path)}
                        title={t('verifiedBadge')}
                      >
                        ↳ {vc.ref}
                      </button>
                    ))}
                    {(msg.unverifiedClaims || []).map((uc, i) => (
                      <span key={`${uc.ref}-${i}`} className="dad-subtle">
                        [{t('unverifiedBadge')}: {uc.ref}]
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {streamingEntries.map((stream) => {
          const participant = participantById.get(stream.roleId);
          const avatarText = stream.roleAvatar
            || participant?.avatar
            || String(stream.roleName || stream.roleId || 'A').slice(0, 1);
          return (
            <div key={stream.tempMessageId || stream.roleId} className="dad-thread-item">
              <div className="dad-thread-head">
                <div className="dad-row-nowrap">
                  <span className="dad-mini-avatar">{avatarText}</span>
                  <strong className="dad-label">{stream.roleName}</strong>
                  <span>· {t('speakingSuffix')}</span>
                </div>
              </div>
              <div className="dad-thread-body">
                <div className="dad-msg-text">{stream.text}</div>
              </div>
            </div>
          );
        })}

        {activityEntries.map(act => (
          <div key={act.roleId} className="dad-sys-line">
            <span>{act.roleName} {act.detail}</span>
          </div>
        ))}
      </div>

      {/* Minimal Bottom Composer */}
      <div className="dad-chat-composer">
        {(activeGroup.participants?.length > 1) && (
          <div className="dad-mention-bar">
            {activeGroup.participants.map(p => (
              <button
                key={p.id}
                type="button"
                className="dad-mention-btn"
                onClick={() => appendMention(p.id)}
                title={p.task || p.description || p.name}
              >
                @{p.name || p.id}
              </button>
            ))}
          </div>
        )}

        <div className="dad-composer-row">
          <input
            ref={inputRef}
            type="text"
            className="dad-input"
            style={{ flex: 1 }}
            placeholder={t('interjectPlaceholder')}
            value={interjectInput}
            onChange={e => setInterjectInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void onInterject(activeGroup.id);
              }
            }}
          />
          <button
            type="button"
            className="dad-btn dad-btn-primary"
            disabled={busy || !interjectInput.trim()}
            onClick={() => void onInterject(activeGroup.id)}
          >
            {t('sendInterjectBtn')}
          </button>
        </div>
      </div>
    </div>
  );
}
