import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  buildRemoteCommandExecutor,
  ensureStyles,
  getComposerHubActive,
  isDocumentVisible,
  readClientService,
  resolveComposerSessionId,
  resolveHostApiUrl,
  shallowEqual,
  subscribeComposerHubActive,
  subscribeDocumentVisibility,
} from '@local/dsh-better-shared/client';
import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import {
  BUILTIN_ROLES,
  DEBATE_TEMPLATES,
  DEFAULT_BOT_TASKS,
  DEFAULT_PATROL_TASKS,
} from './roles-presets.js';
import css from './styles.js';
import { CHECKPOINT_KIND, checkpointDefinition } from './checkpoint.js';
import { locateConversationCheckpoint } from './checkpoint-navigation.js';
export { clearLocatedCheckpointFlash, locateConversationCheckpoint } from './checkpoint-navigation.js';
import { AutomationConsoleView } from './ui/AutomationConsoleView.jsx';
import { CollaborationView } from './ui/CollaborationView.jsx';
export { CollaborationView } from './ui/CollaborationView.jsx';
export { LinkedSessionChips, buildOrchestrationModel, computeFitViewport } from './ui/orch-views.jsx';
import { OrchestrationView } from './ui/OrchestrationView.jsx';
import { RolePresetsView } from './ui/RolePresetsView.jsx';
import { SupervisorView } from './ui/SupervisorView.jsx';
import {
  BetterAutomationIcon,
  BetterAutomationMiniIcon,
  GearMiniIcon,
  RefreshMiniIcon,
  buildModelOptionGroups,
  createInitialTaskRows,
  decodeRouteValue,
  encodeRouteValue,
  isDebatePhaseRunning,
  parsePositiveInt,
  summarizeClientRecord,
} from './ui/shared.jsx';

const PLUGIN_ID = '@local/dsh-better-automation';
const LOCALE_NS = 'agentsDebate';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
export const WORKBENCH_TAB_ID = 'agents-debate:workbench';

export const inject = ['slots', 'locale'];

const COMBINED_CSS = `${minimalistCss}\n${css}`;

function injectStyles() {
  ensureStyles(PLUGIN_ID, COMBINED_CSS);
}

function resolveApiUrl(subPath, betterSidebar) {
  try {
    return resolveHostApiUrl(betterSidebar ? { betterSidebar } : undefined, subPath);
  } catch {
    return resolveHostApiUrl(undefined, subPath);
  }
}

async function callDebateRpc(payload, betterSidebar) {
  const res = await fetch(resolveApiUrl('agents-debate/api/rpc', betterSidebar), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

function useComposerHubActive() {
  return useSyncExternalStore(subscribeComposerHubActive, getComposerHubActive, getComposerHubActive);
}

function parseCsvList(raw) {
  return String(raw ?? '')
    .split(/[\r\n,]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function parseLineList(raw) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
}

const SIDECHAT_LAST_THREAD_STORAGE_KEY = 'dsh-sidebar:v1:last-sidechat-thread';
const SIDECHAT_TITLE_PREFIX_RE = /^\s*Side:\s*/i;
const SIDECHAT_NEW_THREAD_RE = /^\s*Side:\s*New thread\s*$/i;
const SUBAGENT_CHAT_KIND = 'subagentchat';
const SUBAGENT_CHAT_URI_PREFIX = 'dsh-resource://subagentchat/session/';
const VALID_SUBAGENT_MODES = new Set(['one-shot', 'continuable', 'unknown']);

export function buildSubagentChatResource(clientSessionsSvc, subagentId, fallbackParentId = '') {
  const childId = String(subagentId ?? '').trim();
  if (!childId) return null;
  let addr = null;
  try {
    addr = clientSessionsSvc?.subagentAddress?.(childId) || null;
  } catch {
    addr = null;
  }
  const parentSessionId = String(
    addr?.parentSessionId || addr?.rootId || fallbackParentId || '',
  ).trim();
  if (!parentSessionId) return null;

  let rawMode = addr?.mode;
  if (!rawMode) {
    try {
      const catalog = clientSessionsSvc?.list?.getSnapshot?.()
        ?.projectionsBySession?.[parentSessionId]?.values?.subagentCatalog;
      if (Array.isArray(catalog)) {
        rawMode = catalog.find(entry => entry?.id === childId)?.mode;
      }
    } catch {
      rawMode = undefined;
    }
  }
  const mode = VALID_SUBAGENT_MODES.has(rawMode) ? rawMode : 'unknown';
  const query = `parent=${encodeURIComponent(parentSessionId)}&mode=${encodeURIComponent(mode)}`;
  return {
    uri: `${SUBAGENT_CHAT_URI_PREFIX}${encodeURIComponent(childId)}?${query}`,
    address: { parentSessionId, childSessionId: childId, mode },
  };
}

export function openSubagentInSidebar({
  clientSessionsSvc,
  clientSidebarRight,
  clientSidebarRightTabs,
  onSubagentJump,
  fallbackSessionId = '',
  subagentId = '',
  parentSessionId = '',
}) {
  if (!subagentId) return false;
  const resolved = buildSubagentChatResource(
    clientSessionsSvc,
    subagentId,
    parentSessionId || fallbackSessionId,
  );
  const canUseAside = Boolean(
    typeof clientSidebarRight?.openResource === 'function'
    && (
      typeof clientSidebarRightTabs?.get !== 'function'
      || clientSidebarRightTabs.get(SUBAGENT_CHAT_KIND) !== undefined
    ),
  );
  if (canUseAside && resolved) {
    try {
      clientSidebarRight.openResource(resolved.uri, { kind: SUBAGENT_CHAT_KIND });
      return true;
    } catch {
      // Fall through to secondary jump surfaces if no sidebar seat is mounted.
    }
  }
  try {
    if (typeof clientSessionsSvc?.openSubagent === 'function' && resolved) {
      clientSessionsSvc.openSubagent(resolved.address);
      return true;
    }
    if (typeof onSubagentJump === 'function') {
      onSubagentJump(subagentId);
      return true;
    }
  } catch {
    // Optional subagent jump surface unavailable.
  }
  return false;
}


function cleanClientSidechatTitle(rawTitle = '') {
  const str = String(rawTitle ?? '').trim();
  if (!str || SIDECHAT_NEW_THREAD_RE.test(str)) return '';
  return str.replace(SIDECHAT_TITLE_PREFIX_RE, '').trim();
}

function checkpointName(t, { isBot, round }) {
  const mode = t(isBot ? 'modeBot' : 'modePatrol');
  return round > 0 ? mode + ' · ' + t(isBot ? 'checkpointBotRound' : 'checkpointPatrolRound').replace('{round}', String(round)) : mode;
}

export function CheckpointRow({ node, checkpointSessionId, t }) {
  const { id, kind, round, mode, excerpt, time, queued } = node.data;
  const status = queued ? 'checkpointQueued' : mode === 'inject' ? 'checkpointSilent' : 'checkpointDelivered';
  const date = new Date(time);
  const validTime = time != null && Number.isFinite(date.getTime());
  const name = checkpointName(t, { isBot: kind === 'bot', round });
  return (
    <div tabIndex={-1} role="group" aria-label={name}
      className="dad-main-checkpoint" data-dad-checkpoint-id={id} data-dad-checkpoint-session={checkpointSessionId}
      data-mode={mode}>
      <div className="dad-main-checkpoint-head">
        <span className="dad-main-checkpoint-dot" aria-hidden="true" />
        <strong>{name}</strong>
        <span className="dad-main-checkpoint-badge">{t(status)}</span>
        {validTime && <time dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}
      </div>
      {excerpt && <div className="dad-main-checkpoint-text">{excerpt}</div>}
    </div>
  );
}

function normalizeCapsuleSupervise(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    active: Boolean(raw.active),
    lastVerdict: raw.lastVerdict || 'IDLE',
    auditing: Boolean(raw.auditing),
    pendingWarningsCount: Number(raw.pendingWarningsCount) || 0,
  };
}

function normalizeCapsuleDebate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    running: Boolean(raw.running),
    paused: Boolean(raw.paused),
    patrolActive: Boolean(raw.patrolActive),
    debateId: raw.debateId ?? null,
    phase: raw.phase ?? null,
  };
}

const CAPSULE_ACTIVE_POLL_MS = 4000;
const CAPSULE_IDLE_POLL_MS = 15_000;

