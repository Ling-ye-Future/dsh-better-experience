import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { BUILTIN_ROLES, DEBATE_TEMPLATES, DEFAULT_BOT_TASKS, DEFAULT_PATROL_TASKS } from './roles-presets.js';
import css from './styles.css';

const PLUGIN_ID = '@local/dsh-better-debate';
const LOCALE_NS = 'agentsDebate';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
export const WORKBENCH_TAB_ID = 'agents-debate:workbench';

export const inject = ['slots', 'locale'];

function ensureStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  const selector = `style[data-plugin-css=${JSON.stringify(PLUGIN_ID)}]`;
  if (document.head.querySelector(selector)) return;
  const tag = document.createElement('style');
  tag.dataset.plugin = PLUGIN_ID;
  tag.dataset.pluginCss = PLUGIN_ID;
  tag.textContent = css;
  document.head.appendChild(tag);
}

function resolveApiUrl(subPath, betterSidebar) {
  const clean = String(subPath ?? '').replace(/^\/+/, '');
  if (typeof betterSidebar?.hostRouteUrl === 'function') {
    try {
      const resolved = betterSidebar.hostRouteUrl(clean);
      if (resolved) return resolved;
    } catch {
      // Fallback to origin-anchored route below.
    }
  }
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return `${window.location.origin}/${clean}`;
  }
  return `/${clean}`;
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

function encodeRouteValue(route) {
  if (!route || !route.provider || !route.model) return '';
  return `${route.provider}:::${route.model}`;
}

function decodeRouteValue(val) {
  if (!val || typeof val !== 'string' || !val.includes(':::')) return null;
  const [provider, ...rest] = val.split(':::');
  const model = rest.join(':::');
  return provider && model ? { provider: provider.trim(), model: model.trim() } : null;
}

function formatShortTime(iso) {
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

function createInitialTaskRows(seedTasks = ['', '']) {
  return seedTasks.map((task, idx) => ({
    id: `task_${idx + 1}`,
    task,
    showModel: false,
    route: '',
  }));
}

function formatCountdown(nextIso, nowMs) {
  if (!nextIso) return '--:--';
  const diffSec = Math.max(0, Math.ceil((Date.parse(nextIso) - nowMs) / 1000));
  const mins = String(Math.floor(diffSec / 60)).padStart(2, '0');
  const secs = String(diffSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function ShieldChatIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="6.5" r="2.5" />
      <circle cx="18" cy="6.5" r="2.5" />
      <path d="M8.5 6.5h7" />
      <path d="M12 12.2 17.5 14.4v3.4c0 2.3-2.3 3.9-5.5 4.7-3.2-.8-5.5-2.4-5.5-4.7v-3.4L12 12.2Z" />
      <path d="m9.8 16.8 1.5 1.5 3-3" />
    </svg>
  );
}

function ChatBubbleMiniIcon({ size = 12 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z" />
      <path d="M8 9h8" />
      <path d="M8 13h5" />
    </svg>
  );
}

const COMPOSER_HUB_FLAG = '__DSH_EXPERIENCE_COMPOSER_HUB__';
const COMPOSER_HUB_EVENT = 'dsh-experience-composer-hub';

function useComposerHubActive() {
  const [hubActive, setHubActive] = useState(
    () => typeof window !== 'undefined' && Boolean(window[COMPOSER_HUB_FLAG]),
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const sync = () => setHubActive(Boolean(window[COMPOSER_HUB_FLAG]));
    sync();
    window.addEventListener(COMPOSER_HUB_EVENT, sync);
    return () => window.removeEventListener(COMPOSER_HUB_EVENT, sync);
  }, []);
  return hubActive;
}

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

  useEffect(ensureStyles, []);

  const projected = typeof useProjection === 'function' ? useProjection('agentsDebate') : undefined;
  const [liveState, setLiveState] = useState({ active: false, lastVerdict: 'IDLE' });
  const [debateLive, setDebateLive] = useState({ running: false, paused: false, debateId: null });
  const [enabledInConfig, setEnabledInConfig] = useState(true);
  const [debateEnabledInConfig, setDebateEnabledInConfig] = useState(true);
  const [showCapsuleInConfig, setShowCapsuleInConfig] = useState(true);
  const [busy, setBusy] = useState(false);

  const refreshCapsule = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const data = await callDebateRpc({ action: 'capsule-state', sessionId });
      if (data.config) {
        if (typeof data.config.enableSupervisor === 'boolean') {
          setEnabledInConfig(data.config.enableSupervisor);
        }
        if (typeof data.config.enableDebate === 'boolean') {
          setDebateEnabledInConfig(data.config.enableDebate);
        }
        if (typeof data.config.showSuperviseCapsule === 'boolean') {
          setShowCapsuleInConfig(data.config.showSuperviseCapsule);
        }
      }
      if (data.supervise) setLiveState(data.supervise);
      if (data.debate) setDebateLive(data.debate);
    } catch {
      // Ignore transient poll error.
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || hubActive) return undefined;
    void refreshCapsule();
    if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return undefined;
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshCapsule();
      }
    }, 4000);
    return () => window.clearInterval(timer);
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
      const data = await callDebateRpc({ action: 'supervise-toggle', sessionId, active: desired });
      if (data.status) setLiveState(data.status);
      if (typeof executeCommand === 'function') {
        await executeCommand(desired ? '/supervise on' : '/supervise off').catch(() => {});
      }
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
          title={t(chatRunning ? 'quickChatRunningTitle' : 'quickChatIdleTitle')}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
          onClick={() => openWorkbench(sessionId)}
        >
          {chatRunning ? <span className="dad-dot" data-verdict="PASS" /> : <ChatBubbleMiniIcon size={12} />}
          <span>{t('quickChatLabel')}</span>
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

