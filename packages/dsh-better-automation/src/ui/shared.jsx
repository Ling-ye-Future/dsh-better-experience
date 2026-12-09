import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  isDocumentVisible,
  subscribeDocumentVisibility,
} from '@local/dsh-better-shared/client';
export { BetterAutomationIcon, BetterAutomationMiniIcon } from './icons.jsx';
import {
  buildModelOptionGroups,
  decodeRouteValue,
  encodeRouteValue,
  ModelRouteSelect,
} from '@local/dsh-better-shared/model-select';
import {
  ACTIVE_DEBATE_PHASES,
  extractRecordMilestones,
  isDebatePhaseRunning,
  isDispatchMainMessage,
  resolveDispatchMainCheckpoint,
  summarizeDebateRecord,
} from '../record-summary.js';

export {
  ACTIVE_DEBATE_PHASES,
  extractRecordMilestones,
  isDebatePhaseRunning,
  isDispatchMainMessage,
  resolveDispatchMainCheckpoint,
};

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

export function isDebatePhaseControllable(phase) {
  return isDebatePhaseRunning(phase) || phase === 'paused';
}

export function getDebatePhaseLabel(phase, t) {
  if (phase === 'blind_round') return t('phaseBlind');
  if (phase === 'free_debate') return t('phaseFree');
  if (phase === 'synthesizing') return t('phaseSynth');
  if (phase === 'paused') return t('phasePaused');
  if (phase === 'completed') return t('phaseCompleted');
  if (phase === 'aborted') return t('phaseAborted');
  if (phase === 'error') return t('phaseError');
  return phase || '';
}

export {
  buildModelOptionGroups,
  decodeRouteValue,
  encodeRouteValue,
  ModelRouteSelect,
};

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