export function SuperviseCapsuleControl(props) {
  const {
    sessionId: injectedSessionId,
    useProjection,
    executeCommand,
    openWorkbench,
    t: rawT,
    locked = false,
  } = props;
  const sessionId = injectedSessionId ?? props.session?.id;
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);
  const hubActive = useComposerHubActive();

  useEffect(injectStyles, []);

  const projected = typeof useProjection === 'function' ? useProjection('agentsDebate') : undefined;
  const [liveState, setLiveState] = useState({ active: false, lastVerdict: 'IDLE', auditing: false, pendingWarningsCount: 0 });
  const [debateLive, setDebateLive] = useState({ running: false, paused: false, patrolActive: false, debateId: null, phase: null });
  const [enabledInConfig, setEnabledInConfig] = useState(true);
  const [debateEnabledInConfig, setDebateEnabledInConfig] = useState(true);
  const [showCapsuleInConfig, setShowCapsuleInConfig] = useState(true);
  const [busy, setBusy] = useState(false);

  const mountedRef = useRef(true);
  const pollSeqRef = useRef(0);
  const rescheduleRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const isCapsuleActive = Boolean(
    liveState.active
    || projected?.active
    || liveState.auditing
    || debateLive?.running
    || debateLive?.paused
    || debateLive?.patrolActive,
  );
  const pollIntervalRef = useRef(isCapsuleActive ? CAPSULE_ACTIVE_POLL_MS : CAPSULE_IDLE_POLL_MS);
  const prevCapsuleActiveRef = useRef(isCapsuleActive);
  pollIntervalRef.current = isCapsuleActive ? CAPSULE_ACTIVE_POLL_MS : CAPSULE_IDLE_POLL_MS;

  useEffect(() => {
    if (!prevCapsuleActiveRef.current && isCapsuleActive) {
      rescheduleRef.current?.();
    }
    prevCapsuleActiveRef.current = isCapsuleActive;
  }, [isCapsuleActive]);

  const refreshCapsule = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function' || !isDocumentVisible()) return;
    const reqSeq = ++pollSeqRef.current;
    try {
      const data = await callDebateRpc({ action: 'capsule-state', sessionId });
      if (!mountedRef.current || reqSeq !== pollSeqRef.current) return;
      if (data.config) {
        if (typeof data.config.enableSupervisor === 'boolean') {
          setEnabledInConfig(prev => (prev === data.config.enableSupervisor ? prev : data.config.enableSupervisor));
        }
        if (typeof data.config.enableDebate === 'boolean') {
          setDebateEnabledInConfig(prev => (prev === data.config.enableDebate ? prev : data.config.enableDebate));
        }
        if (typeof data.config.showSuperviseCapsule === 'boolean') {
          setShowCapsuleInConfig(prev => (prev === data.config.showSuperviseCapsule ? prev : data.config.showSuperviseCapsule));
        }
      }
      const nextSup = normalizeCapsuleSupervise(data.supervise);
      if (nextSup) {
        setLiveState(prev => (shallowEqual(prev, nextSup) ? prev : nextSup));
      }
      const nextDebate = normalizeCapsuleDebate(data.debate);
      if (nextDebate) {
        setDebateLive(prev => (shallowEqual(prev, nextDebate) ? prev : nextDebate));
      }
    } catch {
      // Ignore transient poll error.
    }
  }, [sessionId]);

  useEffect(() => {
    pollSeqRef.current += 1;
    if (!sessionId || hubActive) return undefined;
    let disposed = false;
    let timer = null;

    const clearTimer = () => {
      if (timer !== null && typeof window !== 'undefined') {
        window.clearTimeout(timer);
      }
      timer = null;
    };

    const scheduleNext = () => {
      clearTimer();
      if (disposed || typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
      if (!isDocumentVisible()) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (disposed || !isDocumentVisible()) return;
        void refreshCapsule().finally(scheduleNext);
      }, pollIntervalRef.current);
    };

    rescheduleRef.current = scheduleNext;

    if (isDocumentVisible()) {
      void refreshCapsule().finally(scheduleNext);
    }

    const unsubVis = subscribeDocumentVisibility(() => {
      if (disposed) return;
      if (isDocumentVisible()) {
        clearTimer();
        void refreshCapsule().finally(scheduleNext);
      } else {
        clearTimer();
      }
    });

    return () => {
      disposed = true;
      if (rescheduleRef.current === scheduleNext) {
        rescheduleRef.current = null;
      }
      clearTimer();
      unsubVis();
    };
  }, [sessionId, hubActive, refreshCapsule]);

  if (hubActive || !sessionId || !showCapsuleInConfig) return null;
  if (!enabledInConfig && !debateEnabledInConfig) return null;

  const isOn = Boolean(liveState.active || projected?.active);
  const verdict = isOn ? (liveState.lastVerdict === 'IDLE' ? 'PASS' : liveState.lastVerdict) : 'IDLE';
  const chatRunning = Boolean(debateLive?.running || debateLive?.patrolActive);

  const titleKey = !isOn
    ? 'capsuleOff'
    : verdict === 'CRITICAL'
      ? 'capsuleCritical'
      : verdict === 'WARN'
        ? 'capsuleWarn'
        : 'capsulePass';

  const onToggle = async () => {
    if (busy || locked) return;
    const desired = !isOn;
    setBusy(true);
    try {
      if (typeof executeCommand === 'function') {
        const err = await executeCommand(desired ? '/supervise on' : '/supervise off').catch(e => String(e));
        if (!err) {
          setLiveState(prev => ({ ...prev, active: desired }));
          void refreshCapsule();
          return;
        }
      }
      const data = await callDebateRpc({ action: 'supervise-toggle', sessionId, active: desired });
      const nextSup = normalizeCapsuleSupervise(data.status);
      if (nextSup) setLiveState(prev => (shallowEqual(prev, nextSup) ? prev : nextSup));
    } catch {
      // Keep current view on failure.
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="dad-capsule-wrap" data-plugin={PLUGIN_ID}>
      {debateEnabledInConfig && typeof openWorkbench === 'function' && (
        <button
          type="button"
          className="dad-capsule-btn"
          data-chat-live={String(chatRunning)}
          aria-label={t('tabTitle')}
          title={t(chatRunning ? 'quickChatRunningTitle' : 'quickChatIdleTitle')}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
          onClick={() => openWorkbench(sessionId)}
        >
          {chatRunning && <span className="dad-dot" data-verdict="PASS" />}
          <BetterAutomationMiniIcon size={13} />
        </button>
      )}
      {enabledInConfig && (
        <button
          type="button"
          className="dad-capsule-btn"
          data-active={String(isOn)}
          data-verdict={verdict}
          aria-pressed={isOn}
          title={t(titleKey)}
          disabled={busy || Boolean(locked)}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
          onClick={() => { void onToggle(); }}
        >
          <span className="dad-dot" data-verdict={verdict} />
          <span>{t('capsuleLabel')}</span>
        </button>
      )}
    </span>
  );
}

const DEFAULT_TEMPLATE = DEBATE_TEMPLATES[0];
const VALID_SUB_TABS = new Set(['orchestrate', 'debate', 'automation', 'supervise', 'bindings']);

function resolveInitialSubTab(defaultSubTab, defaultCollabView, defaultSetupMode) {
  if (defaultSubTab === 'debate' && defaultCollabView === 'supervise') return 'supervise';
  if (defaultSubTab === 'debate' && defaultCollabView === 'bindings') return 'bindings';
  if (defaultSubTab === 'debate' && (defaultSetupMode === 'patrol' || defaultSetupMode === 'bot')) {
    return 'automation';
  }
  return VALID_SUB_TABS.has(defaultSubTab) ? defaultSubTab : 'orchestrate';
}

const defaultTranslate = k => zh.ui[k] ?? en.ui[k] ?? k;
const MAX_OVERVIEW_CACHE = 12;
const MAX_RECORDS_CACHE = 16;
const MAX_LEDGER_ENTRIES = 100;
const overviewCacheBySession = new Map();

function upsertBoundedRecords(prev, rec, keepIds = []) {
  if (!rec?.id) return prev;
  const next = { ...prev };
  delete next[rec.id];
  next[rec.id] = rec;
  const keys = Object.keys(next);
  if (keys.length > MAX_RECORDS_CACHE) {
    const protectedIds = new Set([rec.id, ...keepIds.filter(Boolean)]);
    let excess = keys.length - MAX_RECORDS_CACHE;
    for (const k of keys) {
      if (excess <= 0) break;
      if (!protectedIds.has(k)) {
        delete next[k];
        excess -= 1;
      }
    }
    if (excess > 0) {
      for (const k of Object.keys(next)) {
        if (excess <= 0) break;
        if (k !== rec.id) {
          delete next[k];
          excess -= 1;
        }
      }
    }
  }
  return next;
}

function saveOverviewCache(sessionId, snapshot) {
  if (!sessionId || !snapshot) return;
  if (overviewCacheBySession.has(sessionId)) overviewCacheBySession.delete(sessionId);
  overviewCacheBySession.set(sessionId, snapshot);
  if (overviewCacheBySession.size > MAX_OVERVIEW_CACHE) {
    const oldest = overviewCacheBySession.keys().next().value;
    if (oldest !== undefined) overviewCacheBySession.delete(oldest);
  }
}