export function DebateWorkbenchPanel({ scope, sessionId: propSessionId, betterSidebar, t: rawT }) {
  const sessionId = propSessionId ?? scope?.sessionId ?? '';
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);

  useEffect(ensureStyles, []);

  const [subTab, setSubTab] = useState('debate');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState(null);

  // Overview state (pre-seeded with built-in presets for zero-flash rendering)
  const [roles, setRoles] = useState(() => BUILTIN_ROLES.map(r => ({ ...r, builtin: true })));
  const [templates, setTemplates] = useState(() => DEBATE_TEMPLATES);
  const [catalog, setCatalog] = useState({ providers: [], recentRoutes: [], mainRoute: null });
  const [settings, setSettings] = useState({ roleBindings: {}, supervisorDefaults: {} });

  // Group Chat setup & management state (defaults to identity-free Task Split mode)
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupMode, setSetupMode] = useState('tasks');
  const [taskRows, setTaskRows] = useState(() => createInitialTaskRows());
  const [sharedGoalInput, setSharedGoalInput] = useState('');
  const [setupMaxTurns, setSetupMaxTurns] = useState(6);
  const [patrolIntervalMin, setPatrolIntervalMin] = useState(5);
  const [patrolMaxRuns, setPatrolMaxRuns] = useState(12);
  const [patrolRunNow, setPatrolRunNow] = useState(true);
  const [botTargetChannel, setBotTargetChannel] = useState('main');
  const [botTargetDebateId, setBotTargetDebateId] = useState('');
  const [botMaxRuns, setBotMaxRuns] = useState(10);
  const [botRunNow, setBotRunNow] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [templateId, setTemplateId] = useState(DEFAULT_TEMPLATE.id);
  const [selectedRoleIds, setSelectedRoleIds] = useState(DEFAULT_TEMPLATE.participantIds);
  const [showAllRoles, setShowAllRoles] = useState(false);
  const [topicInput, setTopicInput] = useState('');

  // Active Group Chat & WeChat/QQ view controls
  const [activeDebate, setActiveDebate] = useState(null);
  const [recentDebates, setRecentDebates] = useState([]);
  const [streamingMap, setStreamingMap] = useState({});
  const [activityMap, setActivityMap] = useState({});
  const [interjectInput, setInterjectInput] = useState('');
  const [continueSteps, setContinueSteps] = useState(4);
  const [groupDrawerOpen, setGroupDrawerOpen] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [foldedMsgIds, setFoldedMsgIds] = useState({});
  const [confirmDeleteId, setConfirmDeleteId] = useState('');

  // Supervision & Ledger state
  const [superviseState, setSuperviseState] = useState({ active: false, lastVerdict: 'IDLE', auditing: false });
  const [contractDraft, setContractDraft] = useState({
    objective: '',
    immutablePaths: '',
    allowedPaths: '',
    lockedInvariants: '',
    falsificationRule: '',
  });
  const [recentAudits, setRecentAudits] = useState([]);
  const [ledgerEntries, setLedgerEntries] = useState([]);
  const [reopenNote, setReopenNote] = useState('');

  // Role-Model Binding & Custom Role state
  const [draftBindings, setDraftBindings] = useState({});
  const [draftSupDefaults, setDraftSupDefaults] = useState({
    stepAuditInterval: 4,
    autoSteerOnCritical: true,
    autoInterruptOnCritical: false,
  });
  const [newRoleName, setNewRoleName] = useState('');
  const [newRolePrompt, setNewRolePrompt] = useState('');
  const [newRoleIsSkeptic, setNewRoleIsSkeptic] = useState(false);

  const mountedRef = useRef(true);
  const chatFeedRef = useRef(null);
  const composerInputRef = useRef(null);
  const lastSseAtRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const syncContractForm = useCallback((contract) => {
    if (!contract) return;
    setContractDraft({
      objective: contract.objective || '',
      immutablePaths: (contract.immutablePaths || []).join(', '),
      allowedPaths: (contract.allowedPaths || []).join(', '),
      lockedInvariants: (contract.lockedInvariants || []).join('\n'),
      falsificationRule: contract.falsificationRule || '',
    });
  }, []);

  const loadOverview = useCallback(async (explicitDebateId = '') => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const data = await callDebateRpc({
        action: 'overview',
        sessionId,
        ...(explicitDebateId ? { debateId: explicitDebateId } : {}),
      }, betterSidebar);
      if (!mountedRef.current) return;
      if (data.roles) setRoles(data.roles);
      if (data.templates) setTemplates(data.templates);
      if (data.catalog) setCatalog(data.catalog);
      if (data.settings) {
        setSettings(data.settings);
        setDraftBindings(data.settings.roleBindings || {});
        if (data.settings.supervisorDefaults) {
          setDraftSupDefaults(prev => ({ ...prev, ...data.settings.supervisorDefaults }));
        }
      }
      if (data.activeDebate !== undefined) {
        setActiveDebate(data.activeDebate);
        if (explicitDebateId) {
          setSetupOpen(false);
          setStreamingMap({});
          setActivityMap({});
        }
      }
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.activeContract) syncContractForm(data.activeContract);
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries);
    } catch (err) {
      if (mountedRef.current) {
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    }
  }, [sessionId, betterSidebar, syncContractForm, t]);

  useEffect(() => {
    setBanner(null);
    setStreamingMap({});
    setActivityMap({});
    setConfirmDeleteId('');
    void loadOverview();
  }, [sessionId, loadOverview]);

  // Real-time SSE subscription for concurrent multi-agent streaming, activity & supervisor updates
  useEffect(() => {
    if (!sessionId || typeof EventSource === 'undefined') return undefined;
    const url = `${resolveApiUrl('agents-debate/api/stream', betterSidebar)}?sessionId=${encodeURIComponent(sessionId)}`;
    let es;
    try {
      es = new EventSource(url, { withCredentials: true });
    } catch {
      return undefined;
    }

    es.onmessage = (ev) => {
      if (!mountedRef.current || !ev.data) return;
      let payload;
      try {
        payload = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (payload.type?.startsWith('debate/')) {
        lastSseAtRef.current = Date.now();
      }

      if (payload.type === 'debate/activity' && payload.roleId) {
        setActivityMap((prev) => {
          if (!payload.detail) {
            if (!prev[payload.roleId]) return prev;
            const next = { ...prev };
            delete next[payload.roleId];
            return next;
          }
          return { ...prev, [payload.roleId]: payload };
        });
      } else if (payload.type === 'debate/stream' && payload.roleId) {
        setStreamingMap(prev => ({ ...prev, [payload.roleId]: payload }));
      } else if (payload.type === 'debate/message' && payload.message) {
        const msgRole = payload.message.roleId;
        if (msgRole) {
          setStreamingMap((prev) => {
            if (!prev[msgRole]) return prev;
            const next = { ...prev };
            delete next[msgRole];
            return next;
          });
          setActivityMap((prev) => {
            if (!prev[msgRole]) return prev;
            const next = { ...prev };
            delete next[msgRole];
            return next;
          });
        }
        setActiveDebate((prev) => {
          if (!prev || prev.id !== payload.debateId) return prev;
          if (prev.messages?.some(m => m.id === payload.message.id)) return prev;
          return {
            ...prev,
            messages: [...(prev.messages || []), payload.message],
          };
        });
      } else if (payload.type === 'debate/state' && payload.record) {
        setActiveDebate((prev) => {
          if (!prev || prev.id === payload.record.id) return payload.record;
          return prev;
        });
        setRecentDebates((prev) => {
          const item = {
            id: payload.record.id,
            mode: payload.record.mode || 'template',
            topic: payload.record.topic,
            phase: payload.record.phase,
            turnCount: payload.record.turnCount ?? 0,
            maxTurns: payload.record.maxTurns ?? 6,
            isPatrol: Boolean(payload.record.patrol),
            isBot: payload.record.patrol?.trigger === 'turn_end',
            targetChannel: payload.record.patrol?.targetChannel || 'main',
            patrolEnabled: Boolean(payload.record.patrol?.enabled),
            patrolRunCount: payload.record.patrol?.runCount ?? 0,
            patrolMaxRuns: payload.record.patrol?.maxRuns ?? 0,
            membersCount: (payload.record.participants?.length || 0) + 1,
            messageCount: (payload.record.messages || []).filter(m => m.roleId !== 'system').length,
            updatedAt: payload.record.updatedAt,
          };
          const filtered = prev.filter(d => d.id !== item.id);
          return [item, ...filtered].slice(0, 15);
        });
        if (['synthesizing', 'completed', 'paused', 'error', 'aborted'].includes(payload.phase)) {
          setStreamingMap({});
          if (payload.phase !== 'synthesizing') {
            setActivityMap({});
          }
        }
      } else if (payload.type === 'debate/deleted') {
        setActiveDebate(payload.activeDebate || null);
        setRecentDebates(prev => prev.filter(d => d.id !== payload.debateId));
        setStreamingMap({});
        setActivityMap({});
      } else if (payload.type === 'supervise/state') {
        if (payload.status) setSuperviseState(payload.status);
        if (payload.contract) syncContractForm(payload.contract);
      } else if (payload.type === 'supervise/audit' && payload.audit) {
        if (payload.status) setSuperviseState(payload.status);
        setRecentAudits(prev => [payload.audit, ...prev.filter(a => a.id !== payload.audit.id)].slice(0, 30));
      } else if (payload.type === 'supervise/ledger' && payload.entry) {
        setLedgerEntries(prev => [...prev.filter(e => e.id !== payload.entry.id), payload.entry]);
      }
    };

    return () => {
      try { es.close(); } catch { /* ignore */ }
    };
  }, [sessionId, betterSidebar, syncContractForm]);

  const isDebateRunning = Boolean(
    activeDebate && ['blind_round', 'free_debate', 'synthesizing', 'paused'].includes(activeDebate.phase),
  );

  // Fallback snapshot poll while running if SSE frames are buffered or delayed
  useEffect(() => {
    if (!sessionId || !isDebateRunning || typeof window === 'undefined' || typeof fetch !== 'function') {
      return undefined;
    }
    const timer = window.setInterval(async () => {
      if (Date.now() - lastSseAtRef.current < 2200) return;
      try {
        const snap = await callDebateRpc({
          action: 'debate-snapshot',
          sessionId,
          debateId: activeDebate?.id || '',
        }, betterSidebar);
        if (!mountedRef.current) return;
        if (snap.activeDebate) setActiveDebate(snap.activeDebate);
        if (snap.recentDebates) setRecentDebates(snap.recentDebates);
      } catch {
        // Ignore transient poll error.
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [sessionId, isDebateRunning, activeDebate?.id, betterSidebar]);

  // Countdown clock & auto-fold older patrol rounds (reusing foldedMsgIds)
  useEffect(() => {
    if (!activeDebate?.patrol?.enabled || !activeDebate?.patrol?.nextRunAt || typeof window === 'undefined') {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeDebate?.patrol?.enabled, activeDebate?.patrol?.nextRunAt]);

  const latestPatrolRound = useMemo(() => {
    let maxR = activeDebate?.patrol?.runCount || 0;
    for (const m of activeDebate?.messages || []) {
      if (m.patrolRound > maxR) maxR = m.patrolRound;
    }
    return maxR;
  }, [activeDebate?.patrol?.runCount, activeDebate?.messages]);

  useEffect(() => {
    if (latestPatrolRound <= 1) return;
    setFoldedMsgIds((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const m of activeDebate?.messages || []) {
        if (
          m.roleId !== 'system'
          && m.roleId !== 'user'
          && m.patrolRound
          && m.patrolRound < latestPatrolRound
          && prev[m.id] === undefined
        ) {
          next[m.id] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeDebate?.id, latestPatrolRound, activeDebate?.messages]);

  // Smooth auto-scroll when near bottom of chat feed
  const streamingCount = Object.keys(streamingMap).length;
  const messageCount = activeDebate?.messages?.length || 0;
  useEffect(() => {
    const el = chatFeedRef.current;
    if (!el || chatCollapsed) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 140) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messageCount, streamingCount, activeDebate?.synthesis, chatCollapsed]);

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

  const allModelOptions = useMemo(() => {
    const seen = new Set();
    const groups = [];
    for (const p of catalog.providers || []) {
      const items = [];
      for (const m of p.models || []) {
        const key = encodeRouteValue({ provider: p.provider, model: m.id });
        if (!key || seen.has(key)) continue;
        seen.add(key);
        items.push({ value: key, label: `${p.label || p.provider} / ${m.name || m.id}` });
      }
      if (items.length > 0) {
        groups.push({ label: p.label || p.provider, items });
      }
    }

    const recentItems = [];
    for (const r of catalog.recentRoutes || []) {
      const key = encodeRouteValue(r);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      recentItems.push({ value: key, label: `${r.provider} / ${r.model}` });
    }
    if (recentItems.length > 0) {
      groups.push({ label: t('recentSessionModels'), items: recentItems });
    }
    return groups;
  }, [catalog, t]);

  const participantById = useMemo(() => {
    const map = new Map();
    for (const p of activeDebate?.participants || []) {
      map.set(p.id, p);
    }
    return map;
  }, [activeDebate?.participants]);

  const handleTemplateChange = (nextTplId) => {
    setTemplateId(nextTplId);
    setShowAllRoles(false);
    const tpl = templates.find(item => item.id === nextTplId);
    if (tpl?.participantIds) {
      setSelectedRoleIds(tpl.participantIds);
    }
    if (tpl?.defaultMaxTurns) {
      setSetupMaxTurns(tpl.defaultMaxTurns);
    }
  };

  const toggleParticipantRole = (roleId) => {
    setSelectedRoleIds((prev) => (
      prev.includes(roleId)
        ? (prev.length > 2 ? prev.filter(id => id !== roleId) : prev)
        : [...prev, roleId]
    ));
  };

  const updateTaskRow = (idx, patch) => {
    setTaskRows(prev => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const addTaskRow = () => {
    setTaskRows((prev) => {
      if (prev.length >= 6) return prev;
      return [...prev, { id: `task_${Date.now()}_${prev.length + 1}`, task: '', showModel: false, route: '' }];
    });
  };

  const removeTaskRow = (idx) => {
    setTaskRows(prev => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  };

  const handleSwitchSetupMode = (nextMode) => {
    setSetupMode(nextMode);
    const autoDefaults = new Set([...DEFAULT_PATROL_TASKS, ...DEFAULT_BOT_TASKS]);
    if (nextMode === 'patrol' || nextMode === 'bot') {
      const seed = nextMode === 'bot' ? DEFAULT_BOT_TASKS : DEFAULT_PATROL_TASKS;
      setTaskRows((prev) => {
        const firstCustom = prev.find(r => (r.task.trim() && !autoDefaults.has(r.task.trim())) || r.route);
        return firstCustom ? [firstCustom] : createInitialTaskRows(seed);
      });
    } else if (nextMode === 'tasks') {
      setTaskRows((prev) => {
        const isUnchangedAutoDefault = prev.length === 1 && autoDefaults.has(prev[0].task.trim()) && !prev[0].route;
        if (isUnchangedAutoDefault) return createInitialTaskRows();
        return prev.length < 2
          ? [...prev, { id: `task_${Date.now()}_2`, task: '', showModel: false, route: '' }]
          : prev;
      });
    }
  };

  const isSingleAutoSetup = setupMode === 'patrol' || setupMode === 'bot';
  const visibleTaskRows = isSingleAutoSetup ? taskRows.slice(0, 1) : taskRows;
  const validTaskRows = visibleTaskRows.filter(r => r.task.trim().length > 0);
  const isTaskBasedSetup = setupMode === 'tasks' || isSingleAutoSetup;
  const availableGroupChats = useMemo(
    () => recentDebates.filter(d => !d.isPatrol),
    [recentDebates],
  );
  const canStartSetup = isTaskBasedSetup
    ? validTaskRows.length > 0
    : topicInput.trim().length > 0;

  const handleStartDebate = async () => {
    if (!sessionId || !canStartSetup || busy) return;
    setBusy(true);
    setBanner(null);
    setStreamingMap({});
    setActivityMap({});
    try {
      const patrolBlock = setupMode === 'patrol'
        ? {
          patrol: {
            enabled: true,
            trigger: 'timer',
            intervalMinutes: patrolIntervalMin,
            maxRuns: patrolMaxRuns,
          },
          runImmediately: patrolRunNow,
        }
        : setupMode === 'bot'
          ? {
            patrol: {
              enabled: true,
              trigger: 'turn_end',
              targetChannel: botTargetChannel,
              targetDebateId: botTargetChannel === 'main' ? '' : botTargetDebateId,
              maxRuns: botMaxRuns,
            },
            runImmediately: botRunNow,
          }
          : {};

      const payload = isTaskBasedSetup
        ? {
          action: 'debate-start',
          sessionId,
          mode: 'tasks',
          topic: isSingleAutoSetup ? '' : sharedGoalInput.trim(),
          maxTurns: isSingleAutoSetup ? 1 : setupMaxTurns,
          agentTasks: validTaskRows.map((row, idx) => ({
            name: setupMode === 'bot'
              ? t('botAgentName')
              : setupMode === 'patrol'
                ? t('patrolAgentName')
                : t('agentLabel').replace('{num}', String(idx + 1)),
            avatar: setupMode === 'bot' ? 'Bot' : setupMode === 'patrol' ? '巡' : `A${idx + 1}`,
            task: row.task.trim(),
            route: decodeRouteValue(row.route),
          })),
          ...patrolBlock,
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
      setActiveDebate(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      setSetupOpen(false);
      setGroupDrawerOpen(false);
      setChatCollapsed(false);
      if (isTaskBasedSetup) {
        const resetSeed = setupMode === 'bot'
          ? DEFAULT_BOT_TASKS
          : setupMode === 'patrol'
            ? DEFAULT_PATROL_TASKS
            : ['', ''];
        setTaskRows(createInitialTaskRows(resetSeed));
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

  const handleContinueDebate = async (extra = continueSteps, isPatrolTick = false) => {
    if (!activeDebate?.id || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-continue',
        sessionId,
        debateId: activeDebate.id,
        extraTurns: extra,
        isPatrolTick,
      }, betterSidebar);
      if (data.activeDebate) setActiveDebate(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      setChatCollapsed(false);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handlePatchPatrol = async (patrolPatch) => {
    if (!activeDebate?.id || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-control',
        sessionId,
        debateId: activeDebate.id,
        op: 'patrol',
        patrol: patrolPatch,
      }, betterSidebar);
      if (data.activeDebate) setActiveDebate(data.activeDebate);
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
      setConfirmDeleteId('');
      setActiveDebate(data.activeDebate || null);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (!data.activeDebate) {
        setSetupOpen(false);
      }
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleDebateControl = async (op) => {
    if (!activeDebate?.id || busy) return;
    setBusy(true);
    try {
      const data = await callDebateRpc({
        action: 'debate-control',
        sessionId,
        debateId: activeDebate.id,
        op,
      }, betterSidebar);
      if (data.activeDebate) setActiveDebate(data.activeDebate);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleInterject = async () => {
    if (!activeDebate?.id || !interjectInput.trim() || busy) return;
    const text = interjectInput.trim();
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-interject',
        sessionId,
        debateId: activeDebate.id,
        text,
      }, betterSidebar);
      setInterjectInput('');
      setChatCollapsed(false);
      if (data.activeDebate) setActiveDebate(data.activeDebate);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleHandoff = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-handoff',
        sessionId,
        debateId: activeDebate?.id || '',
      }, betterSidebar);
      setBanner({
        error: false,
        text: data.delivered
          ? '已将群聊结论发送至主对话。'
          : '未能投递至主对话（请确认当前会话可用后重试）。',
      });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSupervise = async () => {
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
  };

  const handleSaveContract = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const contractPayload = {
        objective: contractDraft.objective,
        allowedPaths: contractDraft.allowedPaths,
        falsificationRule: contractDraft.falsificationRule,
        ...(contractDraft.immutablePaths.trim() ? { immutablePaths: contractDraft.immutablePaths } : {}),
        ...(contractDraft.lockedInvariants.trim() ? { lockedInvariants: contractDraft.lockedInvariants } : {}),
        active: superviseState.active,
      };
      const data = await callDebateRpc({
        action: 'contract-save',
        sessionId,
        contract: contractPayload,
      }, betterSidebar);
      if (data.activeContract) syncContractForm(data.activeContract);
      setBanner({ error: false, text: '监督契约已保存至 .agents/debate/contracts/active-contract.md' });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleAuditNow = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({ action: 'supervise-audit-now', sessionId }, betterSidebar);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries);
      setBanner({ error: false, text: `已完成实时巡检：${data.audit?.verdict || 'PASS'}` });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleReopenEmpirical = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-reopen-empirical',
        sessionId,
        debateId: activeDebate?.id || '',
        userNote: reopenNote.trim(),
      }, betterSidebar);
      setReopenNote('');
      setActiveDebate(data.activeDebate);
      setSubTab('debate');
      setSetupOpen(false);
      setChatCollapsed(false);
      setBanner({ error: false, text: '已携带最新 Git Diff、巡检记录与运行日志回群继续讨论。' });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBindings = async () => {
    if (busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'bindings-save',
        sessionId,
        roleBindings: draftBindings,
        supervisorDefaults: draftSupDefaults,
      }, betterSidebar);
      if (data.settings) setSettings(data.settings);
      if (data.roles) setRoles(data.roles);
      setBanner({ error: false, text: '角色模型绑定表与督导偏好已保存至全局配置。' });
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

  const toggleMsgFold = (msgId) => {
    setFoldedMsgIds(prev => ({ ...prev, [msgId]: !prev[msgId] }));
  };

  const appendMentionToComposer = (roleId) => {
    setInterjectInput((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${roleId} `;
    });
    composerInputRef.current?.focus?.();
  };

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

  const showSetupView = subTab === 'debate' && (!activeDebate || setupOpen);
  const showChatRoom = subTab === 'debate' && Boolean(activeDebate) && !setupOpen;
  const isPatrolChat = Boolean(activeDebate?.patrol);
  const isBotChat = activeDebate?.patrol?.trigger === 'turn_end';

  const phaseLabel = activeDebate
    ? isPatrolChat
      ? isDebateRunning
        ? t(isBotChat ? 'phaseBotRunning' : 'phasePatrolRunning')
        : activeDebate.phase === 'aborted'
          ? t('phaseAborted')
          : activeDebate.phase === 'error'
            ? t('phaseError')
            : t(isBotChat ? 'phaseBotIdle' : 'phasePatrolIdle')
      : activeDebate.phase === 'blind_round'
        ? t('phaseBlind')
        : activeDebate.phase === 'free_debate'
          ? t('phaseFree')
          : activeDebate.phase === 'synthesizing'
            ? t('phaseSynth')
            : activeDebate.phase === 'paused'
              ? t('phasePaused')
              : activeDebate.phase === 'completed'
                ? t('phaseCompleted')
                : activeDebate.phase === 'aborted'
                  ? t('phaseAborted')
                  : t('phaseError')
    : '';

  const streamingEntries = Object.values(streamingMap).filter(
    s => !activeDebate || s.debateId === activeDebate.id,
  );
  const activityEntries = Object.values(activityMap).filter(
    a => a.detail && (!activeDebate || a.debateId === activeDebate.id) && !streamingMap[a.roleId],
  );

  return (
    <div className="dad-panel" data-plugin={PLUGIN_ID}>
      {/* Top Sub-Tab & Group Management Bar */}
      <div className="dad-topbar">
        <div className="dad-tabs" role="tablist">
          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'debate')}
            onClick={() => setSubTab('debate')}
          >
            {isDebateRunning && <span className="dad-dot" data-verdict="PASS" />}
            <span>{t('subTabDebate')}</span>
          </button>
          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'supervise')}
            onClick={() => setSubTab('supervise')}
          >
            {superviseState.active && <span className="dad-dot" data-verdict={activeVerdict} />}
            <span>{t('subTabSupervise')}</span>
          </button>
          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'bindings')}
            onClick={() => setSubTab('bindings')}
          >
            {t('subTabBindings')}
          </button>
        </div>

        <div className="dad-top-actions">
          {subTab === 'debate' ? (
            <>
              <button
                type="button"
                className="dad-btn"
                data-active={String(groupDrawerOpen)}
                onClick={() => setGroupDrawerOpen(v => !v)}
              >
                {t('groupManageBtn').replace('{count}', String(recentDebates.length))}
              </button>
              {activeDebate && (
                <button
                  type="button"
                  className={`dad-btn ${setupOpen ? '' : 'dad-btn-primary'}`}
                  onClick={() => {
                    setSetupOpen(v => !v);
                    setGroupDrawerOpen(false);
                  }}
                >
                  {setupOpen ? t('backToChatBtn') : t('newGroupBtn')}
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="dad-btn"
              disabled={busy}
              onClick={() => { void loadOverview(); }}
            >
              {t('refresh')}
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Group Chat Management Drawer (Switch & Delete Groups) */}
      {subTab === 'debate' && groupDrawerOpen && (
        <div className="dad-drawer">
          <div className="dad-space-between">
            <span className="dad-label">
              {t('groupDrawerTitle').replace('{count}', String(recentDebates.length))}
            </span>
            <button
              type="button"
              className="dad-btn dad-btn-xs"
              disabled={busy}
              onClick={() => { void loadOverview(); }}
            >
              {t('refresh')}
            </button>
          </div>
          {recentDebates.length === 0 ? (
            <div className="dad-subtle">{t('groupEmpty')}</div>
          ) : (
            recentDebates.map((item) => {
              const isCurrent = activeDebate?.id === item.id;
              const isItemRunning = ['blind_round', 'free_debate', 'synthesizing'].includes(item.phase);
              const askingConfirm = confirmDeleteId === item.id;
              return (
                <div
                  key={item.id}
                  className="dad-group-item"
                  data-current={String(isCurrent)}
                >
                  <button
                    type="button"
                    className="dad-group-select"
                    onClick={() => {
                      setGroupDrawerOpen(false);
                      void loadOverview(item.id);
                    }}
                  >
                    <div className="dad-row" style={{ gap: 5 }}>
                      {(isItemRunning || item.patrolEnabled) && <span className="dad-dot" data-verdict="PASS" />}
                      <span className="dad-group-title">{item.topic}</span>
                      {!item.isPatrol && item.membersCount > 0 && (
                        <span className="dad-subtle">({item.membersCount})</span>
                      )}
                    </div>
                    <div className="dad-subtle">
                      {item.isBot
                        ? t('botProgress')
                          .replace('{current}', String(item.patrolRunCount ?? 0))
                          .replace('{max}', String(item.patrolMaxRuns || 10))
                        : item.isPatrol
                          ? t('patrolProgress')
                            .replace('{current}', String(item.patrolRunCount ?? 0))
                            .replace('{max}', String(item.patrolMaxRuns || 12))
                          : t('stepsProgress')
                            .replace('{current}', String(item.turnCount ?? 0))
                            .replace('{max}', String(item.maxTurns ?? 6))}
                      {typeof item.messageCount === 'number' ? ` · ${item.messageCount} 条消息` : ''}
                      {item.updatedAt ? ` · ${formatShortTime(item.updatedAt)}` : ''}
                    </div>
                  </button>

                  <div className="dad-row" style={{ gap: 4, flex: 'none' }}>
                    {askingConfirm ? (
                      <>
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs dad-btn-danger"
                          disabled={busy}
                          onClick={() => { void handleDeleteDebate(item.id); }}
                        >
                          {t('confirmDeleteBtn')}
                        </button>
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          onClick={() => setConfirmDeleteId('')}
                        >
                          {t('cancelBtn')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="dad-btn dad-btn-xs dad-btn-ghost"
                        onClick={() => setConfirmDeleteId(item.id)}
                      >
                        {t('deleteGroupBtn')}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {banner && (
        <div className="dad-banner" data-error={String(Boolean(banner.error))} role="status">
          {banner.text}
        </div>
      )}

      {/* ==================== SUB-TAB 1A: WECHAT/QQ LIVE GROUP CHAT ROOM ==================== */}
      {showChatRoom && activeDebate && (
        <div className="dad-chat-shell">
          {/* Compact 2-Row Group Header */}
          <div className="dad-im-header">
            <div className="dad-space-between" style={{ flexWrap: 'nowrap' }}>
              <div className="dad-im-title-wrap">
                <span className="dad-im-title" title={activeDebate.topic}>
                  {activeDebate.topic}
                </span>
                {!isPatrolChat && (
                  <>
                    <span className="dad-subtle">
                      ({(activeDebate.participants?.length || 0) + 1})
                    </span>
                    <span className="dad-pill">
                      {t('stepsProgress')
                        .replace('{current}', String(activeDebate.turnCount ?? 0))
                        .replace('{max}', String(activeDebate.maxTurns ?? 6))}
                    </span>
                  </>
                )}
              </div>

              <div className="dad-row" style={{ gap: 4, flex: 'none' }}>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs"
                  onClick={() => setChatCollapsed(v => !v)}
                >
                  {chatCollapsed ? t('expandChatBtn') : t('collapseChatBtn')}
                </button>
                {betterSidebar?.openFile && (
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs"
                    onClick={() => openWorkspaceFile(`.agents/debate/debates/${activeDebate.id}.md`)}
                  >
                    {t('openMinutesBtn')}
                  </button>
                )}
                {confirmDeleteId === activeDebate.id ? (
                  <>
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs dad-btn-danger"
                      disabled={busy}
                      onClick={() => { void handleDeleteDebate(activeDebate.id); }}
                    >
                      {t('confirmShortBtn')}
                    </button>
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs"
                      onClick={() => setConfirmDeleteId('')}
                    >
                      {t('cancelBtn')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs dad-btn-danger"
                    onClick={() => setConfirmDeleteId(activeDebate.id)}
                  >
                    {t('deleteGroupBtn')}
                  </button>
                )}
              </div>
            </div>

            <div className="dad-space-between">
              <div className="dad-row" style={{ gap: 5 }}>
                {(isDebateRunning || activeDebate.patrol?.enabled) && <span className="dad-dot" data-verdict="PASS" />}
                <span className="dad-meta">
                  {activeDebate.patrol?.enabled && !isDebateRunning
                    ? (isBotChat
                      ? t('botListeningBadge')
                        .replace('{count}', String(activeDebate.patrol.runCount ?? 0))
                        .replace('{max}', String(activeDebate.patrol.maxRuns ?? 10))
                      : t('patrolActiveBadge')
                        .replace('{next}', formatCountdown(activeDebate.patrol.nextRunAt, nowMs))
                        .replace('{count}', String(activeDebate.patrol.runCount ?? 0))
                        .replace('{max}', String(activeDebate.patrol.maxRuns ?? 12)))
                    : phaseLabel}
                </span>
              </div>

              <div className="dad-row" style={{ gap: 5 }}>
                {isPatrolChat ? (
                  <>
                    {isBotChat && (
                      <select
                        className="dad-select"
                        style={{ width: 'auto', padding: '1px 6px', fontSize: 11 }}
                        value={activeDebate.patrol?.targetChannel || 'main'}
                        disabled={busy}
                        onChange={(e) => {
                          void handlePatchPatrol({ targetChannel: e.target.value });
                        }}
                        aria-label={t('botTargetLabel')}
                      >
                        <option value="main">{t('botTargetMain')}</option>
                        <option value="group">{t('botTargetGroup')}</option>
                        <option value="auto">{t('botTargetAuto')}</option>
                      </select>
                    )}
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs"
                      disabled={busy || isDebateRunning}
                      onClick={() => { void handleContinueDebate(1, true); }}
                    >
                      {t(isBotChat ? 'botNowBtn' : 'patrolNowBtn')}
                    </button>
                    {activeDebate.patrol.enabled ? (
                      <button
                        type="button"
                        className="dad-btn dad-btn-xs"
                        disabled={busy}
                        onClick={() => { void handlePatchPatrol({ enabled: false }); }}
                      >
                        {t(isBotChat ? 'botPauseBtn' : 'patrolPauseBtn')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="dad-btn dad-btn-xs dad-btn-primary"
                        disabled={busy}
                        onClick={() => {
                          void handlePatchPatrol({
                            enabled: true,
                            trigger: isBotChat ? 'turn_end' : 'timer',
                            intervalMinutes: activeDebate.patrol?.intervalMinutes || patrolIntervalMin,
                            maxRuns: activeDebate.patrol?.maxRuns || (isBotChat ? botMaxRuns : patrolMaxRuns),
                          });
                        }}
                      >
                        {isBotChat
                          ? t('botEnableBtn')
                          : t('patrolEnableBtn').replace(
                            '{min}',
                            String(activeDebate.patrol?.intervalMinutes || patrolIntervalMin),
                          )}
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    {isDebateRunning && (
                      <>
                        {activeDebate.phase === 'paused' ? (
                          <button
                            type="button"
                            className="dad-btn dad-btn-xs dad-btn-primary"
                            disabled={busy}
                            onClick={() => { void handleDebateControl('resume'); }}
                          >
                            {t('resumeBtn')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="dad-btn dad-btn-xs"
                            disabled={busy}
                            onClick={() => { void handleDebateControl('pause'); }}
                          >
                            {t('pauseBtn')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          disabled={busy}
                          onClick={() => { void handleDebateControl('converge'); }}
                        >
                          {t('convergeBtn')}
                        </button>
                      </>
                    )}

                    {/* Anytime Turn-Step Stepper & Continue / Extend Control */}
                    <div className="dad-stepper-group">
                      <button
                        type="button"
                        className="dad-step-op"
                        onClick={() => setContinueSteps(s => Math.max(1, s - 1))}
                        aria-label="decrease steps"
                      >
                        −
                      </button>
                      <span className="dad-step-val">
                        +{continueSteps}{t('stepsUnit')}
                      </span>
                      <button
                        type="button"
                        className="dad-step-op"
                        onClick={() => setContinueSteps(s => Math.min(20, s + 1))}
                        aria-label="increase steps"
                      >
                        +
                      </button>
                    </div>
                    <button
                      type="button"
                      className={`dad-btn dad-btn-xs ${isDebateRunning ? '' : 'dad-btn-primary'}`}
                      disabled={busy}
                      onClick={() => { void handleContinueDebate(continueSteps); }}
                    >
                      {isDebateRunning ? t('extendStepsBtn') : t('continueChatBtn')}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* WeChat / QQ Message Bubble Timeline */}
          <div className="dad-chat-feed" ref={chatFeedRef}>
            {chatCollapsed ? (
              <div className="dad-collapsed-box">
                <span>
                  {t('collapsedNotice').replace(
                    '{count}',
                    String((activeDebate.messages || []).filter(m => m.roleId !== 'system').length),
                  )}
                </span>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs dad-btn-primary"
                  onClick={() => setChatCollapsed(false)}
                >
                  {t('expandChatBtn')}
                </button>
              </div>
            ) : (
              <>
                <div className="dad-sys-tip">
                  {isBotChat
                    ? t('sysBotCreated').replace('{goal}', activeDebate.participants?.[0]?.task || activeDebate.topic)
                    : isPatrolChat
                      ? t('sysPatrolCreated').replace('{goal}', activeDebate.participants?.[0]?.task || activeDebate.topic)
                      : t('sysGroupCreated').replace('{count}', String(activeDebate.participants?.length || 0))}
                </div>

                {(activeDebate.messages || []).map((msg) => {
                  if (msg.roleId === 'system') {
                    return (
                      <div key={msg.id} className="dad-sys-tip">
                        <span>{msg.text}</span>
                        {msg.linkedDebateId && (
                          <button
                            type="button"
                            className="dad-pill dad-pill-link"
                            style={{ marginLeft: 6 }}
                            onClick={() => { void loadOverview(msg.linkedDebateId); }}
                          >
                            {t('viewGroupChatBtn')}
                          </button>
                        )}
                      </div>
                    );
                  }

                  if (msg.roleId === 'user') {
                    return (
                      <div key={msg.id} className="dad-msg-row-self">
                        <div className="dad-msg-main-self">
                          <div className="dad-msg-header">
                            {msg.createdAt && (
                              <span className="dad-subtle dad-code">{formatShortTime(msg.createdAt)}</span>
                            )}
                            <strong>{msg.roleName || '我'}</strong>
                          </div>
                          <div className="dad-bubble-self">
                            <div className="dad-msg-text">{msg.text}</div>
                          </div>
                        </div>
                        <span className="dad-avatar dad-avatar-self">{msg.roleAvatar || '我'}</span>
                      </div>
                    );
                  }

                  const participant = participantById.get(msg.roleId);
                  const avatarText = msg.roleAvatar
                    || participant?.avatar
                    || String(msg.roleName || msg.roleId || 'A').slice(0, 2);
                  const roleTag = isPatrolChat
                    ? ''
                    : participant?.task
                      ? participant.task
                      : msg.isBlindOpening
                        ? t('blindBadge')
                        : msg.roleId === 'skeptic'
                          ? t('skepticTag')
                          : '';
                  const isFolded = Boolean(foldedMsgIds[msg.id]);

                  return (
                    <div key={msg.id} className="dad-msg-row">
                      <span className="dad-avatar" title={`@${msg.roleId}`}>
                        {avatarText}
                      </span>
                      <div className="dad-msg-main">
                        <div className="dad-msg-header">
                          <strong>{msg.roleName || msg.roleId}</strong>
                          {roleTag && (
                            <span className="dad-role-tag" title={roleTag}>
                              {roleTag}
                            </span>
                          )}
                          {msg.mentionHop > 0 && (
                            <span className="dad-role-tag">
                              {t('hopBadge')} {msg.mentionHop}/2
                            </span>
                          )}
                          {msg.createdAt && (
                            <span className="dad-subtle dad-code">{formatShortTime(msg.createdAt)}</span>
                          )}
                          <button
                            type="button"
                            className="dad-btn dad-btn-ghost"
                            onClick={() => toggleMsgFold(msg.id)}
                          >
                            {isFolded ? t('unfoldMsgBtn') : t('foldMsgBtn')}
                          </button>
                        </div>

                        <div className="dad-bubble-peer">
                          {msg.moderatorNote && !isFolded && (
                            <div className="dad-subtle">{t('moderatorPrefix')}{msg.moderatorNote}</div>
                          )}

                          {isFolded ? (
                            <div className="dad-msg-folded">{msg.text}</div>
                          ) : (
                            <div className="dad-msg-text">{msg.text}</div>
                          )}

                          {!isFolded && ((msg.verifiedCitations?.length > 0) || (msg.unverifiedClaims?.length > 0)) && (
                            <div className="dad-row" style={{ marginTop: 2 }}>
                              {(msg.verifiedCitations || []).map((vc, i) => (
                                <button
                                  key={`${vc.ref}-${i}`}
                                  type="button"
                                  className="dad-pill dad-pill-link"
                                  onClick={() => openWorkspaceFile(vc.path)}
                                  title={t('verifiedBadge')}
                                >
                                  {vc.ref}
                                </button>
                              ))}
                              {(msg.unverifiedClaims || []).map((uc, i) => (
                                <span key={`${uc.ref}-${i}`} className="dad-pill" data-tone="warn">
                                  {t('unverifiedBadge')}: {uc.ref}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* Concurrent Live Streaming Bubbles */}
                {streamingEntries.map((stream) => {
                  const participant = participantById.get(stream.roleId);
                  const avatarText = stream.roleAvatar
                    || participant?.avatar
                    || String(stream.roleName || stream.roleId || 'A').slice(0, 2);
                  return (
                    <div key={stream.tempMessageId || stream.roleId} className="dad-msg-row">
                      <span className="dad-avatar">{avatarText}</span>
                      <div className="dad-msg-main">
                        <div className="dad-msg-header">
                          <strong>{stream.roleName}</strong>
                          <span className="dad-role-tag">{t('speakingSuffix')}</span>
                        </div>
                        <div className="dad-bubble-peer" data-streaming="true">
                          <div className="dad-msg-text">{stream.text}</div>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* Live Read-Only Evidence / Coordinator Activity Pills */}
                {activityEntries.map(act => (
                  <div key={act.roleId} className="dad-sys-tip">
                    {act.roleName} {act.detail}
                  </div>
                ))}
              </>
            )}

            {/* [群小结] Concise Group Summary Card + Direct Send to Main Session */}
            {!isPatrolChat && activeDebate.synthesis && (
              <div className="dad-summary-card">
                <div className="dad-label">{t('consensusTitle')}</div>
                <div className="dad-msg-text">{activeDebate.synthesis.recommendedDirection}</div>

                {(activeDebate.synthesis.preservedDissent?.length > 0) && (
                  <div className="dad-subbox">
                    <div className="dad-label">{t('dissentTitle')}</div>
                    {activeDebate.synthesis.preservedDissent.map((item, idx) => (
                      <div key={idx} className="dad-msg-text">- {item}</div>
                    ))}
                  </div>
                )}

                <div className="dad-row">
                  <button
                    type="button"
                    className="dad-btn dad-btn-primary"
                    disabled={busy}
                    onClick={() => { void handleHandoff(); }}
                  >
                    {t('handoffBtn')}
                  </button>
                  {!isDebateRunning && (
                    <button
                      type="button"
                      className="dad-btn"
                      disabled={busy}
                      onClick={() => { void handleContinueDebate(continueSteps); }}
                    >
                      {t('continueMoreBtn').replace('{steps}', String(continueSteps))}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Bottom Pinned @Agent Chat Composer (Live Interjection + Post-Completion Resume) */}
          <div className="dad-chat-composer">
            {(activeDebate.participants?.length > 1) && (
              <div className="dad-mention-bar">
                {activeDebate.participants.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className="dad-pill dad-pill-link"
                    onClick={() => appendMentionToComposer(p.id)}
                    title={p.task || p.description || p.name}
                  >
                    @{p.id} {p.name}
                  </button>
                ))}
              </div>
            )}
            <div className="dad-composer-row">
              <input
                ref={composerInputRef}
                type="text"
                className="dad-input"
                style={{ flex: 1 }}
                placeholder={
                  isBotChat
                    ? t('botInterjectPlaceholder')
                    : isPatrolChat
                      ? t('patrolInterjectPlaceholder')
                      : t('interjectPlaceholder')
                }
                value={interjectInput}
                onChange={e => setInterjectInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleInterject();
                  }
                }}
              />
              <button
                type="button"
                className="dad-btn dad-btn-primary"
                disabled={busy || !interjectInput.trim()}
                onClick={() => { void handleInterject(); }}
              >
                {t('sendInterjectBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== SCROLLABLE BODY (SETUP / SUPERVISE / BINDINGS) ==================== */}
      {!showChatRoom && (
        <div className="dad-body">
          {/* SUB-TAB 1B: NEW GROUP CHAT SETUP (IDENTITY-FREE TASK SPLIT DEFAULT) */}
          {showSetupView && (
            <div className="dad-card">
              <div className="dad-space-between">
                <div className="dad-seg" role="tablist">
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'tasks')}
                    onClick={() => handleSwitchSetupMode('tasks')}
                  >
                    {t('modeTasks')}
                  </button>
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'template')}
                    onClick={() => handleSwitchSetupMode('template')}
                  >
                    {t('modeTemplate')}
                  </button>
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'patrol')}
                    onClick={() => handleSwitchSetupMode('patrol')}
                  >
                    {t('modePatrol')}
                  </button>
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'bot')}
                    onClick={() => handleSwitchSetupMode('bot')}
                  >
                    {t('modeBot')}
                  </button>
                </div>

                {activeDebate && (
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs"
                    onClick={() => setSetupOpen(false)}
                  >
                    {t('backToChatBtn')}
                  </button>
                )}
              </div>

              {isTaskBasedSetup ? (
                <>
                  <div className="dad-meta">
                    {setupMode === 'bot'
                      ? t('modeBotHint')
                      : setupMode === 'patrol'
                        ? t('modePatrolHint')
                        : t('modeTasksHint')}
                  </div>

                  {visibleTaskRows.map((row, idx) => (
                    <div key={row.id} className="dad-task-row">
                      <div className="dad-task-main">
                        <span className="dad-avatar">
                          {setupMode === 'bot' ? 'Bot' : setupMode === 'patrol' ? '巡' : `A${idx + 1}`}
                        </span>
                        <input
                          type="text"
                          className="dad-input"
                          style={{ flex: 1 }}
                          placeholder={
                            setupMode === 'bot'
                              ? t('botGoalPlaceholder')
                              : setupMode === 'patrol'
                                ? t('patrolGoalPlaceholder')
                                : t('agentTaskPlaceholder').replace('{num}', String(idx + 1))
                          }
                          value={row.task}
                          onChange={e => updateTaskRow(idx, { task: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && canStartSetup && !busy) {
                              e.preventDefault();
                              void handleStartDebate();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          data-active={String(Boolean(row.route || row.showModel))}
                          onClick={() => updateTaskRow(idx, { showModel: !row.showModel })}
                        >
                          {t('agentModelBtn')}
                        </button>
                        {!isSingleAutoSetup && taskRows.length > 1 && (
                          <button
                            type="button"
                            className="dad-btn dad-btn-xs dad-btn-ghost"
                            onClick={() => removeTaskRow(idx)}
                            aria-label="remove agent"
                          >
                            ×
                          </button>
                        )}
                      </div>

                      {row.showModel && (
                        <select
                          className="dad-select"
                          value={row.route}
                          onChange={e => updateTaskRow(idx, { route: e.target.value })}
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

                  {!isSingleAutoSetup && taskRows.length < 6 && (
                    <button
                      type="button"
                      className="dad-btn"
                      onClick={addTaskRow}
                    >
                      {t('addAgentBtn')}
                    </button>
                  )}

                  {!isSingleAutoSetup && (
                    <input
                      type="text"
                      className="dad-input"
                      placeholder={t('sharedGoalPlaceholder')}
                      value={sharedGoalInput}
                      onChange={e => setSharedGoalInput(e.target.value)}
                    />
                  )}

                  {setupMode === 'patrol' && (
                    <div className="dad-subbox">
                      <div className="dad-space-between">
                        <span className="dad-meta">{t('patrolIntervalLabel')}</span>
                        <div className="dad-row" style={{ gap: 4 }}>
                          {[3, 5, 15, 30].map(preset => (
                            <button
                              key={preset}
                              type="button"
                              className="dad-role-chip"
                              data-selected={String(patrolIntervalMin === preset)}
                              onClick={() => setPatrolIntervalMin(preset)}
                            >
                              {preset}{t('minutesUnit')}
                            </button>
                          ))}
                          <div className="dad-stepper-group">
                            <button
                              type="button"
                              className="dad-step-op"
                              onClick={() => setPatrolIntervalMin(m => Math.max(1, m - 1))}
                            >
                              −
                            </button>
                            <span className="dad-step-val">{patrolIntervalMin}{t('minutesUnit')}</span>
                            <button
                              type="button"
                              className="dad-step-op"
                              onClick={() => setPatrolIntervalMin(m => Math.min(180, m + 1))}
                            >
                              +
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="dad-space-between">
                        <span className="dad-meta">{t('patrolMaxRunsLabel')}</span>
                        <div className="dad-stepper-group">
                          <button
                            type="button"
                            className="dad-step-op"
                            onClick={() => setPatrolMaxRuns(n => Math.max(1, n - 1))}
                          >
                            −
                          </button>
                          <span className="dad-step-val">{patrolMaxRuns}{t('runsUnit')}</span>
                          <button
                            type="button"
                            className="dad-step-op"
                            onClick={() => setPatrolMaxRuns(n => Math.min(50, n + 1))}
                          >
                            +
                          </button>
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
                  )}

                  {setupMode === 'bot' && (
                    <div className="dad-subbox">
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
                        <>
                          <span className="dad-meta">{t('botGroupSelectLabel')}</span>
                          <select
                            className="dad-select"
                            value={botTargetDebateId}
                            onChange={e => setBotTargetDebateId(e.target.value)}
                          >
                            <option value="">{t('botGroupAutoOption')}</option>
                            {availableGroupChats.map(g => (
                              <option key={g.id} value={g.id}>{g.topic}</option>
                            ))}
                          </select>
                        </>
                      )}

                      <div className="dad-space-between">
                        <span className="dad-meta">{t('botMaxRunsLabel')}</span>
                        <div className="dad-stepper-group">
                          <button
                            type="button"
                            className="dad-step-op"
                            onClick={() => setBotMaxRuns(n => Math.max(1, n - 1))}
                          >
                            −
                          </button>
                          <span className="dad-step-val">{botMaxRuns}{t('runsUnit')}</span>
                          <button
                            type="button"
                            className="dad-step-op"
                            onClick={() => setBotMaxRuns(n => Math.min(50, n + 1))}
                          >
                            +
                          </button>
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
                </>
              ) : (
                <>
                  <span className="dad-label">{t('templateLabel')}</span>
                  <select
                    className="dad-select"
                    value={templateId}
                    onChange={e => handleTemplateChange(e.target.value)}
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
                          onClick={() => toggleParticipantRole(r.id)}
                          title={`${r.description}${pinned ? ` [${pinned.provider}/${pinned.model}]` : ''}`}
                        >
                          <span>{r.name}</span>
                          {r.isSkeptic && <span className="dad-subtle">({t('skepticTag')})</span>}
                          {pinned && <span className="dad-subtle">· {pinned.model}</span>}
                        </button>
                      );
                    })}
                    {foldedCount > 0 && (
                      <button
                        type="button"
                        className="dad-btn dad-btn-ghost"
                        onClick={() => setShowAllRoles(v => !v)}
                      >
                        {showAllRoles
                          ? t('lessRolesBtn')
                          : t('moreRolesBtn').replace('{count}', String(foldedCount))}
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

              {!isSingleAutoSetup && (
                <div className="dad-space-between">
                  <span className="dad-meta">{t('maxTurnsLabel')}</span>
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
              )}

              <button
                type="button"
                className="dad-btn dad-btn-primary"
                disabled={busy || !canStartSetup}
                onClick={() => { void handleStartDebate(); }}
              >
                {setupMode === 'bot'
                  ? t('startBotBtn').replace('{max}', String(botMaxRuns))
                  : setupMode === 'patrol'
                    ? t('startPatrolBtn').replace('{min}', String(patrolIntervalMin))
                    : (setupMode === 'tasks' ? t('startGroupBtn') : t('startDebateBtn'))
                      .replace('{turns}', String(setupMaxTurns))}
              </button>
            </div>
          )}

          {/* ==================== SUB-TAB 2: SUPERVISION & LEDGER ==================== */}
          {subTab === 'supervise' && (
            <>
              <div className="dad-card">
                <div className="dad-space-between">
                  <div className="dad-row">
                    <button
                      type="button"
                      className={`dad-btn ${superviseState.active ? 'dad-btn-primary' : ''}`}
                      disabled={busy}
                      onClick={() => void handleToggleSupervise()}
                    >
                      <span className="dad-dot" data-verdict={activeVerdict} />
                      <span>{superviseState.active ? t('superviseToggleOn') : t('superviseToggleOff')}</span>
                    </button>
                    <button
                      type="button"
                      className="dad-btn"
                      disabled={busy || superviseState.auditing}
                      onClick={() => void handleAuditNow()}
                    >
                      {superviseState.auditing ? t('auditingBtn') : t('auditNowBtn')}
                    </button>
                  </div>

                  {betterSidebar?.openFile && (
                    <button
                      type="button"
                      className="dad-btn"
                      onClick={() => openWorkspaceFile('.agents/debate/contracts/active-contract.md')}
                    >
                      {t('openContractBtn')}
                    </button>
                  )}
                </div>

                {/* Post-Execution Re-Deliberation Feedback Loop */}
                <div className="dad-subbox">
                  <input
                    type="text"
                    className="dad-input"
                    placeholder={t('reopenNotePlaceholder')}
                    value={reopenNote}
                    onChange={e => setReopenNote(e.target.value)}
                  />
                  <button
                    type="button"
                    className="dad-btn"
                    disabled={busy}
                    onClick={() => void handleReopenEmpirical()}
                  >
                    {t('reopenEmpiricalBtn')}
                  </button>
                </div>
              </div>

              {/* Supervision Contract Editor */}
              <div className="dad-card">
                <div className="dad-label">{t('contractTitle')}</div>

                <span className="dad-meta">{t('objectiveLabel')}</span>
                <input
                  type="text"
                  className="dad-input"
                  placeholder={t('objectivePlaceholder')}
                  value={contractDraft.objective}
                  onChange={e => setContractDraft(p => ({ ...p, objective: e.target.value }))}
                />

                <span className="dad-meta">{t('immutableLabel')}</span>
                <input
                  type="text"
                  className="dad-input"
                  placeholder={t('immutablePlaceholder')}
                  value={contractDraft.immutablePaths}
                  onChange={e => setContractDraft(p => ({ ...p, immutablePaths: e.target.value }))}
                />

                <span className="dad-meta">{t('allowedLabel')}</span>
                <input
                  type="text"
                  className="dad-input"
                  placeholder={t('allowedPlaceholder')}
                  value={contractDraft.allowedPaths}
                  onChange={e => setContractDraft(p => ({ ...p, allowedPaths: e.target.value }))}
                />

                <span className="dad-meta">{t('invariantsLabel')}</span>
                <textarea
                  rows={3}
                  className="dad-textarea"
                  value={contractDraft.lockedInvariants}
                  onChange={e => setContractDraft(p => ({ ...p, lockedInvariants: e.target.value }))}
                />

                <span className="dad-meta">{t('falsificationLabel')}</span>
                <input
                  type="text"
                  className="dad-input"
                  value={contractDraft.falsificationRule}
                  onChange={e => setContractDraft(p => ({ ...p, falsificationRule: e.target.value }))}
                />

                <button
                  type="button"
                  className="dad-btn dad-btn-primary"
                  disabled={busy}
                  onClick={() => void handleSaveContract()}
                >
                  {t('saveContractBtn')}
                </button>
              </div>

              {/* Live Audit Feed */}
              <div className="dad-sec-title">{t('auditFeedTitle')}</div>
              {recentAudits.length === 0 ? (
                <div className="dad-empty">{t('auditEmpty')}</div>
              ) : (
                recentAudits.map((audit) => {
                  const pillTone = audit.verdict === 'CRITICAL'
                    ? 'critical'
                    : audit.verdict === 'WARN'
                      ? 'warn'
                      : undefined;
                  return (
                    <div key={audit.id} className="dad-card">
                      <div className="dad-space-between">
                        <div className="dad-row">
                          <span className="dad-pill" data-tone={pillTone}>
                            <span className="dad-dot" data-verdict={audit.verdict} />
                            <span>{audit.verdict}</span>
                          </span>
                          <span className="dad-subtle">{audit.trigger}</span>
                          {audit.intervened && (
                            <span className="dad-pill">
                              {audit.verdict === 'CRITICAL' ? '已自动纠偏' : '已注入提醒'}
                            </span>
                          )}
                        </div>
                        <span className="dad-subtle dad-code">{String(audit.timestamp || '').slice(11, 19)}</span>
                      </div>

                      {audit.guardrailsTriggered?.length > 0 && (
                        <div className="dad-row">
                          {audit.guardrailsTriggered.map(gid => (
                            <span key={gid} className="dad-pill dad-code">{gid}</span>
                          ))}
                        </div>
                      )}

                      <div className="dad-msg-text">{audit.summary}</div>

                      {audit.evidenceRefs?.length > 0 && (
                        <div className="dad-row">
                          {audit.evidenceRefs.map((ref, idx) => (
                            <button
                              key={`${ref}-${idx}`}
                              type="button"
                              className="dad-pill dad-pill-link"
                              onClick={() => openWorkspaceFile(ref)}
                            >
                              {ref}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}

              {/* Verification & Execution Ledger */}
              <div className="dad-space-between">
                <span className="dad-sec-title">{t('ledgerTitle')}</span>
                {ledgerEntries.length > 0 && betterSidebar?.openFile && (
                  <button
                    type="button"
                    className="dad-btn"
                    onClick={() => openWorkspaceFile('.agents/debate/ledger/EXPERIMENTS.md')}
                  >
                    {t('openLedgerBtn')}
                  </button>
                )}
              </div>
              {ledgerEntries.length === 0 ? (
                <div className="dad-empty">{t('ledgerEmpty')}</div>
              ) : (
                <div className="dad-table-wrap">
                  <table className="dad-table">
                    <thead>
                      <tr>
                        <th>回合</th>
                        <th>变更摘要 / 假设</th>
                        <th>验证结果</th>
                        <th>结论</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ledgerEntries.map(row => (
                        <tr key={row.id}>
                          <td>{row.turn ?? '-'}</td>
                          <td>{row.hypothesisOrChange}</td>
                          <td>{row.metrics}</td>
                          <td>{row.verdict}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {/* ==================== SUB-TAB 3: ROLE-MODEL BINDINGS ==================== */}
          {subTab === 'bindings' && (
            <>
              <div className="dad-card">
                <div className="dad-meta">
                  {t('bindingsHint')}
                  {catalog.mainRoute && (
                    <div className="dad-subtle" style={{ marginTop: 3 }}>
                      当前主会话模型：<code className="dad-code">{catalog.mainRoute.provider}/{catalog.mainRoute.model}</code>
                    </div>
                  )}
                </div>

                {roles.map((role) => {
                  const curVal = encodeRouteValue(draftBindings[role.id]);
                  return (
                    <div key={role.id} className="dad-subbox">
                      <div className="dad-space-between">
                        <div>
                          <strong>{role.name}</strong> <span className="dad-subtle dad-code">(@{role.id})</span>
                          <div className="dad-meta">{role.description}</div>
                        </div>
                        {!role.builtin && (
                          <button
                            type="button"
                            className="dad-btn dad-btn-danger"
                            onClick={() => void handleRemoveCustomRole(role.id)}
                          >
                            {t('deleteBtn')}
                          </button>
                        )}
                      </div>

                      <select
                        className="dad-select"
                        value={curVal}
                        onChange={(e) => {
                          const decoded = decodeRouteValue(e.target.value);
                          setDraftBindings(prev => ({ ...prev, [role.id]: decoded }));
                        }}
                      >
                        <option value="">{t('followMainModel')}</option>
                        {curVal && !allModelOptions.some(g => g.items.some(i => i.value === curVal)) && (
                          <option value={curVal}>{curVal.replace(':::', ' / ')} (已固定)</option>
                        )}
                        {allModelOptions.map(group => (
                          <optgroup key={group.label} label={group.label}>
                            {group.items.map(item => (
                              <option key={item.value} value={item.value}>{item.label}</option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    </div>
                  );
                })}

                <div className="dad-label" style={{ marginTop: 2 }}>督导自动化偏好</div>
                <label className="dad-row dad-meta">
                  <input
                    type="checkbox"
                    checked={Boolean(draftSupDefaults.autoSteerOnCritical)}
                    onChange={e => setDraftSupDefaults(p => ({ ...p, autoSteerOnCritical: e.target.checked }))}
                  />
                  <span>CRITICAL 违规时自动向主会话发送 steer 强制整改指令</span>
                </label>
                <label className="dad-row dad-meta">
                  <input
                    type="checkbox"
                    checked={Boolean(draftSupDefaults.autoInterruptOnCritical)}
                    onChange={e => setDraftSupDefaults(p => ({ ...p, autoInterruptOnCritical: e.target.checked }))}
                  />
                  <span>CRITICAL 违规时先中断正在运行的主会话回合 (interrupt)</span>
                </label>

                <button
                  type="button"
                  className="dad-btn dad-btn-primary"
                  disabled={busy}
                  onClick={() => void handleSaveBindings()}
                >
                  {t('saveBindingsBtn')}
                </button>
              </div>

              <div className="dad-card">
                <div className="dad-label">{t('addCustomRoleTitle')}</div>
                <input
                  type="text"
                  className="dad-input"
                  placeholder={t('roleNamePlaceholder')}
                  value={newRoleName}
                  onChange={e => setNewRoleName(e.target.value)}
                />
                <textarea
                  rows={3}
                  className="dad-textarea"
                  placeholder={t('rolePromptPlaceholder')}
                  value={newRolePrompt}
                  onChange={e => setNewRolePrompt(e.target.value)}
                />
                <label className="dad-row dad-meta">
                  <input
                    type="checkbox"
                    checked={newRoleIsSkeptic}
                    onChange={e => setNewRoleIsSkeptic(e.target.checked)}
                  />
                  <span>{t('roleSkepticLabel')}</span>
                </label>
                <button
                  type="button"
                  className="dad-btn"
                  disabled={busy || !newRoleName.trim()}
                  onClick={() => void handleAddCustomRole()}
                >
                  {t('addRoleBtn')}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function buildRemoteCommandExecutor(ctx, sessionId) {
  try {
    const remoteCommands = ctx.get?.('remote.commands', false);
    if (typeof remoteCommands?.execute === 'function') {
      return async (commandLine) => {
        const result = await remoteCommands.execute(sessionId, commandLine, []);
        if (!result?.ok) {
          return `${result?.error?.message ?? 'Command failed'}`;
        }
        return null;
      };
    }
  } catch {
    // Optional remote service absent.
  }
  return undefined;
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-agents-debate: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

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
    inject: (sessionId) => {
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
      icon: size => <ShieldChatIcon size={size} />,
      component: (tabProps) => (
        <DebateWorkbenchPanel
          scope={tabProps?.scope}
          sessionId={tabProps?.scope?.sessionId}
          betterSidebar={betterSidebar}
          t={t}
        />
      ),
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