export function formatCountdown(nextIso, nowMs = Date.now()) {
  if (!nextIso) return '--:--';
  const targetMs = Date.parse(nextIso);
  if (!Number.isFinite(targetMs)) return '--:--';
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  const mins = String(Math.floor(diffSec / 60)).padStart(2, '0');
  const secs = String(diffSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

/**
 * Shared single module-level 1Hz ticker across all mounted CountdownBadge instances
 * so ticking timers never re-render parent panels or multiply intervals.
 */
let countdownNowMs = Date.now();
let countdownTimer = null;
let countdownVisUnsub = null;
const countdownListeners = new Set();

function notifyCountdownListeners() {
  countdownNowMs = Date.now();
  for (const cb of countdownListeners) cb();
}

function subscribeCountdownTick(listener) {
  countdownListeners.add(listener);
  if (countdownListeners.size === 1 && typeof window !== 'undefined' && typeof window.setInterval === 'function') {
    countdownNowMs = Date.now();
    countdownTimer = window.setInterval(() => {
      if (isDocumentVisible()) notifyCountdownListeners();
    }, 1000);
    countdownVisUnsub = subscribeDocumentVisibility(() => {
      if (isDocumentVisible()) notifyCountdownListeners();
    });
  }
  return () => {
    countdownListeners.delete(listener);
    if (countdownListeners.size === 0) {
      if (countdownTimer !== null && typeof window !== 'undefined') {
        window.clearInterval(countdownTimer);
      }
      countdownTimer = null;
      if (countdownVisUnsub) {
        countdownVisUnsub();
        countdownVisUnsub = null;
      }
    }
  };
}

function subscribeNoop() {
  return () => {};
}

function getCountdownSnapshot() {
  return countdownNowMs;
}

export function CountdownBadge({ targetAt, format }) {
  const nowMs = useSyncExternalStore(
    targetAt ? subscribeCountdownTick : subscribeNoop,
    getCountdownSnapshot,
    getCountdownSnapshot,
  );
  const text = formatCountdown(targetAt, nowMs);
  return typeof format === 'function' ? format(text) : text;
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
  return summarizeDebateRecord(rec, { prevItem });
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

/**
 * Shared top-level Master-Detail index list reused by BOTH CollaborationView and AutomationConsoleView.
 */
export function SessionIndexList({
  title = '',
  newLabel = '',
  emptyText = '',
  emptyNewLabel = '',
  items = [],
  onNew,
  onSelectItem,
  renderItem,
}) {
  return (
    <div className="dad-chat-shell">
      <div className="dad-subbar">
        <span className="dad-label dad-truncate">{title}</span>
        {typeof onNew === 'function' && (
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={onNew}
          >
            {newLabel}
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <div className="dad-index-empty">
          <div className="dad-meta">{emptyText}</div>
          {typeof onNew === 'function' && (
            <button
              type="button"
              className="dad-btn dad-btn-primary"
              onClick={onNew}
            >
              {emptyNewLabel || newLabel}
            </button>
          )}
        </div>
      ) : (
        <div className="dad-index-list" role="list">
          {items.map((item) => {
            const onActivate = () => onSelectItem?.(item.id);
            return (
              <div
                key={item.id}
                role="listitem"
                tabIndex={0}
                className="dad-index-item"
                onClick={onActivate}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onActivate();
                  }
                }}
              >
                {renderItem(item)}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Shared secondary subbar header with optional back-to-list button, session switcher popover, right actions, and overflow menu.
 */
export function SessionSubbarHeader({
  t,
  busy = false,
  dotTone = '',
  showDot = false,
  title = '',
  titleAttr = '',
  metaBadge = null,
  items = null,
  activeId = '',
  emptyText = '',
  onBack,
  onSelectItem,
  renderItemDotTone,
  renderItemRight,
  leftSlot = null,
  actions = null,
  onNew,
  openMinutesPath = '',
  hasFileOpener = false,
  openWorkspaceFile,
  renderMoreExtra,
  onDelete,
}) {
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const subbarRef = useRef(null);

  useDismissiblePopover(sessionMenuOpen, setSessionMenuOpen, subbarRef);
  useDismissiblePopover(moreMenuOpen, setMoreMenuOpen, subbarRef);

  const hasOverflow = Boolean(
    renderMoreExtra
    || (hasFileOpener && openMinutesPath)
    || typeof onDelete === 'function',
  );

  const closeMoreMenu = () => {
    setMoreMenuOpen(false);
    setConfirmDeleteId('');
  };

  return (
    <div ref={subbarRef} className="dad-subbar">
      {leftSlot || (
        <div className="dad-row-nowrap" style={{ flex: '1 1 auto', minInlineSize: 0, gap: 4 }}>
          {typeof onBack === 'function' && (
            <button
              type="button"
              className="dad-icon-btn dad-back-list-btn"
              title={t('backToListBtn')}
              aria-label={t('backToListBtn')}
              onClick={() => {
                setSessionMenuOpen(false);
                setMoreMenuOpen(false);
                onBack();
              }}
            >
              ←
            </button>
          )}
          <button
            type="button"
            className="dad-btn-ghost dad-session-trigger"
            onClick={() => {
              setMoreMenuOpen(false);
              setSessionMenuOpen(v => !v);
            }}
          >
            {showDot && <span className="dad-sdot" data-tone={dotTone || 'idle'} />}
            <span className="dad-label dad-truncate" title={titleAttr || title}>{title}</span>
            {metaBadge !== null && metaBadge !== '' && (
              <span className="dad-subtle dad-code">{metaBadge}</span>
            )}
            <span className="dad-subtle">▾</span>
          </button>
        </div>
      )}

      <div className="dad-row-nowrap" style={{ flex: 'none' }}>
        {actions}

        {typeof onNew === 'function' && (
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={() => {
              setSessionMenuOpen(false);
              setMoreMenuOpen(false);
              onNew();
            }}
          >
            {t('newBtn')}
          </button>
        )}

        {hasOverflow && (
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
        )}
      </div>

      {sessionMenuOpen && Array.isArray(items) && (
        <div className="dad-popover dad-popover-left" role="menu">
          {items.length === 0 ? (
            <div className="dad-subtle" style={{ padding: '6px 8px' }}>{emptyText}</div>
          ) : (
            items.map((item) => {
              const isCurrent = item.id === activeId;
              const itemDot = typeof renderItemDotTone === 'function' ? renderItemDotTone(item) : '';
              return (
                <button
                  key={item.id}
                  type="button"
                  className="dad-popover-item"
                  data-current={String(isCurrent)}
                  onClick={() => {
                    setSessionMenuOpen(false);
                    onSelectItem?.(item.id);
                  }}
                >
                  <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                    {itemDot && <span className="dad-sdot" data-tone={itemDot} />}
                    <span className="dad-truncate">{item.topic}</span>
                  </div>
                  {typeof renderItemRight === 'function' && (
                    <span className="dad-subtle dad-code">{renderItemRight(item)}</span>
                  )}
                </button>
              );
            })
          )}
        </div>
      )}

      {moreMenuOpen && hasOverflow && (
        <div className="dad-popover dad-popover-right" role="menu">
          {typeof renderMoreExtra === 'function' && renderMoreExtra({ closeMoreMenu })}

          {hasFileOpener && openMinutesPath && (
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => {
                closeMoreMenu();
                openWorkspaceFile?.(openMinutesPath);
              }}
            >
              <span>{t('openMinutesBtn')}</span>
            </button>
          )}

          {typeof onDelete === 'function' && activeId && (
            <>
              {(Boolean(renderMoreExtra) || (hasFileOpener && Boolean(openMinutesPath))) && (
                <div className="dad-popover-sep" />
              )}
              {confirmDeleteId === activeId ? (
                <div className="dad-space-between" style={{ padding: '4px 8px' }}>
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs dad-btn-danger"
                    disabled={busy}
                    onClick={() => {
                      closeMoreMenu();
                      void onDelete(activeId);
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
                  onClick={() => setConfirmDeleteId(activeId)}
                >
                  <span>{t('deleteGroupBtn')}</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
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

const HAS_STRUCTURED_SYNTAX_RE = /(?:^|\n)\s*(?:#{1,4}\s+|```|[-*]\s+|\d+\.\s+)|\*\*[^*\n]+\*\*|`[^`\n]+`|\[(?:Hypothesis|Stance-Shift(?:\s*:[^\]]*)?)\]/i;
const INLINE_TOKEN_RE = /(\[Hypothesis\]|\[Stance-Shift(?:\s*:\s*([^\]]+))?\]|`([^`\n]+)`|\*\*([^*\n]+)\*\*)/gi;

function renderInlineMarkdown(text, keyPrefix = 'inl') {
  const str = String(text ?? '');
  if (!str) return '';
  INLINE_TOKEN_RE.lastIndex = 0;
  const nodes = [];
  let lastIdx = 0;
  let match;
  let seq = 0;

  while ((match = INLINE_TOKEN_RE.exec(str)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(str.slice(lastIdx, match.index));
    }
    const full = match[0];
    if (/^\[Hypothesis\]$/i.test(full)) {
      nodes.push(
        <span key={`${keyPrefix}_${seq++}`} className="dad-inline-tag">
          <span className="dad-sdot" data-tone="accent" />
          <span>Hypothesis</span>
        </span>,
      );
    } else if (/^\[Stance-Shift/i.test(full)) {
      const detail = String(match[2] ?? '').trim();
      nodes.push(
        <span key={`${keyPrefix}_${seq++}`} className="dad-inline-tag">
          <span className="dad-sdot" data-tone="warn" />
          <span>{detail ? `Stance-Shift: ${detail}` : 'Stance-Shift'}</span>
        </span>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(
        <code key={`${keyPrefix}_${seq++}`} className="dad-md-inline-code">{match[3]}</code>,
      );
    } else if (match[4] !== undefined) {
      nodes.push(
        <strong key={`${keyPrefix}_${seq++}`}>{match[4]}</strong>,
      );
    } else {
      nodes.push(full);
    }
    lastIdx = match.index + full.length;
  }

  if (lastIdx === 0) return str;
  if (lastIdx < str.length) nodes.push(str.slice(lastIdx));
  return nodes;
}

export function renderStructuredMessageText(rawText) {
  const text = String(rawText ?? '');
  if (!text || !HAS_STRUCTURED_SYNTAX_RE.test(text)) {
    return text;
  }

  const lines = text.split(/\r?\n/);
  const blocks = [];
  let i = 0;
  let bIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*```([\w.-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={`blk_${bIdx++}`} className="dad-md-codeblock">
          {lang && <span className="dad-md-codelang">{lang}</span>}
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = headingMatch[2];
      blocks.push(
        <div key={`blk_${bIdx++}`} className="dad-md-h" data-level={String(level)}>
          {renderInlineMarkdown(content, `h_${bIdx}`)}
        </div>,
      );
      i += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`blk_${bIdx++}`} className="dad-md-list">
          {items.map((item, idx) => (
            <li key={`ul_${idx}`}>{renderInlineMarkdown(item, `ul_${bIdx}_${idx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={`blk_${bIdx++}`} className="dad-md-list">
          {items.map((item, idx) => (
            <li key={`ol_${idx}`}>{renderInlineMarkdown(item, `ol_${bIdx}_${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !/^\s*(?:```|#{1,4}\s+|[-*]\s+|\d+\.\s+)/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const joined = paraLines.join('\n');
    blocks.push(
      <div key={`blk_${bIdx++}`} className="dad-md-p">
        {renderInlineMarkdown(joined, `p_${bIdx}`)}
      </div>,
    );
  }

  return blocks.length > 0 ? blocks : text;
}

function deriveAutoRoundStatus(roundMessages, t) {
  for (const m of roundMessages) {
    if (!m || m.roleId !== 'system') continue;
    const txt = String(m.text ?? '');
    if (/异常|停滞|执行失败|返回为空/.test(txt)) {
      return { label: t('autoAnomalyTag'), dotTone: 'warn', accent: 'warn' };
    }
    if (/自动避让/.test(txt)) {
      return { label: t('autoYieldedTag'), dotTone: 'warn', accent: 'warn' };
    }
    if (m.linkedDebateId || /向群聊.*派发|派发协作任务/.test(txt)) {
      return { label: t('autoDispatchedGroup'), dotTone: 'accent', accent: 'neutral' };
    }
    if (isDispatchMainMessage(m)) {
      return { label: t('autoDispatchedMain'), dotTone: 'pass', accent: 'neutral' };
    }
  }
  return null;
}

/**
 * Shared minimalist editorial message thread used by BOTH CollaborationView and AutomationConsoleView.
 * Uses restrained neutral structured cards, alternating soft tint, explicit sequence/round pills,
 * and minimal semantic accents (red-team/warn, linked-session/self/latest-round).
 */
const MemoStructuredMessageText = memo(function MemoStructuredMessageText({ text }) {
  return renderStructuredMessageText(text);
});

const EMPTY_STREAM_LIST = [];

export function createDebateStreamStore() {
  let map = {};
  let version = 0;
  const cacheByDebate = new Map();
  const listeners = new Set();

  const notify = () => {
    version += 1;
    cacheByDebate.clear();
    for (const cb of listeners) cb();
  };

  return {
    subscribe(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    getVersion() {
      return version;
    },
    getForDebate(debateId) {
      if (!debateId) return EMPTY_STREAM_LIST;
      const hit = cacheByDebate.get(debateId);
      if (hit !== undefined) return hit;
      const list = [];
      for (const entry of Object.values(map)) {
        if (entry && entry.debateId === debateId) list.push(entry);
      }
      const res = list.length > 0 ? list : EMPTY_STREAM_LIST;
      cacheByDebate.set(debateId, res);
      return res;
    },
    hasKey(key) {
      return Boolean(map[key]);
    },
    upsert(streamKey, payload) {
      const existing = map[streamKey];
      const sameTemp = Boolean(
        existing
        && (!payload.tempMessageId || !existing.tempMessageId || existing.tempMessageId === payload.tempMessageId),
      );
      const nextText = typeof payload.delta === 'string'
        ? `${sameTemp ? (existing?.text || '') : ''}${payload.delta}`
        : (typeof payload.text === 'string' ? payload.text : (sameTemp ? (existing?.text || '') : ''));
      map = { ...map, [streamKey]: { ...payload, text: nextText } };
      notify();
    },
    deleteKeys(keys) {
      let changed = false;
      for (const k of keys) {
        if (k && map[k]) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      const next = { ...map };
      for (const k of keys) {
        if (k) delete next[k];
      }
      map = next;
      notify();
    },
    clearDebate(debateId) {
      let changed = false;
      const next = {};
      for (const [k, v] of Object.entries(map)) {
        if (v?.debateId && v.debateId !== debateId) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      if (!changed) return;
      map = next;
      notify();
    },
    clearAll() {
      if (Object.keys(map).length === 0) return;
      map = {};
      notify();
    },
  };
}

const LiveStreamAndActivity = memo(function LiveStreamAndActivity({
  t,
  debateId = '',
  streamStore = null,
  fallbackStreamingEntries = EMPTY_STREAM_LIST,
  activityEntries = EMPTY_STREAM_LIST,
  participantById,
  isAutoThread,
  isTimerPatrol,
  feedRef,
}) {
  const subscribedStreams = useSyncExternalStore(
    streamStore ? streamStore.subscribe : () => () => { /* noop */ },
    () => (streamStore ? streamStore.getForDebate(debateId) : EMPTY_STREAM_LIST),
    () => EMPTY_STREAM_LIST,
  );
  const streamingEntries = streamStore ? subscribedStreams : fallbackStreamingEntries;
  const activeStreamRoles = useMemo(() => {
    if (streamingEntries.length === 0) return null;
    const set = new Set();
    for (const s of streamingEntries) {
      if (s?.roleId) set.add(s.roleId);
    }
    return set;
  }, [streamingEntries]);

  useEffect(() => {
    if (streamingEntries.length === 0) return;
    const el = feedRef?.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 140) el.scrollTop = el.scrollHeight;
  }, [streamingEntries, feedRef]);

  return (
    <>
      {streamingEntries.map((stream) => {
        const participant = participantById.get(stream.roleId);
        const avatarText = normalizeMiniAvatarText(
          stream.roleAvatar || participant?.avatar,
          stream.roleName || stream.roleId,
        );
        const isSkeptic = !isAutoThread && Boolean(participant?.isSkeptic || stream.roleId === 'skeptic');
        const isLinkedSeat = !isAutoThread && Boolean(participant?.linkedSessionId);
        const streamAccent = isAutoThread ? 'primary' : (isSkeptic ? 'warn' : isLinkedSeat ? 'primary' : 'neutral');
        return (
          <div key={stream.tempMessageId || stream.roleId} className="dad-thread-item dad-msg-card" data-accent={streamAccent}>
            <div className="dad-thread-head dad-msg-card-head">
              <div className="dad-row-nowrap">
                <span className="dad-mini-avatar" data-skeptic={String(isSkeptic)}>
                  {isTimerPatrol ? <AlarmClockMiniIcon size={12} /> : avatarText}
                </span>
                <strong className="dad-label">{stream.roleName}</strong>
                <span className="dad-msg-tag">{t('speakingSuffix')}</span>
              </div>
            </div>
            <div className="dad-thread-body dad-msg-card-body">
              <div className="dad-msg-text" style={{ whiteSpace: 'pre-wrap' }}>{stream.text}</div>
            </div>
          </div>
        );
      })}

      {activityEntries.map((act) => {
        if (activeStreamRoles?.has(act.roleId)) return null;
        return (
          <div key={act.roleId} className="dad-sys-line">
            <span>{act.roleName} {act.detail}</span>
          </div>
        );
      })}
    </>
  );
});

export function MessageThreadFeed({
  t,
  sessionId = '',
  debateId = '',
  streamStore = null,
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
  onLocateMainCheckpoint,
  checkpointResult,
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

  const autoRoundStatusByRound = useMemo(() => {
    if (!isAutoThread) return new Map();
    const grouped = new Map();
    for (const m of messages) {
      if (!m?.patrolRound) continue;
      if (!grouped.has(m.patrolRound)) grouped.set(m.patrolRound, []);
      grouped.get(m.patrolRound).push(m);
    }
    const out = new Map();
    for (const [roundNum, list] of grouped.entries()) {
      const status = deriveAutoRoundStatus(list, t);
      if (status) out.set(roundNum, status);
    }
    return out;
  }, [isAutoThread, messages, t]);

  const isMsgFolded = (msg) => {
    if (!msg?.id) return false;
    if (foldedMsgIds[msg.id] !== undefined) return Boolean(foldedMsgIds[msg.id]);
    return Boolean(isAutoThread && msg.patrolRound && msg.patrolRound < latestAutoRound);
  };

  const visibleMessages = useMemo(() => {
    if (!isAutoThread) return messages;
    const ownerByPatrolRound = new Map();
    for (const x of messages) {
      if (x && x.roleId !== 'system' && x.roleId !== 'user' && x.patrolRound && !ownerByPatrolRound.has(x.patrolRound)) {
        ownerByPatrolRound.set(x.patrolRound, x);
      }
    }
    return messages.filter((m) => {
      if (!m) return false;
      if (m.roleId !== 'system') return true;
      const txt = String(m.text ?? '').trim();
      if (!txt) return false;
      if (/^[─—-]{2,}\s*第\s*\d+\s*次/.test(txt)) return false;
      if (
        m.patrolRound
        && m.patrolRound < latestAutoRound
        && !m.linkedDebateId
        && !isDispatchMainMessage(m)
        && !/自动避让|异常/.test(txt)
      ) {
        const ownerMsg = ownerByPatrolRound.get(m.patrolRound);
        if (ownerMsg && isMsgFolded(ownerMsg)) return false;
      }
      return true;
    });
  }, [isAutoThread, messages, latestAutoRound, foldedMsgIds]);

  const hasBlindMessages = useMemo(
    () => !isAutoThread && visibleMessages.some(m => m && m.roleId !== 'system' && m.roleId !== 'user' && m.isBlindOpening),
    [isAutoThread, visibleMessages],
  );

  const messageCount = visibleMessages.length;
  const streamingCount = streamingEntries.length;
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 140) el.scrollTop = el.scrollHeight;
  }, [messageCount, streamingCount]);

  let agentSeq = 0;
  let lastAgentRoleId = '';
  let altToggle = false;
  let shownBlindDivider = false;
  let shownFreeDivider = false;
  let shownLatestAutoDivider = false;

  return (
    <div ref={feedRef} className="dad-thread-feed">
      {introText && (
        <div className="dad-sys-line">
          <span>{introText}</span>
        </div>
      )}

      {visibleMessages.map((msg) => {
        if (msg.roleId === 'system') {
          const mainCheckpoint = isAutoThread && typeof onLocateMainCheckpoint === 'function'
            ? resolveDispatchMainCheckpoint(msg, { isBot: !isTimerPatrol, sessionId })
            : null;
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
              {mainCheckpoint && (
                <button
                  type="button"
                  className="dad-btn-link dad-checkpoint-locate-btn"
                  title={t('locateInMainTitle')}
                  onClick={() => onLocateMainCheckpoint(mainCheckpoint, msg.id)}
                >
                  {t('locateInMainBtn')}
                </button>
              )}
              {checkpointResult?.rowId === msg.id && (
                <span className="dad-checkpoint-result" role="status" data-error={checkpointResult.error || undefined}>
                  {checkpointResult.text}
                </span>
              )}
            </div>
          );
        }

        if (msg.roleId === 'user') {
          return (
            <div key={msg.id} className="dad-msg-card dad-thread-self" data-accent="primary">
              <div className="dad-msg-card-head">
                <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                  <span className="dad-msg-tag" data-kind="role">{msg.roleName || t('selfRoleLabel')}</span>
                </div>
                {msg.createdAt && <span className="dad-subtle dad-code">{formatShortTime(msg.createdAt)}</span>}
              </div>
              <div className="dad-msg-text"><MemoStructuredMessageText text={msg.text} /></div>
            </div>
          );
        }

        agentSeq += 1;
        const participant = participantById.get(msg.roleId);
        const avatarText = normalizeMiniAvatarText(
          msg.roleAvatar || participant?.avatar,
          msg.roleName || msg.roleId,
        );
        const isSkeptic = !isAutoThread && Boolean(participant?.isSkeptic || msg.roleId === 'skeptic');
        const isLinkedSeat = !isAutoThread && Boolean(participant?.linkedSessionId);
        const folded = isMsgFolded(msg);

        let phaseDivider = null;
        if (!isAutoThread && hasBlindMessages) {
          if (msg.isBlindOpening && !shownBlindDivider) {
            shownBlindDivider = true;
            phaseDivider = t('phaseBlind');
          } else if (!msg.isBlindOpening && shownBlindDivider && !shownFreeDivider) {
            shownFreeDivider = true;
            phaseDivider = t('phaseFree');
          }
        } else if (
          isAutoThread
          && latestAutoRound > 1
          && msg.patrolRound === latestAutoRound
          && !shownLatestAutoDivider
        ) {
          shownLatestAutoDivider = true;
          phaseDivider = t('latestRoundDivider').replace('{round}', String(latestAutoRound));
        }

        if (isAutoThread) {
          altToggle = Boolean(msg.patrolRound ? msg.patrolRound % 2 === 0 : agentSeq % 2 === 0);
        } else {
          if (lastAgentRoleId && lastAgentRoleId !== msg.roleId) {
            altToggle = !altToggle;
          }
          lastAgentRoleId = msg.roleId;
        }

        const autoRoundStatus = isAutoThread && msg.patrolRound
          ? autoRoundStatusByRound.get(msg.patrolRound) || null
          : null;
        const cardAccent = isAutoThread
          ? (autoRoundStatus?.accent === 'warn'
            ? 'warn'
            : (msg.patrolRound && msg.patrolRound === latestAutoRound ? 'primary' : 'neutral'))
          : (isSkeptic ? 'warn' : isLinkedSeat ? 'primary' : 'neutral');

        const roundLabel = isAutoThread && msg.patrolRound
          ? t('roundBadge').replace('{round}', String(msg.patrolRound))
          : `#${agentSeq}`;

        return (
          <div key={msg.id} className="dad-thread-group">
            {phaseDivider && (
              <div className="dad-round-sep">
                <span>{phaseDivider}</span>
              </div>
            )}

            <div
              className="dad-thread-item dad-msg-card"
              data-accent={cardAccent}
              data-alt={String(altToggle)}
              data-folded={String(folded)}
            >
              <div className="dad-thread-head dad-msg-card-head">
                <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                  {(!isAutoThread || !folded) && (
                    <span className="dad-mini-avatar" data-skeptic={String(isSkeptic)}>
                      {isTimerPatrol ? <AlarmClockMiniIcon size={12} /> : avatarText}
                    </span>
                  )}
                  {(!isAutoThread || !folded) && (
                    <strong className="dad-label dad-truncate">{msg.roleName || msg.roleId}</strong>
                  )}
                  <span className="dad-msg-tag" data-kind="seq">{roundLabel}</span>
                  {!isAutoThread && msg.isBlindOpening && (
                    <span className="dad-msg-tag">{t('blindBadge')}</span>
                  )}
                  {!isAutoThread && msg.mentionHop > 0 && (
                    <span className="dad-msg-tag">{`${t('hopBadge')} ${msg.mentionHop}/2`}</span>
                  )}
                  {!isAutoThread && isSkeptic && (
                    <span className="dad-msg-tag" data-kind="role">{t('skepticTag')}</span>
                  )}
                  {!isAutoThread && isLinkedSeat && (
                    <span className="dad-msg-tag" data-kind="role">{t('linkedSessionSeatTag')}</span>
                  )}
                  {isAutoThread && autoRoundStatus && (
                    <span className="dad-msg-tag" data-kind={autoRoundStatus.accent === 'warn' ? 'role' : 'status'}>
                      <span className="dad-sdot" data-tone={autoRoundStatus.dotTone} />
                      <span>{autoRoundStatus.label}</span>
                    </span>
                  )}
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

              <div className="dad-thread-body dad-msg-card-body">
                {msg.moderatorNote && !folded && (
                  <div className="dad-subtle">{t('moderatorPrefix')}{msg.moderatorNote}</div>
                )}

                {folded ? (
                  <div className="dad-msg-folded">{msg.text}</div>
                ) : (
                  <div className="dad-msg-text"><MemoStructuredMessageText text={msg.text} /></div>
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
          </div>
        );
      })}

      <LiveStreamAndActivity
        t={t}
        debateId={debateId}
        streamStore={streamStore}
        fallbackStreamingEntries={streamingEntries}
        activityEntries={activityEntries}
        participantById={participantById}
        isAutoThread={isAutoThread}
        isTimerPatrol={isTimerPatrol}
        feedRef={feedRef}
      />
    </div>
  );
}

/**
 * Shared minimalist bottom composer (1-to-4 row auto-resizing textarea + consistent @mention insertion).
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

  useEffect(() => {
    const el = inputRef.current;
    if (!el || typeof window === 'undefined') return;
    el.style.height = 'auto';
    const nextHeight = Math.min(92, Math.max(30, el.scrollHeight || 30));
    el.style.height = `${nextHeight}px`;
  }, [value]);

  const formatMentionToken = (participant) => {
    const compactName = String(participant?.name || '').replace(/\s+/g, '');
    return compactName || String(participant?.id || '').trim();
  };

  const insertMention = (participant) => {
    const token = formatMentionToken(participant);
    if (!token) return;
    const mentionStr = `@${token}`;
    const cur = String(value ?? '');
    const el = inputRef.current;
    const selStart = typeof el?.selectionStart === 'number' ? el.selectionStart : cur.length;
    const selEnd = typeof el?.selectionEnd === 'number' ? el.selectionEnd : cur.length;

    const before = cur.slice(0, selStart);
    const after = cur.slice(selEnd);
    const trimmedBefore = before.trimEnd();
    if (trimmedBefore.endsWith(mentionStr)) {
      el?.focus?.();
      return;
    }

    const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const trail = after.length > 0 && /^\s/.test(after) ? '' : ' ';
    const inserted = `${lead}${mentionStr}${trail}`;
    const nextValue = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;

    onChange?.(nextValue);
    if (el && typeof el.focus === 'function') {
      el.focus();
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          try {
            el.setSelectionRange(nextCursor, nextCursor);
          } catch {
            // Ignore selection errors in detached nodes.
          }
        });
      }
    }
  };

  return (
    <div className="dad-chat-composer">
      {showMentions && participants.length > 1 && (
        <div className="dad-mention-bar">
          {participants.map((p) => {
            const token = formatMentionToken(p);
            return (
              <button
                key={p.id}
                type="button"
                className="dad-mention-btn"
                onClick={() => insertMention(p)}
                title={p.task || p.description || p.name}
              >
                @{token}
              </button>
            );
          })}
        </div>
      )}

      <div className="dad-composer-row">
        <textarea
          ref={inputRef}
          rows={1}
          className="dad-input dad-composer-textarea"
          placeholder={placeholder}
          value={value}
          onChange={e => onChange?.(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter'
              && !e.shiftKey
              && !e.nativeEvent?.isComposing
              && !disabled
              && String(value ?? '').trim()
            ) {
              e.preventDefault();
              onSubmit();
            }
          }}
        />
        <button
          type="button"
          className="dad-btn dad-btn-primary"
          disabled={disabled || !String(value ?? '').trim()}
          onClick={onSubmit}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}