export function DebateWorkbenchPanel({
  scope,
  rootCtx,
  sessionId: propSessionId,
  betterSidebar,
  onSubagentJump,
  t: rawT,
  defaultSubTab = 'orchestrate',
  defaultOrchMode,
  defaultColorful,
  defaultCollabView = 'room',
  defaultSetupMode = '',
  initialActiveDebate = null,
  initialRecentDebates = null,
  initialSessionOrch = null,
  initialCustomNodePos = null,
  initialCandidateMainSessions = null,
  initialPendingHandoffs = null,
  initialFocusedDomainId = '',
}) {
  const sessionId = propSessionId ?? scope?.sessionId ?? '';
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;
  const cachedInit = sessionId ? overviewCacheBySession.get(sessionId) : null;
  const overviewSeqRef = useRef(0);
  const candidateSessionsSeqRef = useRef(0);
  const prevSessionIdRef = useRef(sessionId);
  const catalogFetchRef = useRef({ sessionId: '', inFlight: false, loaded: false });
  const clientSessionsSvc = readClientService(rootCtx, 'sessions') ?? readClientService(scope, 'sessions');
  const clientSidebarRight = readClientService(rootCtx, 'sidebarRight') ?? readClientService(scope, 'sidebarRight');
  const clientSidebarRightTabs = readClientService(rootCtx, 'sidebarRightTabs') ?? readClientService(scope, 'sidebarRightTabs');

  useEffect(injectStyles, []);

  const initialTab = resolveInitialSubTab(defaultSubTab, defaultCollabView, defaultSetupMode);
  const [subTab, setSubTab] = useState(initialTab);
  const prevPrimaryTabRef = useRef(initialTab === 'bindings' ? 'orchestrate' : initialTab);

  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState(null);
  const [checkpointResult, setCheckpointResult] = useState(null);
  const [customNodePos, setCustomNodePos] = useState(() => initialCustomNodePos || {});

  // Overview state (hydrated immediately from SWR cache on remount / fast session switch)
  const [roles, setRoles] = useState(() => cachedInit?.roles || BUILTIN_ROLES.map(r => ({ ...r, builtin: true })));
  const [templates, setTemplates] = useState(() => cachedInit?.templates || DEBATE_TEMPLATES);
  const [catalog, setCatalog] = useState(() => cachedInit?.catalog || { providers: [], providersLoaded: false, recentRoutes: [], mainRoute: null });
  const [settings, setSettings] = useState(() => cachedInit?.settings || { roleBindings: {}, rolePromptOverrides: {}, supervisorDefaults: {} });

  // Dual-channel records cache (Collab group chats vs Auto Bot/Patrol never clobber each other; LRU-bounded)
  const [recordsById, setRecordsById] = useState(
    () => (initialActiveDebate?.id ? { [initialActiveDebate.id]: initialActiveDebate } : {}),
  );
  const [activeCollabId, setActiveCollabId] = useState(
    () => (initialActiveDebate?.id && !initialActiveDebate.patrol ? initialActiveDebate.id : ''),
  );
  const [activeAutoId, setActiveAutoId] = useState(
    () => (initialActiveDebate?.id && initialActiveDebate.patrol ? initialActiveDebate.id : ''),
  );
  const recordsByIdRef = useRef(recordsById);
  recordsByIdRef.current = recordsById;
  const activeIdsRef = useRef([activeCollabId, activeAutoId]);
  activeIdsRef.current = [activeCollabId, activeAutoId];
  const [recentDebates, setRecentDebates] = useState(
    () => (Array.isArray(initialRecentDebates)
      ? initialRecentDebates
      : (initialActiveDebate?.id
        ? [summarizeClientRecord(initialActiveDebate)]
        : (cachedInit?.recentDebates || []))),
  );
  const [streamingMap, setStreamingMap] = useState({});
  const [activityMap, setActivityMap] = useState({});

  // Collaboration setup & chat state
  const [collabSetupOpen, setCollabSetupOpen] = useState(
    () => Boolean(!initialActiveDebate && ['tasks', 'template', 'multi-session'].includes(defaultSetupMode)),
  );
  const [collabSetupMode, setCollabSetupMode] = useState(
    defaultSetupMode === 'template' ? 'template' : 'tasks',
  );
  const [taskRows, setTaskRows] = useState(() => createInitialTaskRows(['', '']));
  const [sharedGoalInput, setSharedGoalInput] = useState('');
  const [setupMaxTurns, setSetupMaxTurns] = useState(6);
  const [templateId, setTemplateId] = useState(DEFAULT_TEMPLATE.id);
  const [selectedRoleIds, setSelectedRoleIds] = useState(DEFAULT_TEMPLATE.participantIds);
  const [showAllRoles, setShowAllRoles] = useState(false);
  const [topicInput, setTopicInput] = useState('');
  const [collabInterjectInput, setCollabInterjectInput] = useState('');
  const [continueSteps, setContinueSteps] = useState(4);
  const [foldedMsgIds, setFoldedMsgIds] = useState({});

  // Automation setup & follow-up state
  const [autoSetupOpen, setAutoSetupOpen] = useState(
    () => Boolean(!initialActiveDebate && ['bot', 'patrol'].includes(defaultSetupMode)),
  );
  const [autoSetupMode, setAutoSetupMode] = useState(
    defaultSetupMode === 'patrol' ? 'patrol' : 'bot',
  );
  const [autoGoalRow, setAutoGoalRow] = useState(() => ({
    id: 'auto_goal',
    task: (defaultSetupMode === 'patrol' ? DEFAULT_PATROL_TASKS[0] : DEFAULT_BOT_TASKS[0]) || '',
    showModel: false,
    route: '',
  }));
  const [patrolIntervalInput, setPatrolIntervalInput] = useState('60');
  const [patrolMaxRunsInput, setPatrolMaxRunsInput] = useState('15');
  const [patrolRunNow, setPatrolRunNow] = useState(true);
  const [botTargetChannel, setBotTargetChannel] = useState('main');
  const [botTargetDebateId, setBotTargetDebateId] = useState('');
  const [botMaxRunsInput, setBotMaxRunsInput] = useState('10');
  const [botRunNow, setBotRunNow] = useState(true);
  const [autoInterjectInput, setAutoInterjectInput] = useState('');

  // Supervision & Ledger state
  const [superviseState, setSuperviseState] = useState({ active: false, lastVerdict: 'IDLE', auditing: false });
  const [contractDraft, setContractDraft] = useState({
    objective: '',
    immutablePaths: '',
    allowedPaths: '',
    lockedInvariants: '',
  });
  const [recentAudits, setRecentAudits] = useState([]);
  const [ledgerEntries, setLedgerEntries] = useState([]);
  const [activeContractMeta, setActiveContractMeta] = useState(null);
  const [sessionOrch, setSessionOrch] = useState(
    () => initialSessionOrch || { main: null, sidechats: [], subagents: [], peerMains: [], events: [] },
  );
  const [candidateMainSessions, setCandidateMainSessions] = useState(
    () => (Array.isArray(initialCandidateMainSessions) ? initialCandidateMainSessions : []),
  );
  const [candidateSessionsStatus, setCandidateSessionsStatus] = useState(() => ({
    loading: false,
    error: '',
    loaded: Array.isArray(initialCandidateMainSessions) && initialCandidateMainSessions.length > 0,
  }));
  const [pendingHandoffs, setPendingHandoffs] = useState(
    () => (Array.isArray(initialPendingHandoffs) ? initialPendingHandoffs : []),
  );
  const [autoOpenSessionPicker, setAutoOpenSessionPicker] = useState(defaultSetupMode === 'multi-session');

  // Presets state
  const [draftBindings, setDraftBindings] = useState({});
  const [draftPromptOverrides, setDraftPromptOverrides] = useState({});
  const [draftSupDefaults, setDraftSupDefaults] = useState({
    autoSteerOnCritical: true,
    autoInterruptOnCritical: false,
  });
  const [newRoleName, setNewRoleName] = useState('');
  const [newRolePrompt, setNewRolePrompt] = useState('');
  const [newRoleIsSkeptic, setNewRoleIsSkeptic] = useState(false);

  const mountedRef = useRef(true);
  const lastSseAtRef = useRef(0);
  const [clientSessionsRev, setClientSessionsRev] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (typeof clientSessionsSvc?.list?.subscribe !== 'function') return undefined;
    try {
      const unsub = clientSessionsSvc.list.subscribe(() => {
        if (mountedRef.current) setClientSessionsRev(r => r + 1);
      });
      return typeof unsub === 'function' ? unsub : undefined;
    } catch {
      return undefined;
    }
  }, [clientSessionsSvc]);

  const navigateTab = useCallback((nextTab) => {
    setSubTab((cur) => {
      if (nextTab !== 'bindings' && cur !== 'bindings') {
        prevPrimaryTabRef.current = nextTab;
      } else if (nextTab === 'bindings' && cur !== 'bindings') {
        prevPrimaryTabRef.current = cur;
      }
      return nextTab;
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined;
    }
    const onNavigate = (ev) => {
      const detail = ev?.detail;
      if (!detail || typeof detail !== 'object') return;
      if (detail.sessionId && sessionId && detail.sessionId !== sessionId) return;
      const nextTab = typeof detail.subTab === 'string' ? detail.subTab.trim() : '';
      if (VALID_SUB_TABS.has(nextTab)) {
        navigateTab(nextTab);
      }
    };
    window.addEventListener('dsh-better-automation:navigate', onNavigate);
    return () => {
      window.removeEventListener('dsh-better-automation:navigate', onNavigate);
    };
  }, [sessionId, navigateTab]);

  const syncContractForm = useCallback((contract) => {
    if (!contract) return;
    setContractDraft({
      objective: contract.objective || '',
      immutablePaths: (contract.immutablePaths || []).join(', '),
      allowedPaths: (contract.allowedPaths || []).join(', '),
      lockedInvariants: (contract.lockedInvariants || []).join('\n'),
    });
  }, []);

  const ingestRecord = useCallback((rec) => {
    if (!rec?.id) return;
    setRecordsById(prev => upsertBoundedRecords(prev, rec, activeIdsRef.current));
    if (rec.patrol) {
      setActiveAutoId(rec.id);
    } else {
      setActiveCollabId(rec.id);
    }
  }, []);

  const collectClientSessionHints = useCallback(() => {
    if (typeof clientSessionsSvc?.list?.getSnapshot !== 'function') return [];
    try {
      const byId = clientSessionsSvc.list.getSnapshot()?.byId;
      if (!byId || typeof byId !== 'object') return [];
      const out = [];
      for (const row of Object.values(byId)) {
        if (!row?.id || row.origin === 'subagent' || row.parentId || row.parentSessionId) continue;
        const title = String(row.displayTitle ?? row.title ?? '').trim();
        if (SIDECHAT_TITLE_PREFIX_RE.test(title)) continue;
        out.push({
          id: String(row.id),
          title,
          cwd: String(row.cwd ?? '').trim(),
          running: Boolean(row.running),
          origin: String(row.origin ?? ''),
          parentId: '',
          updatedAt: String(row.updatedAt ?? row.lastActivityAt ?? '').trim(),
          createdAt: String(row.createdAt ?? '').trim(),
        });
      }
      out.sort((a, b) => {
        const aCur = a.id === sessionId ? 1 : 0;
        const bCur = b.id === sessionId ? 1 : 0;
        if (aCur !== bCur) return bCur - aCur;
        if (a.running !== b.running) return a.running ? -1 : 1;
        return String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
      });
      return out.slice(0, 50);
    } catch {
      return [];
    }
  }, [clientSessionsSvc, sessionId]);

  const collectClientCompanionHints = useCallback(() => {
    if (typeof clientSessionsSvc?.list?.getSnapshot !== 'function') return [];
    try {
      const byId = clientSessionsSvc.list.getSnapshot()?.byId;
      if (!byId || typeof byId !== 'object') return [];
      const out = [];
      for (const row of Object.values(byId)) {
        if (!row?.id) continue;
        const parentSession = String(row.parentId ?? row.parentSession ?? row.parentSessionId ?? '').trim();
        if (!parentSession || (row.origin && row.origin !== 'subagent' && !parentSession)) continue;
        if (row.origin !== 'subagent' && !parentSession) continue;
        const rawTitle = String(row.displayTitle ?? row.title ?? '').trim();
        const isSidechat = SIDECHAT_TITLE_PREFIX_RE.test(rawTitle);
        out.push({
          id: String(row.id),
          parentSession,
          agentPreset: String(row.agentPreset ?? (isSidechat ? 'sidechat' : 'subagent')),
          isSidechat,
          title: isSidechat ? cleanClientSidechatTitle(rawTitle) : rawTitle,
          isTurnActive: Boolean(row.running),
          updatedAt: String(row.updatedAt ?? row.lastActivityAt ?? row.createdAt ?? '').trim(),
        });
      }
      out.sort((a, b) => {
        if (a.isTurnActive !== b.isTurnActive) return a.isTurnActive ? -1 : 1;
        if (a.isSidechat !== b.isSidechat) return a.isSidechat ? -1 : 1;
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
      return out.slice(0, 120);
    } catch {
      return [];
    }
  }, [clientSessionsSvc]);

  const loadOverview = useCallback(async (explicitDebateId = '') => {
    if (!sessionId || typeof fetch !== 'function') return;
    const reqSeq = ++overviewSeqRef.current;
    try {
      const clientHints = collectClientSessionHints();
      const clientCompanionHints = collectClientCompanionHints();
      const data = await callDebateRpc({
        action: 'overview',
        sessionId,
        ...(explicitDebateId ? { debateId: explicitDebateId } : {}),
        ...(clientHints.length > 0 ? { clientHints } : {}),
        ...(clientCompanionHints.length > 0 ? { clientCompanionHints } : {}),
      }, betterSidebar);
      if (!mountedRef.current || reqSeq !== overviewSeqRef.current) return;
      if (data.roles) setRoles(data.roles);
      if (data.templates) setTemplates(data.templates);
      if (data.catalog) {
        setCatalog(prev => ({
          ...prev,
          ...data.catalog,
          providers: data.catalog.providersLoaded
            ? (data.catalog.providers || [])
            : (data.catalog.providers?.length ? data.catalog.providers : prev.providers),
        }));
        if (data.catalog.providersLoaded) {
          catalogFetchRef.current = { sessionId, inFlight: false, loaded: true };
        }
      }
      if (data.settings) {
        setSettings(data.settings);
        setDraftBindings(data.settings.roleBindings || {});
        setDraftPromptOverrides(data.settings.rolePromptOverrides || {});
        if (data.settings.supervisorDefaults) {
          setDraftSupDefaults(prev => ({ ...prev, ...data.settings.supervisorDefaults }));
        }
      }
      if (data.activeDebate?.id) {
        if (explicitDebateId) {
          ingestRecord(data.activeDebate);
        } else {
          setRecordsById(prev => upsertBoundedRecords(prev, data.activeDebate, activeIdsRef.current));
        }
      }
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (data.sessionOrchestration) setSessionOrch(data.sessionOrchestration);
      if (Array.isArray(data.candidateMainSessions) && data.candidateMainSessions.length > 0) {
        setCandidateMainSessions(data.candidateMainSessions);
        setCandidateSessionsStatus({ loading: false, error: '', loaded: true });
      }
      if (Array.isArray(data.pendingHandoffs)) setPendingHandoffs(data.pendingHandoffs);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.activeContract !== undefined) {
        setActiveContractMeta(data.activeContract);
        if (data.activeContract) syncContractForm(data.activeContract);
      }
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries.slice(-MAX_LEDGER_ENTRIES));

      const prevCached = overviewCacheBySession.get(sessionId);
      saveOverviewCache(sessionId, {
        roles: data.roles || prevCached?.roles,
        templates: data.templates || prevCached?.templates,
        catalog: data.catalog?.providersLoaded
          ? data.catalog
          : (prevCached?.catalog || data.catalog),
        settings: data.settings || prevCached?.settings,
        recentDebates: data.recentDebates || prevCached?.recentDebates,
        sessionOrchestration: data.sessionOrchestration || prevCached?.sessionOrchestration,
        activeDebateId: data.activeDebate?.id || prevCached?.activeDebateId || '',
      });
    } catch (err) {
      if (mountedRef.current && reqSeq === overviewSeqRef.current) {
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    }
  }, [sessionId, betterSidebar, collectClientSessionHints, collectClientCompanionHints, ingestRecord, syncContractForm, t]);

  const loadSingleRecord = useCallback(async (targetId) => {
    if (!sessionId || !targetId || typeof fetch !== 'function') return;
    try {
      const data = await callDebateRpc({
        action: 'debate-get',
        sessionId,
        debateId: targetId,
      }, betterSidebar);
      if (!mountedRef.current) return;
      if (data.activeDebate?.id) {
        ingestRecord(data.activeDebate);
      }
    } catch {
      // Fallback to overview if single-record fetch fails transiently.
      void loadOverview(targetId);
    }
  }, [sessionId, betterSidebar, ingestRecord, loadOverview]);

  const ensureCatalogLoaded = useCallback(async (forceRefresh = false) => {
    if (!sessionId || typeof fetch !== 'function') return;
    const state = catalogFetchRef.current;
    if (!forceRefresh && state.sessionId === sessionId && (state.loaded || state.inFlight)) return;
    catalogFetchRef.current = { sessionId, inFlight: true, loaded: false };
    try {
      const data = await callDebateRpc({
        action: 'catalog-list',
        sessionId,
        ...(forceRefresh ? { forceRefresh: true } : {}),
      }, betterSidebar);
      if (!mountedRef.current) return;
      if (data.catalog) {
        setCatalog(data.catalog);
        catalogFetchRef.current = { sessionId, inFlight: false, loaded: true };
        const prevCached = overviewCacheBySession.get(sessionId);
        if (prevCached) {
          saveOverviewCache(sessionId, { ...prevCached, catalog: data.catalog });
        }
      } else {
        catalogFetchRef.current = { sessionId, inFlight: false, loaded: false };
      }
    } catch {
      catalogFetchRef.current = { sessionId, inFlight: false, loaded: false };
    }
  }, [sessionId, betterSidebar]);

  const handleRefreshCandidateSessions = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    const reqSeq = ++candidateSessionsSeqRef.current;
    setCandidateSessionsStatus(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const clientHints = collectClientSessionHints();
      const data = await callDebateRpc({
        action: 'sessions-list',
        sessionId,
        ...(clientHints.length > 0 ? { clientHints } : {}),
      }, betterSidebar);
      if (!mountedRef.current || reqSeq !== candidateSessionsSeqRef.current) return;
      if (Array.isArray(data.candidateMainSessions)) {
        setCandidateMainSessions(data.candidateMainSessions);
      }
      setCandidateSessionsStatus({ loading: false, error: '', loaded: true });
    } catch (err) {
      if (!mountedRef.current || reqSeq !== candidateSessionsSeqRef.current) return;
      const errText = err instanceof Error && err.message ? err.message : t('sessionPickerLoadFailed');
      setCandidateSessionsStatus(prev => ({ ...prev, loading: false, error: errText }));
    }
  }, [sessionId, betterSidebar, collectClientSessionHints, t]);

  useEffect(() => {
    const swr = sessionId ? overviewCacheBySession.get(sessionId) : null;
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      candidateSessionsSeqRef.current += 1;
      setCandidateMainSessions([]);
      setCandidateSessionsStatus({ loading: false, error: '', loaded: false });
    }
    setBanner(null);
    setCustomNodePos({});
    setRecordsById({});
    setFoldedMsgIds({});
    if (swr?.recentDebates) setRecentDebates(swr.recentDebates);
    if (swr?.sessionOrchestration) setSessionOrch(swr.sessionOrchestration);
    if (swr?.catalog) setCatalog(swr.catalog);
    setActiveCollabId('');
    setActiveAutoId('');
    setStreamingMap({});
    setActivityMap({});
    catalogFetchRef.current = {
      sessionId,
      inFlight: false,
      loaded: Boolean(swr?.catalog?.providersLoaded),
    };
    void loadOverview();
  }, [sessionId, loadOverview]);

  // Lazily fetch provider/model catalog only when user opens a model-selecting view.
  useEffect(() => {
    if (subTab === 'bindings' || subTab === 'supervise' || collabSetupOpen || autoSetupOpen) {
      void ensureCatalogLoaded();
    }
  }, [subTab, collabSetupOpen, autoSetupOpen, ensureCatalogLoaded]);

  // Eagerly fetch candidate main sessions once user enters collaboration setup or auto-opens the picker.
  useEffect(() => {
    if (
      (collabSetupOpen || autoOpenSessionPicker)
      && sessionId
      && !candidateSessionsStatus.loaded
      && !candidateSessionsStatus.loading
      && !candidateSessionsStatus.error
    ) {
      void handleRefreshCandidateSessions();
    }
  }, [
    collabSetupOpen,
    autoOpenSessionPicker,
    sessionId,
    candidateSessionsStatus.loaded,
    candidateSessionsStatus.loading,
    candidateSessionsStatus.error,
    handleRefreshCandidateSessions,
  ]);

  const groupItems = useMemo(() => recentDebates.filter(d => !d.isPatrol), [recentDebates]);
  const autoItems = useMemo(() => recentDebates.filter(d => d.isPatrol), [recentDebates]);

  const loadOverviewRef = useRef(loadOverview);
  loadOverviewRef.current = loadOverview;

  // Real-time SSE stream with silent reconnect self-healing
  useEffect(() => {
    if (!sessionId || typeof EventSource === 'undefined') return undefined;
    const url = `${resolveApiUrl('agents-debate/api/stream', betterSidebar)}?sessionId=${encodeURIComponent(sessionId)}`;
    let es;
    try {
      es = new EventSource(url, { withCredentials: true });
    } catch {
      return undefined;
    }

    let hasConnectedOnce = false;
    let sawDisconnect = false;
    let lastReconnectSyncAt = 0;

    es.onerror = () => {
      if (hasConnectedOnce) {
        sawDisconnect = true;
      }
    };

    es.onmessage = (ev) => {
      if (!mountedRef.current || !ev.data) return;
      let payload;
      try {
        payload = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (payload.type === 'connected') {
        if (!hasConnectedOnce) {
          hasConnectedOnce = true;
        } else if (sawDisconnect) {
          sawDisconnect = false;
          const now = Date.now();
          if (now - lastReconnectSyncAt >= 2000) {
            lastReconnectSyncAt = now;
            void loadOverviewRef.current?.();
          }
        }
        return;
      }

      if (payload.type?.startsWith('debate/')) {
        lastSseAtRef.current = Date.now();
      }

      const streamKey = payload.debateId && payload.roleId
        ? `${payload.debateId}:${payload.roleId}`
        : payload.roleId;

      if (payload.type === 'debate/activity' && streamKey) {
        setActivityMap((prev) => {
          if (!payload.detail) {
            if (!prev[streamKey]) return prev;
            const next = { ...prev };
            delete next[streamKey];
            return next;
          }
          return { ...prev, [streamKey]: payload };
        });
      } else if (payload.type === 'debate/stream' && streamKey) {
        setStreamingMap((prev) => {
          const existing = prev[streamKey];
          const sameTemp = Boolean(
            existing
            && (!payload.tempMessageId || !existing.tempMessageId || existing.tempMessageId === payload.tempMessageId),
          );
          const nextText = typeof payload.delta === 'string'
            ? `${sameTemp ? (existing?.text || '') : ''}${payload.delta}`
            : (typeof payload.text === 'string' ? payload.text : (sameTemp ? (existing?.text || '') : ''));
          return {
            ...prev,
            [streamKey]: {
              ...payload,
              text: nextText,
            },
          };
        });
      } else if (payload.type === 'debate/message' && payload.message && payload.debateId) {
        if (payload.message.roleId) {
          const rk = `${payload.debateId}:${payload.message.roleId}`;
          setStreamingMap((prev) => {
            if (!prev[rk] && !prev[payload.message.roleId]) return prev;
            const next = { ...prev };
            delete next[rk];
            delete next[payload.message.roleId];
            return next;
          });
          setActivityMap((prev) => {
            if (!prev[rk] && !prev[payload.message.roleId]) return prev;
            const next = { ...prev };
            delete next[rk];
            delete next[payload.message.roleId];
            return next;
          });
        }
        setRecordsById((prev) => {
          const cur = prev[payload.debateId];
          if (!cur) return prev;
          if (cur.messages?.some(m => m.id === payload.message.id)) return prev;
          return upsertBoundedRecords(
            prev,
            {
              ...cur,
              messages: [...(cur.messages || []), payload.message],
            },
            activeIdsRef.current,
          );
        });
      } else if (payload.type === 'debate/state' && payload.record) {
        const rec = payload.record;
        setRecordsById(prev => upsertBoundedRecords(prev, rec, activeIdsRef.current));
        setRecentDebates((prev) => {
          const prevItem = prev.find(d => d.id === rec.id) || null;
          const item = summarizeClientRecord(rec, prevItem);
          const filtered = prev.filter(d => d.id !== item.id);
          return [item, ...filtered].slice(0, 15);
        });
        if (['synthesizing', 'completed', 'paused', 'error', 'aborted'].includes(payload.phase)) {
          setStreamingMap((prev) => {
            const next = {};
            for (const [k, v] of Object.entries(prev)) {
              if (v.debateId && v.debateId !== rec.id) next[k] = v;
            }
            return next;
          });
          if (payload.phase !== 'synthesizing') {
            setActivityMap((prev) => {
              const next = {};
              for (const [k, v] of Object.entries(prev)) {
                if (v.debateId && v.debateId !== rec.id) next[k] = v;
              }
              return next;
            });
          }
        }
      } else if (payload.type === 'debate/deleted') {
        const delId = payload.debateId;
        setRecordsById((prev) => {
          const next = { ...prev };
          delete next[delId];
          return payload.activeDebate?.id
            ? upsertBoundedRecords(next, payload.activeDebate, activeIdsRef.current)
            : next;
        });
        setRecentDebates(prev => prev.filter(d => d.id !== delId));
        setActiveCollabId(prev => (prev === delId ? '' : prev));
        setActiveAutoId(prev => (prev === delId ? '' : prev));
      } else if (payload.type === 'orchestration/session' && payload.sessionOrchestration) {
        setSessionOrch(payload.sessionOrchestration);
      } else if (payload.type === 'supervise/state') {
        if (payload.status) setSuperviseState(payload.status);
        if (payload.contract) {
          setActiveContractMeta(payload.contract);
          syncContractForm(payload.contract);
        }
      } else if (payload.type === 'supervise/audit' && payload.audit) {
        if (payload.status) setSuperviseState(payload.status);
        setRecentAudits(prev => [payload.audit, ...prev.filter(a => a.id !== payload.audit.id)].slice(0, 30));
      } else if (payload.type === 'supervise/ledger' && payload.entry) {
        setLedgerEntries(prev => [...prev.filter(e => e.id !== payload.entry.id), payload.entry].slice(-MAX_LEDGER_ENTRIES));
      }
    };

    return () => {
      try { es.close(); } catch { /* ignore */ }
    };
  }, [sessionId, betterSidebar, syncContractForm]);

  const activeGroup = activeCollabId ? recordsById[activeCollabId] || null : null;
  const activeAuto = activeAutoId ? recordsById[activeAutoId] || null : null;

  // Exclude `'paused'` so paused debates do NOT poll `debate-snapshot` every 2.5s!
  const focusedRunningId = useMemo(() => {
    const checkRunning = rec => Boolean(rec && isDebatePhaseRunning(rec.phase));
    if (subTab === 'debate' && checkRunning(activeGroup)) return activeGroup.id;
    if (subTab === 'automation' && checkRunning(activeAuto)) return activeAuto.id;
    if (checkRunning(activeGroup)) return activeGroup.id;
    if (checkRunning(activeAuto)) return activeAuto.id;
    return '';
  }, [subTab, activeGroup, activeAuto]);

  // Fallback snapshot poll ONLY while actively running (and tab visible)
  useEffect(() => {
    if (!sessionId || !focusedRunningId || typeof window === 'undefined' || typeof fetch !== 'function') {
      return undefined;
    }
    const timer = window.setInterval(async () => {
      if (!isDocumentVisible()) return;
      if (Date.now() - lastSseAtRef.current < 2200) return;
      try {
        const snap = await callDebateRpc({
          action: 'debate-snapshot',
          sessionId,
          debateId: focusedRunningId,
        }, betterSidebar);
        if (!mountedRef.current) return;
        if (snap.activeDebate) ingestRecord(snap.activeDebate);
        if (snap.recentDebates) setRecentDebates(snap.recentDebates);
        if (snap.sessionOrchestration) setSessionOrch(snap.sessionOrchestration);
      } catch {
        // Ignore transient poll error.
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [sessionId, focusedRunningId, betterSidebar, ingestRecord]);

  const openWorkspaceFile = useCallback((relPath) => {
    if (!relPath || !scope || typeof betterSidebar?.openFile !== 'function') return;
    const cleanPath = String(relPath).split('#')[0].trim();
    if (!cleanPath || cleanPath === '-') return;
    try {
      betterSidebar.openFile(scope, cleanPath);
    } catch {
      // Optional sidebar file opener failed.
    }
  }, [scope, betterSidebar]);

  const allModelOptions = useMemo(
    () => buildModelOptionGroups(catalog, t('recentSessionModels')),
    [catalog, t],
  );

  const handleTemplateChange = (nextTplId) => {
    setTemplateId(nextTplId);
    setShowAllRoles(false);
    const tpl = templates.find(item => item.id === nextTplId);
    if (tpl?.participantIds) setSelectedRoleIds(tpl.participantIds);
    if (tpl?.defaultMaxTurns) setSetupMaxTurns(tpl.defaultMaxTurns);
  };

  const toggleParticipantRole = (roleId) => {
    setSelectedRoleIds(prev => (
      prev.includes(roleId)
        ? (prev.length > 2 ? prev.filter(id => id !== roleId) : prev)
        : [...prev, roleId]
    ));
  };

  const handleSwitchAutoSetupMode = (nextMode) => {
    setAutoSetupMode(nextMode);
    const autoDefaults = new Set([...DEFAULT_PATROL_TASKS, ...DEFAULT_BOT_TASKS]);
    const seed = nextMode === 'patrol' ? DEFAULT_PATROL_TASKS[0] : DEFAULT_BOT_TASKS[0];
    setAutoGoalRow((prev) => {
      if (prev.task.trim() && !autoDefaults.has(prev.task.trim())) return prev;
      return { ...prev, task: seed || '' };
    });
  };

  const handleToggleLinkedSession = useCallback((candidate) => {
    if (!candidate?.id) return;
    setTaskRows((prev) => {
      const existingIdx = prev.findIndex(r => r.linkedSessionId === candidate.id);
      if (existingIdx !== -1) {
        if (prev.length <= 1) {
          return [{ id: `task_${Date.now()}`, task: '', showModel: false, route: '' }];
        }
        return prev.filter((_, i) => i !== existingIdx);
      }
      const nextSeat = {
        id: `task_sess_${candidate.id}`,
        linkedSessionId: candidate.id,
        sessionTitle: candidate.title || candidate.id.slice(0, 8),
        workspaceKey: candidate.workspaceKey || '',
        workspaceLabel: candidate.workspaceLabel || '',
        task: '',
        showModel: false,
        route: '',
      };
      const blankIdx = prev.findIndex(
        r => !r.linkedSessionId && !r.isSkeptic && !r.task.trim() && !r.route,
      );
      if (blankIdx !== -1) {
        const copy = [...prev];
        copy[blankIdx] = nextSeat;
        return copy;
      }
      if (prev.length >= 7) return prev;
      return [...prev, nextSeat];
    });
  }, []);

  const handleAddSkepticTaskRow = useCallback(() => {
    setTaskRows((prev) => {
      if (prev.length >= 7) return prev;
      return [
        ...prev,
        {
          id: `task_skep_${Date.now()}`,
          isSkeptic: true,
          task: '从反方红队视角审视跨会话接口兼容性、边界回归与并发隐患',
          showModel: false,
          route: '',
        },
      ];
    });
  }, []);

  const validCollabRows = taskRows.filter(r => Boolean(r.linkedSessionId || r.task.trim().length > 0));
  const canStartCollabSetup = collabSetupMode === 'tasks'
    ? validCollabRows.length > 0
    : topicInput.trim().length > 0;
  const canStartAutoSetup = autoGoalRow.task.trim().length > 0;

  const handleStartCollab = async (mode = collabSetupMode) => {
    if (!sessionId || !canStartCollabSetup || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const payload = mode === 'tasks'
        ? {
          action: 'debate-start',
          sessionId,
          mode: 'tasks',
          topic: sharedGoalInput.trim(),
          maxTurns: setupMaxTurns,
          agentTasks: validCollabRows.map((row, idx) => ({
            name: row.linkedSessionId
              ? (row.sessionTitle || t('agentLabel').replace('{num}', String(idx + 1)))
              : (row.isSkeptic ? t('skepticTag') : t('agentLabel').replace('{num}', String(idx + 1))),
            avatar: row.linkedSessionId ? `S${idx + 1}` : (row.isSkeptic ? '红' : `A${idx + 1}`),
            task: row.task.trim(),
            ...(row.linkedSessionId ? {
              linkedSessionId: row.linkedSessionId,
              sessionTitle: row.sessionTitle || '',
              workspaceKey: row.workspaceKey || '',
              workspaceLabel: row.workspaceLabel || '',
            } : {}),
            ...(row.isSkeptic ? { isSkeptic: true } : {}),
            route: decodeRouteValue(row.route),
          })),
        }
        : {
          action: 'debate-start',
          sessionId,
          mode: 'template',
          topic: topicInput.trim(),
          templateId,
          participantIds: selectedRoleIds,
          maxTurns: setupMaxTurns,
        };
      const data = await callDebateRpc(payload, betterSidebar);
      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (data.sessionOrchestration) setSessionOrch(data.sessionOrchestration);
      setCollabSetupOpen(false);
      if (mode === 'tasks') {
        setTaskRows(createInitialTaskRows(['', '']));
        setSharedGoalInput('');
      } else {
        setTopicInput('');
      }
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleStartAuto = async (mode = autoSetupMode) => {
    if (!sessionId || !canStartAutoSetup || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const patrolIntervalMin = parsePositiveInt(patrolIntervalInput, 60, 1);
      const patrolMaxRuns = parsePositiveInt(patrolMaxRunsInput, 15, 1);
      const botMaxRuns = parsePositiveInt(botMaxRunsInput, 10, 1);
      const isBot = mode !== 'patrol';
      const data = await callDebateRpc({
        action: 'automation-start',
        sessionId,
        kind: isBot ? 'bot' : 'patrol',
        goal: autoGoalRow.task.trim(),
        maxRuns: isBot ? botMaxRuns : patrolMaxRuns,
        runImmediately: isBot ? botRunNow : patrolRunNow,
        seat: { name: t(isBot ? 'botAgentName' : 'patrolAgentName'), avatar: isBot ? 'Bot' : 'P', route: decodeRouteValue(autoGoalRow.route) },
        ...(isBot ? { targetChannel: botTargetChannel, targetDebateId: botTargetChannel === 'main' ? '' : botTargetDebateId }
          : { intervalMinutes: patrolIntervalMin }),
      }, betterSidebar);

      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      setAutoSetupOpen(false);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleContinueDebate = useCallback(async (extra = continueSteps, isPatrolTick = false, targetDebateId = '') => {
    if (!targetDebateId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-continue',
        sessionId,
        debateId: targetDebateId,
        extraTurns: extra,
        isPatrolTick,
      }, betterSidebar);
      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  }, [continueSteps, busy, sessionId, betterSidebar, ingestRecord, t]);

  const handlePatchPatrol = useCallback(async (patrolPatch, targetDebateId) => {
    if (!targetDebateId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-control',
        sessionId,
        debateId: targetDebateId,
        op: 'patrol',
        patrol: patrolPatch,
      }, betterSidebar);
      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  }, [busy, sessionId, betterSidebar, ingestRecord, t]);

  const handleDebateControl = async (op, targetDebateId) => {
    if (!targetDebateId || busy) return;
    setBusy(true);
    try {
      const data = await callDebateRpc({
        action: 'debate-control',
        sessionId,
        debateId: targetDebateId,
        op,
      }, betterSidebar);
      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDebate = async (targetId) => {
    if (!targetId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-delete',
        sessionId,
        debateId: targetId,
      }, betterSidebar);
      setRecordsById((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return data.activeDebate?.id
          ? upsertBoundedRecords(next, data.activeDebate, activeIdsRef.current)
          : next;
      });
      if (activeCollabId === targetId) {
        setActiveCollabId('');
        setCollabSetupOpen(false);
      }
      if (activeAutoId === targetId) {
        setActiveAutoId('');
        setAutoSetupOpen(false);
      }
      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleCollabInterject = async (targetId) => {
    const text = collabInterjectInput.trim();
    if (!targetId || !text || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-interject',
        sessionId,
        debateId: targetId,
        text,
      }, betterSidebar);
      setCollabInterjectInput('');
      if (data.activeDebate) ingestRecord(data.activeDebate);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleAutoInterject = async (targetId) => {
    const text = autoInterjectInput.trim();
    if (!targetId || !text || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-interject',
        sessionId,
        debateId: targetId,
        text,
      }, betterSidebar);
      setAutoInterjectInput('');
      if (data.activeDebate) ingestRecord(data.activeDebate);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleHandoff = async (debateId = activeCollabId, targetSessionIds = null) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const hasMultiTargets = Array.isArray(targetSessionIds) && targetSessionIds.length > 0;
      const data = await callDebateRpc({
        action: 'debate-handoff',
        sessionId,
        debateId: debateId || '',
        ...(hasMultiTargets ? { targetSessionIds } : {}),
      }, betterSidebar);
      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (Array.isArray(data.pendingHandoffs)) setPendingHandoffs(data.pendingHandoffs);
      if (hasMultiTargets && (data.queuedCount > 0 || targetSessionIds.length > 1)) {
        setBanner({
          error: false,
          text: t('handoffMultiBanner')
            .replace('{delivered}', String(data.deliveredCount || 0))
            .replace('{queued}', String(data.queuedCount || 0)),
        });
      } else {
        setBanner({
          error: false,
          text: data.delivered
            ? t('handoffDeliveredBanner')
            : (data.queued ? t('receiptQueuedTag') : t('handoffFailedBanner')),
        });
      }
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelPendingHandoff = useCallback(async ({ pendingId = '', targetSessionId = '', debateId = '' } = {}) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'handoff-cancel-pending',
        sessionId,
        pendingId,
        targetSessionId,
        debateId,
      }, betterSidebar);
      if (data.activeDebate) ingestRecord(data.activeDebate);
      if (Array.isArray(data.pendingHandoffs)) setPendingHandoffs(data.pendingHandoffs);
      setBanner({ error: false, text: t('pendingCanceledBanner') });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  }, [sessionId, busy, betterSidebar, ingestRecord, t]);

  const handleCopyActionText = useCallback(async (text) => {
    const clean = String(text ?? '').trim();
    if (!clean) return;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(clean);
      }
      setBanner({ error: false, text: t('copiedBanner') });
    } catch {
      // Ignore clipboard permission restrictions.
    }
  }, [t]);

  const handleToggleSupervise = useCallback(async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'supervise-toggle',
        sessionId,
        active: !superviseState.active,
      }, betterSidebar);
      if (data.status) setSuperviseState(data.status);
      if (data.contract) syncContractForm(data.contract);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  }, [sessionId, busy, superviseState.active, betterSidebar, syncContractForm, t]);

  const handleSaveContract = async () => {
    if (!sessionId || busy) return false;
    setBusy(true);
    setBanner(null);
    try {
      const contractPayload = {
        objective: contractDraft.objective,
        allowedPaths: parseCsvList(contractDraft.allowedPaths),
        immutablePaths: parseCsvList(contractDraft.immutablePaths),
        lockedInvariants: parseLineList(contractDraft.lockedInvariants),
        active: superviseState.active,
      };
      const [contractRes, bindRes] = await Promise.all([
        callDebateRpc({
          action: 'contract-save',
          sessionId,
          contract: contractPayload,
        }, betterSidebar),
        callDebateRpc({
          action: 'bindings-save',
          sessionId,
          roleBindings: {
            supervisor: draftBindings.supervisor ?? null,
          },
          supervisorDefaults: {
            autoSteerOnCritical: draftSupDefaults.autoSteerOnCritical,
            autoInterruptOnCritical: draftSupDefaults.autoInterruptOnCritical,
          },
        }, betterSidebar),
      ]);
      if (contractRes.activeContract) {
        setActiveContractMeta(contractRes.activeContract);
        syncContractForm(contractRes.activeContract);
      }
      if (bindRes.settings) setSettings(bindRes.settings);
      setBanner({ error: false, text: t('rulesSavedBanner') });
      return true;
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleChangeSupervisorModel = async (encodedVal) => {
    const prevSupervisor = draftBindings.supervisor ?? null;
    const decoded = decodeRouteValue(encodedVal);
    setDraftBindings(prev => ({ ...prev, supervisor: decoded }));
    if (!sessionId) return;
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'bindings-save',
        sessionId,
        roleBindings: { supervisor: decoded },
      }, betterSidebar);
      if (data.settings) {
        setSettings(data.settings);
        setDraftBindings(prev => ({
          ...prev,
          supervisor: data.settings.roleBindings?.supervisor ?? null,
        }));
      }
      if (data.roles) setRoles(data.roles);
      setBanner({ error: false, text: t('presetsSavedBanner') });
    } catch (err) {
      setDraftBindings(prev => ({ ...prev, supervisor: prevSupervisor }));
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    }
  };

  const handleAuditNow = useCallback(async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({ action: 'supervise-audit-now', sessionId }, betterSidebar);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries.slice(-MAX_LEDGER_ENTRIES));
      setBanner({
        error: false,
        text: t('auditCompletedBanner').replace('{verdict}', data.audit?.verdict || 'PASS'),
      });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  }, [sessionId, busy, betterSidebar, t]);

  const handleReopenEmpirical = async (targetDebateId = activeCollabId) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-reopen-empirical',
        sessionId,
        debateId: targetDebateId || '',
        userNote: '',
      }, betterSidebar);
      if (data.activeDebate) ingestRecord(data.activeDebate);
      navigateTab('debate');
      setCollabSetupOpen(false);
      setBanner({ error: false, text: t('reopenedEmpiricalBanner') });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleSavePresets = async () => {
    if (busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'bindings-save',
        sessionId,
        roleBindings: draftBindings,
        rolePromptOverrides: draftPromptOverrides,
      }, betterSidebar);
      if (data.settings) {
        setSettings(data.settings);
        setDraftBindings(data.settings.roleBindings || {});
        setDraftPromptOverrides(data.settings.rolePromptOverrides || {});
      }
      if (data.roles) setRoles(data.roles);
      setBanner({ error: false, text: t('presetsSavedBanner') });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleAddCustomRole = async () => {
    if (!newRoleName.trim() || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'role-add',
        sessionId,
        name: newRoleName.trim(),
        isSkeptic: newRoleIsSkeptic,
        systemPrompt: newRolePrompt.trim(),
      }, betterSidebar);
      setNewRoleName('');
      setNewRolePrompt('');
      setNewRoleIsSkeptic(false);
      if (data.roles) setRoles(data.roles);
      if (data.settings) setSettings(data.settings);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveCustomRole = async (roleId) => {
    if (busy) return;
    setBusy(true);
    try {
      const data = await callDebateRpc({ action: 'role-remove', sessionId, roleId }, betterSidebar);
      if (data.roles) setRoles(data.roles);
      if (data.settings) {
        setSettings(data.settings);
        setDraftBindings(data.settings.roleBindings || {});
      }
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const openCollabList = useCallback(() => {
    setActiveCollabId('');
    setCollabSetupOpen(false);
    navigateTab('debate');
  }, [navigateTab]);

  const openAutoList = useCallback(() => {
    setActiveAutoId('');
    setAutoSetupOpen(false);
    navigateTab('automation');
  }, [navigateTab]);

  const handleSetAllFolded = useCallback((msgs, fold) => {
    setFoldedMsgIds((prev) => {
      const next = { ...prev };
      for (const m of (Array.isArray(msgs) ? msgs : [])) {
        if (m && m.roleId !== 'system' && m.roleId !== 'user') next[m.id] = fold;
      }
      return next;
    });
  }, []);

  const openCollabSession = useCallback((targetId) => {
    if (!targetId) return;
    navigateTab('debate');
    setCollabSetupOpen(false);
    setActiveCollabId(targetId);
    if (!recordsByIdRef.current[targetId]) void loadSingleRecord(targetId);
  }, [navigateTab, loadSingleRecord]);

  const openAutoSession = useCallback((targetId) => {
    if (!targetId) return;
    navigateTab('automation');
    setAutoSetupOpen(false);
    setActiveAutoId(targetId);
    if (!recordsByIdRef.current[targetId]) void loadSingleRecord(targetId);
  }, [navigateTab, loadSingleRecord]);

  const handleOpenSuperviseTab = useCallback(() => {
    navigateTab('supervise');
  }, [navigateTab]);

  const openQuickSetup = useCallback((mode) => {
    if (mode === 'bot' || mode === 'patrol') {
      handleSwitchAutoSetupMode(mode);
      setAutoSetupOpen(true);
      navigateTab('automation');
    } else {
      setCollabSetupMode(mode === 'template' ? 'template' : 'tasks');
      setCollabSetupOpen(true);
      if (mode === 'multi-session') {
        setAutoOpenSessionPicker(true);
        void handleRefreshCandidateSessions();
      }
      navigateTab('debate');
    }
  }, [navigateTab, handleRefreshCandidateSessions]);

  const canOpenSidechat = Boolean(
    typeof betterSidebar?.openTab === 'function' || typeof clientSidebarRight?.openTab === 'function',
  );
  const hasSubagentChatAside = Boolean(
    typeof clientSidebarRight?.openResource === 'function'
    && (
      typeof clientSidebarRightTabs?.get !== 'function'
      || clientSidebarRightTabs.get(SUBAGENT_CHAT_KIND) !== undefined
    ),
  );
  const canOpenSubagent = Boolean(
    hasSubagentChatAside
    || typeof clientSessionsSvc?.openSubagent === 'function'
    || typeof onSubagentJump === 'function',
  );

  const handleOpenSidechat = useCallback((sidechatId, title = '', ownerSessionId = '') => {
    if (!sidechatId) return;
    const targetSid = ownerSessionId || sessionId;
    try {
      if (typeof localStorage !== 'undefined' && targetSid) {
        const raw = localStorage.getItem(SIDECHAT_LAST_THREAD_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        const map = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        map[targetSid] = sidechatId;
        localStorage.setItem(SIDECHAT_LAST_THREAD_STORAGE_KEY, JSON.stringify(map));
      }
    } catch {
      // Ignore storage quota / sandbox restrictions.
    }
    try {
      if (typeof betterSidebar?.openTab === 'function') {
        betterSidebar.openTab({
          type: 'sidechat',
          id: `sidechat:${sidechatId}`,
          title: title || t('orchUnitSidechat'),
          meta: { threadId: sidechatId },
        }, targetSid ? { sessionId: targetSid } : undefined);
        return;
      }
      clientSidebarRight?.openTab?.('sidechat');
    } catch {
      // Optional sidebar surface unavailable.
    }
  }, [sessionId, betterSidebar, clientSidebarRight, t]);

  const handleOpenSubagent = useCallback((subagentId, parentSessionId = '') => {
    openSubagentInSidebar({
      clientSessionsSvc,
      clientSidebarRight,
      clientSidebarRightTabs,
      onSubagentJump,
      fallbackSessionId: sessionId,
      subagentId,
      parentSessionId,
    });
  }, [clientSessionsSvc, clientSidebarRight, clientSidebarRightTabs, onSubagentJump, sessionId]);

  const handleLocateMainCheckpoint = useCallback(async (checkpoint, rowId) => {
    const workspace = readClientService(rootCtx, 'uiWorkspace') ?? readClientService(scope, 'uiWorkspace');
    const chatLabel = readClientService(rootCtx, 'locale')?.bind?.('chat')?.('view.chat');
    if (rowId) setCheckpointResult({ rowId, text: t('locateCheckpointLoading') });
    const status = await locateConversationCheckpoint(checkpoint, {
      viewedSessionId: sessionId, sessions: clientSessionsSvc, workspace, chatLabel,
    });
    if (!mountedRef.current || status === 'superseded') return;
    const text = status === 'located'
      ? t('locateCheckpointDone').replace('{name}', checkpointName(t, checkpoint))
      : t(status === 'unavailable' ? 'locateCheckpointUnavailable' : 'locateCheckpointNotFound');
    if (rowId) setCheckpointResult({ rowId, text, error: status !== 'located' });
    else setBanner({ error: status !== 'located', text });
  }, [t, sessionId, clientSessionsSvc, rootCtx, scope]);

  const effectiveSessionOrch = useMemo(() => {
    void clientSessionsRev;
    if (!sessionId || typeof clientSessionsSvc?.list?.getSnapshot !== 'function') {
      return sessionOrch;
    }
    try {
      const byId = clientSessionsSvc.list.getSnapshot()?.byId;
      if (!byId || typeof byId !== 'object') return sessionOrch;

      const sidechatsByParentId = new Map();
      const subagentsByParentId = new Map();
      for (const row of Object.values(byId)) {
        if (!row?.id) continue;
        const parentId = String(row.parentId ?? row.parentSession ?? row.parentSessionId ?? '').trim();
        if (!parentId) continue;
        const rawTitle = String(row.displayTitle ?? row.title ?? '').trim();
        const isSidechat = SIDECHAT_TITLE_PREFIX_RE.test(rawTitle);
        if (isSidechat) {
          let bucket = sidechatsByParentId.get(parentId);
          if (!bucket) {
            bucket = [];
            sidechatsByParentId.set(parentId, bucket);
          }
          bucket.push({ ...row, _rawTitle: rawTitle });
        } else if (row.origin === 'subagent') {
          let bucket = subagentsByParentId.get(parentId);
          if (!bucket) {
            bucket = [];
            subagentsByParentId.set(parentId, bucket);
          }
          bucket.push({ ...row, _rawTitle: rawTitle });
        }
      }
      if (sidechatsByParentId.size === 0 && subagentsByParentId.size === 0) return sessionOrch;

      const mergeCompanionsForRoot = (rootSid, baseSides = [], baseSubs = []) => {
        if (!rootSid) return { sidechats: baseSides, subagents: baseSubs, changed: false };
        const sideCandidates = sidechatsByParentId.get(rootSid) || [];
        const subCandidates = subagentsByParentId.get(rootSid) || [];
        if (sideCandidates.length === 0 && subCandidates.length === 0) {
          return { sidechats: baseSides, subagents: baseSubs, changed: false };
        }
        const seenSide = new Set(baseSides.map(sc => sc.id));
        const coldSideExtras = [];
        for (const row of sideCandidates) {
          if (!seenSide.has(row.id)) {
            seenSide.add(row.id);
            coldSideExtras.push({
              id: row.id,
              parentSession: rootSid,
              agentPreset: 'sidechat',
              delegationDepth: 1,
              title: cleanClientSidechatTitle(row._rawTitle),
              isTurnActive: Boolean(row.running),
              turnCount: 0,
              lastEndReason: '',
              recentTools: [],
              updatedAt: String(row.updatedAt ?? row.createdAt ?? ''),
            });
          }
        }

        const filteredBaseSubs = baseSubs.filter(sub => !seenSide.has(sub.id));
        const seenSub = new Set(filteredBaseSubs.map(sub => sub.id));
        const coldSubExtras = [];
        for (const row of subCandidates) {
          if (!seenSide.has(row.id) && !seenSub.has(row.id)) {
            seenSub.add(row.id);
            coldSubExtras.push({
              id: row.id,
              parentSession: rootSid,
              agentPreset: String(row.agentPreset || 'subagent'),
              delegationDepth: 1,
              title: row._rawTitle,
              isTurnActive: Boolean(row.running),
              turnCount: 0,
              lastEndReason: '',
              recentTools: [],
              updatedAt: String(row.updatedAt ?? row.createdAt ?? ''),
            });
          }
        }

        if (coldSideExtras.length === 0 && coldSubExtras.length === 0 && filteredBaseSubs.length === baseSubs.length) {
          return { sidechats: baseSides, subagents: baseSubs, changed: false };
        }
        return {
          sidechats: [...baseSides, ...coldSideExtras].slice(0, 12),
          subagents: [...filteredBaseSubs, ...coldSubExtras].slice(0, 12),
          changed: true,
        };
      };

      const ownMerged = mergeCompanionsForRoot(
        sessionId,
        Array.isArray(sessionOrch?.sidechats) ? sessionOrch.sidechats : [],
        Array.isArray(sessionOrch?.subagents) ? sessionOrch.subagents : [],
      );

      let anyUnitChanged = false;
      const enrichUnitList = (list) => {
        if (!Array.isArray(list) || list.length === 0) return list;
        return list.map((u) => {
          if (!u?.id) return u;
          const m = mergeCompanionsForRoot(
            u.id,
            Array.isArray(u.companions?.sidechats) ? u.companions.sidechats : [],
            Array.isArray(u.companions?.subagents) ? u.companions.subagents : [],
          );
          if (!m.changed) return u;
          anyUnitChanged = true;
          return {
            ...u,
            companions: {
              ...(u.companions || {}),
              sidechats: m.sidechats,
              subagents: m.subagents,
            },
          };
        });
      };

      const nextPeers = enrichUnitList(sessionOrch?.peerMains);
      const nextCanonical = enrichUnitList(sessionOrch?.canonicalMainSessions);
      if (!ownMerged.changed && !anyUnitChanged) return sessionOrch;

      return {
        ...sessionOrch,
        sidechats: ownMerged.sidechats,
        subagents: ownMerged.subagents,
        peerMains: nextPeers || [],
        canonicalMainSessions: nextCanonical || [],
      };
    } catch {
      return sessionOrch;
    }
  }, [sessionOrch, sessionId, clientSessionsSvc, clientSessionsRev]);

  const toggleMsgFold = useCallback((msgId, explicitFolded) => {
    setFoldedMsgIds(prev => ({
      ...prev,
      [msgId]: typeof explicitFolded === 'boolean' ? explicitFolded : !prev[msgId],
    }));
  }, []);

  const hasUnsavedPresets = useMemo(() => {
    const b1 = JSON.stringify(draftBindings || {});
    const b2 = JSON.stringify(settings.roleBindings || {});
    const p1 = JSON.stringify(draftPromptOverrides || {});
    const p2 = JSON.stringify(settings.rolePromptOverrides || {});
    return b1 !== b2 || p1 !== p2;
  }, [draftBindings, settings.roleBindings, draftPromptOverrides, settings.rolePromptOverrides]);

  if (!sessionId) {
    return (
      <div className="dad-panel" data-plugin={PLUGIN_ID}>
        <div className="dad-body">
          <div className="dad-empty">{t('noSession')}</div>
        </div>
      </div>
    );
  }

  const activeTemplate = templates.find(item => item.id === templateId) ?? templates[0];
  const activeDomain = activeTemplate?.domain || 'code';
  const debateSelectableRoles = roles.filter(r => !r.isModerator && !r.isSupervisor);
  const primaryRoles = debateSelectableRoles.filter(r => (
    selectedRoleIds.includes(r.id)
    || !r.domain
    || r.domain === 'shared'
    || r.domain === 'custom'
    || r.domain === activeDomain
  ));
  const foldedCount = debateSelectableRoles.length - primaryRoles.length;
  const visibleRoles = showAllRoles ? debateSelectableRoles : primaryRoles;

  const activeVerdict = superviseState.active
    ? (superviseState.lastVerdict === 'IDLE' ? 'PASS' : superviseState.lastVerdict)
    : 'IDLE';

  const collabLive = groupItems.some(g => g.running || isDebatePhaseRunning(g.phase));
  const autoLive = autoItems.some(d => d.running || d.patrolEnabled);
  const supAlert = superviseState.active && (activeVerdict === 'WARN' || activeVerdict === 'CRITICAL');

  const collabStreams = Object.values(streamingMap).filter(
    s => activeCollabId && s.debateId === activeCollabId,
  );
  const collabActivities = Object.values(activityMap).filter(
    a => a.detail && activeCollabId && a.debateId === activeCollabId && !streamingMap[`${activeCollabId}:${a.roleId}`],
  );
  const autoStreams = Object.values(streamingMap).filter(
    s => activeAutoId && s.debateId === activeAutoId,
  );
  const autoActivities = Object.values(activityMap).filter(
    a => a.detail && activeAutoId && a.debateId === activeAutoId && !streamingMap[`${activeAutoId}:${a.roleId}`],
  );

  return (
    <div className="dad-panel" data-plugin={PLUGIN_ID}>
      <div className="dad-topbar">
        <div className="dad-tabs" role="tablist">
          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'orchestrate')}
            onClick={() => navigateTab('orchestrate')}
          >
            <span>{t('subTabOrchestrate')}</span>
          </button>

          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'debate')}
            onClick={openCollabList}
          >
            {collabLive && <span className="dad-sdot" data-tone="pass" />}
            <span>{t('subTabDebate')}</span>
          </button>

          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'automation')}
            onClick={openAutoList}
          >
            {autoLive && <span className="dad-sdot" data-tone="pass" />}
            <span>{t('subTabAuto')}</span>
          </button>

          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'supervise')}
            onClick={() => navigateTab('supervise')}
          >
            {(supAlert || superviseState.active) && (
              <span className="dad-sdot" data-verdict={activeVerdict} />
            )}
            <span>{t('subTabSupervise')}</span>
          </button>
        </div>

        <div className="dad-top-actions">
          <button
            type="button"
            className="dad-icon-btn"
            disabled={busy}
            title={t('refresh')}
            aria-label={t('refresh')}
            onClick={() => void loadOverview()}
          >
            <RefreshMiniIcon size={13} />
          </button>
          <button
            type="button"
            className="dad-icon-btn"
            data-active={String(subTab === 'bindings')}
            title={t('presetsTitle')}
            aria-label={t('presetsTitle')}
            onClick={() => navigateTab(subTab === 'bindings' ? prevPrimaryTabRef.current : 'bindings')}
          >
            <GearMiniIcon size={13.5} />
          </button>
        </div>
      </div>

      {banner && (
        <div className="dad-banner" data-error={String(Boolean(banner.error))} role="status">
          <span className="dad-truncate">{banner.text}</span>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={() => setBanner(null)}
            aria-label="dismiss"
          >
            ×
          </button>
        </div>
      )}

      {subTab === 'orchestrate' && (
        <OrchestrationView
          t={t}
          sessionId={sessionId}
          busy={busy}
          defaultOrchMode={defaultOrchMode}
          defaultColorful={defaultColorful}
          initialFocusedDomainId={initialFocusedDomainId}
          customNodePos={customNodePos}
          setCustomNodePos={setCustomNodePos}
          activeCollabId={activeCollabId}
          activeAutoId={activeAutoId}
          recentDebates={recentDebates}
          sessionOrch={effectiveSessionOrch}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
          contractObjective={contractDraft.objective.trim()}
          activeContractMeta={activeContractMeta}
          recentAudits={recentAudits}
          onOpenCollab={openCollabSession}
          onOpenAuto={openAutoSession}
          onOpenSidechat={canOpenSidechat ? handleOpenSidechat : undefined}
          onOpenSubagent={canOpenSubagent ? handleOpenSubagent : undefined}
          onLocateMainCheckpoint={handleLocateMainCheckpoint}
          onOpenQuickSetup={openQuickSetup}
          onOpenSupervise={handleOpenSuperviseTab}
          onPatchPatrol={handlePatchPatrol}
          onContinueDebate={handleContinueDebate}
          onToggleSupervise={handleToggleSupervise}
          onAuditNow={handleAuditNow}
          pendingHandoffs={pendingHandoffs}
          onCancelPendingHandoff={handleCancelPendingHandoff}
          onCopyActionText={handleCopyActionText}
        />
      )}

      {subTab === 'debate' && (
        <CollaborationView
          t={t}
          busy={busy}
          currentSessionId={sessionId}
          activeCollabId={activeCollabId}
          activeGroup={activeGroup}
          groupItems={groupItems}
          setupOpen={collabSetupOpen}
          setSetupOpen={setCollabSetupOpen}
          onBackToList={openCollabList}
          setupMode={collabSetupMode}
          onSwitchSetupMode={setCollabSetupMode}
          taskRows={taskRows}
          onUpdateTaskRow={(idx, patch) => setTaskRows(prev => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)))}
          onAddTaskRow={() => setTaskRows(prev => (prev.length >= 7 ? prev : [...prev, { id: `task_${Date.now()}`, task: '', showModel: false, route: '' }]))}
          onAddSkepticTaskRow={handleAddSkepticTaskRow}
          onRemoveTaskRow={idx => setTaskRows(prev => (
            prev.length > 1
              ? prev.filter((_, i) => i !== idx)
              : [{ id: `task_${Date.now()}`, task: '', showModel: false, route: '' }]
          ))}
          candidateMainSessions={candidateMainSessions}
          candidateSessionsLoading={candidateSessionsStatus.loading}
          candidateSessionsError={candidateSessionsStatus.error}
          onToggleLinkedSession={handleToggleLinkedSession}
          onRefreshCandidateSessions={handleRefreshCandidateSessions}
          defaultOpenSessionPicker={autoOpenSessionPicker}
          onConsumeAutoPicker={() => setAutoOpenSessionPicker(false)}
          sharedGoalInput={sharedGoalInput}
          setSharedGoalInput={setSharedGoalInput}
          setupMaxTurns={setupMaxTurns}
          setSetupMaxTurns={setSetupMaxTurns}
          templates={templates}
          templateId={templateId}
          onTemplateChange={handleTemplateChange}
          visibleRoles={visibleRoles}
          selectedRoleIds={selectedRoleIds}
          onToggleParticipantRole={toggleParticipantRole}
          foldedCount={foldedCount}
          showAllRoles={showAllRoles}
          setShowAllRoles={setShowAllRoles}
          settings={settings}
          topicInput={topicInput}
          setTopicInput={setTopicInput}
          allModelOptions={allModelOptions}
          canStartCollabSetup={canStartCollabSetup}
          onStartCollab={handleStartCollab}
          onSelectGroup={openCollabSession}
          onDeleteDebate={handleDeleteDebate}
          onDebateControl={handleDebateControl}
          continueSteps={continueSteps}
          setContinueSteps={setContinueSteps}
          onContinueDebate={handleContinueDebate}
          onHandoff={handleHandoff}
          pendingHandoffs={pendingHandoffs}
          onCancelPendingHandoff={handleCancelPendingHandoff}
          onCopyActionText={handleCopyActionText}
          onReopenEmpirical={handleReopenEmpirical}
          interjectInput={collabInterjectInput}
          setInterjectInput={setCollabInterjectInput}
          onInterject={handleCollabInterject}
          streamingEntries={collabStreams}
          activityEntries={collabActivities}
          foldedMsgIds={foldedMsgIds}
          onToggleMsgFold={toggleMsgFold}
          onSetAllFolded={handleSetAllFolded}
          openWorkspaceFile={openWorkspaceFile}
          hasFileOpener={Boolean(betterSidebar?.openFile)}
        />
      )}

      {subTab === 'automation' && (
        <AutomationConsoleView
          t={t}
          busy={busy}
          activeAutoId={activeAutoId}
          activeAuto={activeAuto}
          autoItems={autoItems}
          availableGroupChats={groupItems}
          setupOpen={autoSetupOpen}
          setSetupOpen={setAutoSetupOpen}
          onBackToList={openAutoList}
          autoSetupMode={autoSetupMode}
          onSwitchAutoSetupMode={handleSwitchAutoSetupMode}
          autoGoalRow={autoGoalRow}
          onUpdateAutoGoalRow={patch => setAutoGoalRow(prev => ({ ...prev, ...patch }))}
          patrolIntervalInput={patrolIntervalInput}
          setPatrolIntervalInput={setPatrolIntervalInput}
          patrolMaxRunsInput={patrolMaxRunsInput}
          setPatrolMaxRunsInput={setPatrolMaxRunsInput}
          patrolRunNow={patrolRunNow}
          setPatrolRunNow={setPatrolRunNow}
          botTargetChannel={botTargetChannel}
          setBotTargetChannel={setBotTargetChannel}
          botTargetDebateId={botTargetDebateId}
          setBotTargetDebateId={setBotTargetDebateId}
          botMaxRunsInput={botMaxRunsInput}
          setBotMaxRunsInput={setBotMaxRunsInput}
          botRunNow={botRunNow}
          setBotRunNow={setBotRunNow}
          allModelOptions={allModelOptions}
          canStartAutoSetup={canStartAutoSetup}
          onStartAuto={handleStartAuto}
          onSelectAuto={openAutoSession}
          onPatchPatrol={handlePatchPatrol}
          onContinueDebate={handleContinueDebate}
          onDeleteDebate={handleDeleteDebate}
          interjectInput={autoInterjectInput}
          setInterjectInput={setAutoInterjectInput}
          onInterject={handleAutoInterject}
          streamingEntries={autoStreams}
          activityEntries={autoActivities}
          foldedMsgIds={foldedMsgIds}
          onToggleMsgFold={toggleMsgFold}
          onSetAllFolded={handleSetAllFolded}
          openWorkspaceFile={openWorkspaceFile}
          onOpenCollab={openCollabSession}
          onLocateMainCheckpoint={handleLocateMainCheckpoint}
          checkpointResult={checkpointResult}
          hasFileOpener={Boolean(betterSidebar?.openFile)}
        />
      )}

      {subTab === 'supervise' && (
        <SupervisorView
          t={t}
          busy={busy}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
          allModelOptions={allModelOptions}
          mainRoute={catalog.mainRoute}
          supervisorRoute={encodeRouteValue(draftBindings.supervisor)}
          onChangeSupervisorModel={handleChangeSupervisorModel}
          contractDraft={contractDraft}
          setContractDraft={setContractDraft}
          draftSupDefaults={draftSupDefaults}
          setDraftSupDefaults={setDraftSupDefaults}
          activeContractMeta={activeContractMeta}
          groupItems={groupItems}
          recentAudits={recentAudits}
          ledgerEntries={ledgerEntries}
          onToggleSupervise={handleToggleSupervise}
          onAuditNow={handleAuditNow}
          onSaveContract={handleSaveContract}
          onReopenEmpirical={() => handleReopenEmpirical(activeContractMeta?.sourceDebateId || activeCollabId)}
          onOpenCollab={openCollabSession}
          openWorkspaceFile={openWorkspaceFile}
          hasFileOpener={Boolean(betterSidebar?.openFile)}
        />
      )}

      {subTab === 'bindings' && (
        <RolePresetsView
          t={t}
          busy={busy}
          roles={roles}
          catalog={catalog}
          allModelOptions={allModelOptions}
          draftBindings={draftBindings}
          setDraftBindings={setDraftBindings}
          draftPromptOverrides={draftPromptOverrides}
          setDraftPromptOverrides={setDraftPromptOverrides}
          hasUnsavedPresets={hasUnsavedPresets}
          onSavePresets={handleSavePresets}
          newRoleName={newRoleName}
          setNewRoleName={setNewRoleName}
          newRolePrompt={newRolePrompt}
          setNewRolePrompt={setNewRolePrompt}
          newRoleIsSkeptic={newRoleIsSkeptic}
          setNewRoleIsSkeptic={setNewRoleIsSkeptic}
          onAddCustomRole={handleAddCustomRole}
          onRemoveCustomRole={handleRemoveCustomRole}
          onBack={() => navigateTab(prevPrimaryTabRef.current || 'orchestrate')}
        />
      )}
    </div>
  );
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-agents-debate: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

  ctx.inject?.(['uiConversation'], scope => {
    scope.effect(() => scope.uiConversation.events.register(checkpointDefinition), 'dsh-better-automation: checkpoint events');
    const slot = 'conversation.chat.node';
    scope.slots.inject(slot, () => scope.slots.register({
      name: slot, key: CHECKPOINT_KIND, locale: LOCALE_NS,
      inject: checkpointSessionId => ({ checkpointSessionId, t }),
    }, CheckpointRow));
    injectStyles();
  });

  const sidebarRef = { current: null };
  const resolveSidebar = () => {
    if (sidebarRef.current) return sidebarRef.current;
    try {
      const sb = ctx.get?.('betterSidebar', false);
      if (sb) sidebarRef.current = sb;
    } catch {
      // Optional sidebar service absent.
    }
    return sidebarRef.current;
  };

  ctx.slots.inject(SLOT_INPUT_RIGHT, () => ctx.slots.register({
    name: SLOT_INPUT_RIGHT,
    id: `${PLUGIN_ID}:supervise-capsule`,
    order: 958,
    locale: LOCALE_NS,
    inject: (rawSessionId) => {
      const sessionId = resolveComposerSessionId(ctx, rawSessionId);
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      const openWorkbench = (sid) => {
        const sb = resolveSidebar();
        const targetSid = sid ?? sessionId;
        if (typeof sb?.openTab === 'function' && targetSid) {
          sb.openTab({ type: WORKBENCH_TAB_ID }, { sessionId: targetSid });
        }
      };
      return {
        sessionId,
        t,
        openWorkbench,
        ...(executeCommand ? { executeCommand } : {}),
      };
    },
  }, SuperviseCapsuleControl));

  const registerWorkbenchTab = (betterSidebar) => {
    if (!betterSidebar || typeof betterSidebar.registerTab !== 'function') return undefined;
    sidebarRef.current = betterSidebar;
    return betterSidebar.registerTab({
      id: WORKBENCH_TAB_ID,
      kind: WORKBENCH_TAB_ID,
      title: () => t('tabTitle'),
      description: () => t('tabDesc'),
      single: true,
      order: 62,
      icon: size => <BetterAutomationIcon size={size} />,
      component: (tabProps) => {
        const rawSubTab = tabProps?.tab?.subTab ?? tabProps?.subTab;
        const initialSubTab = typeof rawSubTab === 'string' && VALID_SUB_TABS.has(rawSubTab.trim())
          ? rawSubTab.trim()
          : undefined;
        return (
          <DebateWorkbenchPanel
            scope={tabProps?.scope}
            rootCtx={tabProps?.ctx ?? ctx}
            sessionId={tabProps?.scope?.sessionId}
            betterSidebar={betterSidebar}
            onSubagentJump={tabProps?.onSubagentJump}
            {...(initialSubTab ? { defaultSubTab: initialSubTab } : {})}
            t={t}
          />
        );
      },
    });
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['betterSidebar'], (sbScope) => {
      try {
        sidebarRef.current = sbScope.betterSidebar;
        sbScope.effect(() => registerWorkbenchTab(sbScope.betterSidebar), 'dsh-agents-debate: workbench tab');
      } catch {
        // Optional sidebar surface unavailable.
      }
    });
  } else {
    try {
      const sb = ctx.get?.('betterSidebar', false);
      if (sb) ctx.effect(() => registerWorkbenchTab(sb), 'dsh-agents-debate: workbench tab');
    } catch {
      // Optional sidebar surface unavailable.
    }
  }
}
