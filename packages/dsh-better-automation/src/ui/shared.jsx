import { useEffect, useMemo, useRef } from 'react';

export const GUARDRAIL_ORDER = [
  'eval_integrity',
  'ablation_control',
  'paper_fidelity',
  'anti_thrashing_ledger',
];

export const GUARDRAIL_LABEL_KEYS = {
  eval_integrity: 'guardEval',
  ablation_control: 'guardAblation',
  paper_fidelity: 'guardFidelity',
  anti_thrashing_ledger: 'guardThrash',
};

export function encodeRouteValue(route) {
  if (!route || !route.provider || !route.model) return '';
  return `${route.provider}:::${route.model}`;
}

export function decodeRouteValue(val) {
  if (!val || typeof val !== 'string' || !val.includes(':::')) return null;
  const [provider, ...rest] = val.split(':::');
  const model = rest.join(':::');
  return provider && model ? { provider: provider.trim(), model: model.trim() } : null;
}

export function formatShortTime(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const parsed = new Date(iso);
  if (!Number.isNaN(parsed.getTime())) {
    const hh = String(parsed.getHours()).padStart(2, '0');
    const mm = String(parsed.getMinutes()).padStart(2, '0');
    const ss = String(parsed.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  const timePart = iso.slice(11, 19);
  if (timePart) return timePart;
  return iso.slice(0, 16);
}

export function formatCountdown(nextIso, nowMs) {
  if (!nextIso) return '--:--';
  const diffSec = Math.max(0, Math.ceil((Date.parse(nextIso) - nowMs) / 1000));
  const mins = String(Math.floor(diffSec / 60)).padStart(2, '0');
  const secs = String(diffSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export function parsePositiveInt(raw, fallback, min = 1) {
  const n = Math.floor(Number(String(raw ?? '').trim()));
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function createInitialTaskRows(seedTasks = ['', '']) {
  return seedTasks.map((task, idx) => ({
    id: `task_${idx + 1}`,
    task,
    showModel: false,
    route: '',
  }));
}

export function formatAuditTrigger(trigger, t) {
  if (trigger === 'immutable-path-guard') return t('triggerImmutable');
  if (trigger === 'step-checkpoint') return t('triggerStep');
  if (trigger === 'turn-end') return t('triggerTurnEnd');
  return t('triggerManual');
}

export function summarizeClientRecord(rec, prevItem = null) {
  const linkedSet = new Set(prevItem?.linkedDebateIds || []);
  const milestones = [];
  for (const m of rec.messages || []) {
    if (m?.linkedDebateId) linkedSet.add(m.linkedDebateId);
    if (!m || m.roleId !== 'system' || !m.text) continue;
    const text = String(m.text).trim();
    let kind = '';
    if (m.linkedDebateId || /派发协作任务/.test(text)) kind = 'dispatch-group';
    else if (/派发下一步任务|自动提醒主对话/.test(text)) kind = 'dispatch-main';
    else if (/自动避让/.test(text)) kind = 'yield';
    else if (/已自动完成|停表/.test(text)) kind = 'done';
    else if (/群聊已建立|实证反馈/.test(text)) kind = 'group-lifecycle';
    if (kind) {
      milestones.push({
        id: m.id || `${rec.id}_${milestones.length}`,
        debateId: rec.id,
        topic: rec.topic || '',
        isBot: rec.patrol?.trigger === 'turn_end',
        isPatrol: Boolean(rec.patrol),
        kind,
        text,
        linkedDebateId: m.linkedDebateId || '',
        createdAt: m.createdAt || rec.updatedAt || '',
      });
    }
  }
  if (!rec.patrol && rec.synthesis?.consensus) {
    milestones.push({
      id: `${rec.id}_synth`,
      debateId: rec.id,
      topic: rec.topic || '',
      isBot: false,
      isPatrol: false,
      kind: 'summary',
      text: `${String(rec.synthesis.consensus).replace(/\s+/g, ' ').slice(0, 96)}`,
      linkedDebateId: '',
      createdAt: rec.updatedAt || '',
    });
  }
  return {
    id: rec.id,
    sessionId: rec.sessionId || prevItem?.sessionId || '',
    mode: rec.mode || 'template',
    topic: rec.topic,
    phase: rec.phase,
    running: ['blind_round', 'free_debate', 'synthesizing'].includes(rec.phase),
    turnCount: rec.turnCount ?? 0,
    maxTurns: rec.maxTurns ?? 6,
    isPatrol: Boolean(rec.patrol),
    isBot: rec.patrol?.trigger === 'turn_end',
    targetChannel: rec.patrol?.targetChannel || 'main',
    targetDebateId: rec.patrol?.targetDebateId || '',
    patrolEnabled: Boolean(rec.patrol?.enabled),
    patrolRunCount: rec.patrol?.runCount ?? 0,
    patrolMaxRuns: rec.patrol?.maxRuns ?? 0,
    intervalMinutes: rec.patrol?.intervalMinutes ?? prevItem?.intervalMinutes ?? 0,
    nextRunAt: rec.patrol?.nextRunAt || null,
    lastVerdict: rec.patrol?.lastVerdict || '',
    membersCount: (rec.participants?.length || 0) + 1,
    participantsBrief: (rec.participants || []).slice(0, 8).map(p => ({
      id: p.id,
      name: p.name,
      badge: p.badge || '',
      isSkeptic: Boolean(p.isSkeptic),
      task: String(p.task || p.description || '').replace(/\s+/g, ' ').trim().slice(0, 64),
      model: rec.taskModelOverrides?.[p.id]?.model || '',
    })),
    linkedDebateIds: [...linkedSet],
    milestones: milestones.slice(-5).reverse(),
    messageCount: (rec.messages || []).filter(m => m.roleId !== 'system').length,
    updatedAt: rec.updatedAt,
  };
}

export function useDismissiblePopover(open, setOpen, containerRef) {
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const onDown = (ev) => {
      if (containerRef.current && !containerRef.current.contains(ev.target)) {
        setOpen(false);
      }
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, setOpen, containerRef]);
}

export function AlarmClockIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="13" r="7.5" />
      <path d="M4.2 6.2 7.2 3.5" />
      <path d="M19.8 6.2 16.8 3.5" />
      <path d="M12 9v4.2l2.8 1.8" />
      <path d="M7.5 19.5 5.8 21.2" />
      <path d="M16.5 19.5 18.2 21.2" />
    </svg>
  );
}

export function AlarmClockMiniIcon({ size = 13 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8.8" r="5.1" />
      <path d="M2.8 4.3 5 2.4M13.2 4.3 11 2.4" />
      <path d="M8 6.1v2.8l1.9 1.2" />
    </svg>
  );
}

export function RefreshMiniIcon({ size = 13 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

export function GearMiniIcon({ size = 13.5 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

export function MoreHorizontalIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="5" cy="12" r="1.25" fill="currentColor" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" />
      <circle cx="19" cy="12" r="1.25" fill="currentColor" />
    </svg>
  );
}

function normalizeMiniAvatarText(rawAvatar, fallbackName) {
  const raw = String(rawAvatar || '').trim();
  if (raw === 'Bot') return 'B';
  if (raw === '巡') return 'P';
  if (raw) return raw.slice(0, 2);
  return String(fallbackName || 'A').trim().slice(0, 1) || 'A';
}

/**
 * Shared minimalist editorial message thread used by BOTH CollaborationView and AutomationConsoleView.
 */
export function MessageThreadFeed({
  t,
  introText = '',
  messages = [],
  participants = [],
  isAutoThread = false,
  isTimerPatrol = false,
  streamingEntries = [],
  activityEntries = [],
  foldedMsgIds = {},
  onToggleMsgFold,
  onOpenLinkedDebate,
  openWorkspaceFile,
}) {
  const feedRef = useRef(null);

  const participantById = useMemo(() => {
    const map = new Map();
    for (const p of participants) {
      if (p?.id) map.set(p.id, p);
    }
    return map;
  }, [participants]);

  const latestAutoRound = useMemo(() => {
    if (!isAutoThread) return 0;
    let maxR = 0;
    for (const m of messages) {
      if (m && m.roleId !== 'system' && m.roleId !== 'user' && (m.patrolRound || 0) > maxR) {
        maxR = m.patrolRound;
      }
    }
    return maxR;
  }, [isAutoThread, messages]);

  const isMsgFolded = (msg) => {
    if (!msg?.id) return false;
    if (foldedMsgIds[msg.id] !== undefined) return Boolean(foldedMsgIds[msg.id]);
    return Boolean(isAutoThread && msg.patrolRound && msg.patrolRound < latestAutoRound);
  };

  const visibleMessages = useMemo(() => {
    if (!isAutoThread) return messages;
    return messages.filter((m) => {
      if (!m) return false;
      if (m.roleId !== 'system') return true;
      const txt = String(m.text ?? '').trim();
      if (!txt) return false;
      // Skip redundant pre-round divider ("── 第 N 次自动推进 · 10:20:42 ──")
      if (/^[─—-]{2,}\s*第\s*\d+\s*次/.test(txt)) return false;
      // When an older patrol round is folded, hide its routine post-tick status line unless it's a yield/anomaly/link
      if (
        m.patrolRound
        && m.patrolRound < latestAutoRound
        && !m.linkedDebateId
        && !/自动避让|异常/.test(txt)
      ) {
        const ownerMsg = messages.find(
          x => x && x.roleId !== 'system' && x.roleId !== 'user' && x.patrolRound === m.patrolRound,
        );
        if (ownerMsg && isMsgFolded(ownerMsg)) return false;
      }
      return true;
    });
  }, [isAutoThread, messages, latestAutoRound, foldedMsgIds]);

  const messageCount = visibleMessages.length;
  const streamingCount = streamingEntries.length;
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 140) el.scrollTop = el.scrollHeight;
  }, [messageCount, streamingCount]);

  return (
    <div ref={feedRef} className="dad-thread-feed">
      {introText && (
        <div className="dad-sys-line">
          <span>{introText}</span>
        </div>
      )}

      {visibleMessages.map((msg) => {
        if (msg.roleId === 'system') {
          return (
            <div key={msg.id} className="dad-sys-line">
              <span>{msg.text}</span>
              {msg.linkedDebateId && typeof onOpenLinkedDebate === 'function' && (
                <button
                  type="button"
                  className="dad-btn-link"
                  onClick={() => onOpenLinkedDebate(msg.linkedDebateId)}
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
        const avatarText = normalizeMiniAvatarText(
          msg.roleAvatar || participant?.avatar,
          msg.roleName || msg.roleId,
        );
        const isSkeptic = !isAutoThread && Boolean(participant?.isSkeptic || msg.roleId === 'skeptic');
        const roleNote = isAutoThread
          ? (msg.patrolRound ? `#${msg.patrolRound}` : '')
          : msg.isBlindOpening
            ? t('blindBadge')
            : msg.mentionHop > 0
              ? `${t('hopBadge')} ${msg.mentionHop}/2`
              : isSkeptic
                ? t('skepticTag')
                : '';
        const folded = isMsgFolded(msg);

        return (
          <div key={msg.id} className="dad-thread-item">
            <div className="dad-thread-head">
              <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                <span className="dad-mini-avatar" data-skeptic={String(isSkeptic)}>
                  {isTimerPatrol ? <AlarmClockMiniIcon size={12} /> : avatarText}
                </span>
                <strong className="dad-label dad-truncate">{msg.roleName || msg.roleId}</strong>
                {roleNote && <span style={{ flex: 'none' }}>· {roleNote}</span>}
              </div>

              <div className="dad-row-nowrap" style={{ flex: 'none' }}>
                {msg.createdAt && <span className="dad-code">{formatShortTime(msg.createdAt)}</span>}
                {typeof onToggleMsgFold === 'function' && (
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    onClick={() => onToggleMsgFold(msg.id, !folded)}
                  >
                    {folded ? t('unfoldMsgBtn') : t('foldMsgBtn')}
                  </button>
                )}
              </div>
            </div>

            <div className="dad-thread-body">
              {msg.moderatorNote && !folded && (
                <div className="dad-subtle">{t('moderatorPrefix')}{msg.moderatorNote}</div>
              )}

              {folded ? (
                <div className="dad-msg-folded">{msg.text}</div>
              ) : (
                <div className="dad-msg-text">{msg.text}</div>
              )}

              {!folded && ((msg.verifiedCitations?.length > 0) || (msg.unverifiedClaims?.length > 0)) && (
                <div className="dad-row">
                  {(msg.verifiedCitations || []).map((vc, i) => (
                    <button
                      key={`${vc.ref}-${i}`}
                      type="button"
                      className="dad-cite-link"
                      onClick={() => openWorkspaceFile?.(vc.path)}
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
        const avatarText = normalizeMiniAvatarText(
          stream.roleAvatar || participant?.avatar,
          stream.roleName || stream.roleId,
        );
        return (
          <div key={stream.tempMessageId || stream.roleId} className="dad-thread-item">
            <div className="dad-thread-head">
              <div className="dad-row-nowrap">
                <span className="dad-mini-avatar">
                  {isTimerPatrol ? <AlarmClockMiniIcon size={12} /> : avatarText}
                </span>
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
  );
}

/**
 * Shared minimalist bottom composer used by BOTH CollaborationView and AutomationConsoleView.
 */
export function ThreadComposer({
  participants = [],
  showMentions = false,
  placeholder,
  value,
  onChange,
  onSubmit,
  submitLabel,
  disabled = false,
}) {
  const inputRef = useRef(null);

  const appendMention = (roleId) => {
    onChange((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${roleId} `;
    });
    inputRef.current?.focus?.();
  };

  return (
    <div className="dad-chat-composer">
      {showMentions && participants.length > 1 && (
        <div className="dad-mention-bar">
          {participants.map(p => (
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
          placeholder={placeholder}
          value={value}
          onChange={e => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !disabled && value.trim()) {
              e.preventDefault();
              onSubmit();
            }
          }}
        />
        <button
          type="button"
          className="dad-btn dad-btn-primary"
          disabled={disabled || !value.trim()}
          onClick={onSubmit}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}
