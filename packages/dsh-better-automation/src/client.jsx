import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import {
  BUILTIN_ROLES,
  DEBATE_TEMPLATES,
  DEFAULT_BOT_TASKS,
  DEFAULT_PATROL_TASKS,
} from './roles-presets.js';
import css from './styles.css';
import { AutomationConsoleView } from './ui/AutomationConsoleView.jsx';
import { CollaborationView } from './ui/CollaborationView.jsx';
import { OrchestrationView } from './ui/OrchestrationView.jsx';
import { RolePresetsView } from './ui/RolePresetsView.jsx';
import { SupervisorView } from './ui/SupervisorView.jsx';
import {
  AlarmClockIcon,
  AlarmClockMiniIcon,
  GearMiniIcon,
  RefreshMiniIcon,
  createInitialTaskRows,
  decodeRouteValue,
  encodeRouteValue,
  parsePositiveInt,
  summarizeClientRecord,
} from './ui/shared.jsx';

const PLUGIN_ID = '@local/dsh-better-automation';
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
          aria-label={t('tabTitle')}
          title={t(chatRunning ? 'quickChatRunningTitle' : 'quickChatIdleTitle')}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
          onClick={() => openWorkbench(sessionId)}
        >
          {chatRunning && <span className="dad-dot" data-verdict="PASS" />}
          <AlarmClockMiniIcon size={13} />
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

function resolveInitialSubTab(defaultSubTab, defaultCollabView, defaultSetupMode) {
  if (defaultSubTab === 'debate' && defaultCollabView === 'supervise') return 'supervise';
  if (defaultSubTab === 'debate' && defaultCollabView === 'bindings') return 'bindings';
  if (defaultSubTab === 'debate' && (defaultSetupMode === 'patrol' || defaultSetupMode === 'bot')) {
    return 'automation';
  }
  return defaultSubTab || 'orchestrate';
}

export function DebateWorkbenchPanel({
  scope,
  sessionId: propSessionId,
  betterSidebar,
  t: rawT,
  defaultSubTab = 'orchestrate',
  defaultOrchMode = 'graph',
  defaultCollabView = 'room',
  defaultSetupMode = 'tasks',
  initialActiveDebate = null,
  initialCustomNodePos = null,
}) {
  const sessionId = propSessionId ?? scope?.sessionId ?? '';
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);

  useEffect(ensureStyles, []);

  const initialTab = resolveInitialSubTab(defaultSubTab, defaultCollabView, defaultSetupMode);
  const [subTab, setSubTab] = useState(initialTab);
  const prevPrimaryTabRef = useRef(initialTab === 'bindings' ? 'orchestrate' : initialTab);

  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [customNodePos, setCustomNodePos] = useState(() => initialCustomNodePos || {});

  // Overview state
  const [roles, setRoles] = useState(() => BUILTIN_ROLES.map(r => ({ ...r, builtin: true })));
  const [templates, setTemplates] = useState(() => DEBATE_TEMPLATES);
  const [catalog, setCatalog] = useState({ providers: [], recentRoutes: [], mainRoute: null });
  const [settings, setSettings] = useState({ roleBindings: {}, rolePromptOverrides: {}, supervisorDefaults: {} });

  // Dual-channel records cache (Collab group chats vs Auto Bot/Patrol never clobber each other)
  const [recordsById, setRecordsById] = useState(
    () => (initialActiveDebate?.id ? { [initialActiveDebate.id]: initialActiveDebate } : {}),
  );
  const [activeCollabId, setActiveCollabId] = useState(
    () => (initialActiveDebate?.id && !initialActiveDebate.patrol ? initialActiveDebate.id : ''),
  );
  const [activeAutoId, setActiveAutoId] = useState(
    () => (initialActiveDebate?.id && initialActiveDebate.patrol ? initialActiveDebate.id : ''),
  );
  const [recentDebates, setRecentDebates] = useState(
    () => (initialActiveDebate?.id ? [summarizeClientRecord(initialActiveDebate)] : []),
  );
  const [streamingMap, setStreamingMap] = useState({});
  const [activityMap, setActivityMap] = useState({});

  // Collaboration setup & chat state
  const [collabSetupOpen, setCollabSetupOpen] = useState(false);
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
  const [autoSetupOpen, setAutoSetupOpen] = useState(false);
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
  const [sessionOrch, setSessionOrch] = useState({ main: null, subagents: [], events: [] });

  // Presets state
  const [draftBindings, setDraftBindings] = useState({});
  const [draftPromptOverrides, setDraftPromptOverrides] = useState({});
  const [draftSupDefaults, setDraftSupDefaults] = useState({
    stepAuditInterval: 4,
    autoSteerOnCritical: true,
    autoInterruptOnCritical: false,
  });
  const [newRoleName, setNewRoleName] = useState('');
  const [newRolePrompt, setNewRolePrompt] = useState('');
  const [newRoleIsSkeptic, setNewRoleIsSkeptic] = useState(false);

  const mountedRef = useRef(true);
  const lastSseAtRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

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
    setRecordsById(prev => ({ ...prev, [rec.id]: rec }));
    if (rec.patrol) {
      setActiveAutoId(rec.id);
    } else {
      setActiveCollabId(rec.id);
    }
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
        setDraftPromptOverrides(data.settings.rolePromptOverrides || {});
        if (data.settings.supervisorDefaults) {
          setDraftSupDefaults(prev => ({ ...prev, ...data.settings.supervisorDefaults }));
        }
      }
      if (data.activeDebate) {
        ingestRecord(data.activeDebate);
      }
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (data.sessionOrchestration) setSessionOrch(data.sessionOrchestration);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.activeContract !== undefined) {
        setActiveContractMeta(data.activeContract);
        if (data.activeContract) syncContractForm(data.activeContract);
      }
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries);
    } catch (err) {
      if (mountedRef.current) {
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    }
  }, [sessionId, betterSidebar, ingestRecord, syncContractForm, t]);

  useEffect(() => {
    setBanner(null);
    setCustomNodePos({});
    setRecordsById({});
    setActiveCollabId('');
    setActiveAutoId('');
    setStreamingMap({});
    setActivityMap({});
    void loadOverview();
  }, [sessionId, loadOverview]);

  const groupItems = useMemo(() => recentDebates.filter(d => !d.isPatrol), [recentDebates]);
  const autoItems = useMemo(() => recentDebates.filter(d => d.isPatrol), [recentDebates]);

  // Lazy-hydrate active Collab or Auto record when switching to its tab if not yet loaded
  useEffect(() => {
    if (!sessionId) return;
    if (subTab === 'debate' && !activeCollabId && groupItems[0]?.id) {
      void loadOverview(groupItems[0].id);
    } else if (subTab === 'automation' && !activeAutoId && autoItems[0]?.id) {
      void loadOverview(autoItems[0].id);
    }
  }, [sessionId, subTab, activeCollabId, activeAutoId, groupItems, autoItems, loadOverview]);

  // Real-time SSE stream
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
        setStreamingMap(prev => ({ ...prev, [streamKey]: payload }));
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
          return {
            ...prev,
            [payload.debateId]: {
              ...cur,
              messages: [...(cur.messages || []), payload.message],
            },
          };
        });
      } else if (payload.type === 'debate/state' && payload.record) {
        const rec = payload.record;
        setRecordsById(prev => ({ ...prev, [rec.id]: rec }));
        if (rec.patrol) setActiveAutoId(prev => prev || rec.id);
        else setActiveCollabId(prev => prev || rec.id);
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
          if (payload.activeDebate?.id) next[payload.activeDebate.id] = payload.activeDebate;
          return next;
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
        setLedgerEntries(prev => [...prev.filter(e => e.id !== payload.entry.id), payload.entry]);
      }
    };

    return () => {
      try { es.close(); } catch { /* ignore */ }
    };
  }, [sessionId, betterSidebar, syncContractForm]);

  const activeGroup = activeCollabId ? recordsById[activeCollabId] || null : null;
  const activeAuto = activeAutoId ? recordsById[activeAutoId] || null : null;

  const focusedRunningId = useMemo(() => {
    const checkRunning = rec => Boolean(rec && ['blind_round', 'free_debate', 'synthesizing', 'paused'].includes(rec.phase));
    if (subTab === 'debate' && checkRunning(activeGroup)) return activeGroup.id;
    if (subTab === 'automation' && checkRunning(activeAuto)) return activeAuto.id;
    if (checkRunning(activeGroup)) return activeGroup.id;
    if (checkRunning(activeAuto)) return activeAuto.id;
    return '';
  }, [subTab, activeGroup, activeAuto]);

  // Fallback snapshot poll while running
  useEffect(() => {
    if (!sessionId || !focusedRunningId || typeof window === 'undefined' || typeof fetch !== 'function') {
      return undefined;
    }
    const timer = window.setInterval(async () => {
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

  const hasActivePatrolTimer = Boolean(
    (activeAuto?.patrol?.enabled && activeAuto?.patrol?.nextRunAt)
    || recentDebates.some(d => d.isPatrol && !d.isBot && d.patrolEnabled && d.nextRunAt),
  );
  useEffect(() => {
    if (!hasActivePatrolTimer || typeof window === 'undefined') return undefined;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActivePatrolTimer]);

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
      if (items.length > 0) groups.push({ label: p.label || p.provider, items });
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

  const validCollabRows = taskRows.filter(r => r.task.trim().length > 0);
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
            name: t('agentLabel').replace('{num}', String(idx + 1)),
            avatar: `A${idx + 1}`,
            task: row.task.trim(),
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
      const patrolBlock = mode === 'patrol'
        ? {
          patrol: {
            enabled: true,
            trigger: 'timer',
            intervalMinutes: patrolIntervalMin,
            maxRuns: patrolMaxRuns,
          },
          runImmediately: patrolRunNow,
        }
        : {
          patrol: {
            enabled: true,
            trigger: 'turn_end',
            targetChannel: botTargetChannel,
            targetDebateId: botTargetChannel === 'main' ? '' : botTargetDebateId,
            maxRuns: botMaxRuns,
          },
          runImmediately: botRunNow,
        };

      const data = await callDebateRpc({
        action: 'debate-start',
        sessionId,
        mode: 'tasks',
        topic: '',
        maxTurns: 1,
        agentTasks: [{
          name: mode === 'bot' ? t('botAgentName') : t('patrolAgentName'),
          avatar: mode === 'bot' ? 'Bot' : 'P',
          task: autoGoalRow.task.trim(),
          route: decodeRouteValue(autoGoalRow.route),
        }],
        ...patrolBlock,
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

  const handleContinueDebate = async (extra = continueSteps, isPatrolTick = false, targetDebateId = '') => {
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
  };

  const handlePatchPatrol = async (patrolPatch, targetDebateId) => {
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
  };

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
        if (data.activeDebate?.id) next[data.activeDebate.id] = data.activeDebate;
        return next;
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

  const handleHandoff = async (debateId = activeCollabId) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-handoff',
        sessionId,
        debateId: debateId || '',
      }, betterSidebar);
      setBanner({
        error: false,
        text: data.delivered
          ? '已将结论发送至主对话'
          : '未能投递至主对话（请确认当前会话可用后重试）',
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
    if (!sessionId || busy) return false;
    setBusy(true);
    setBanner(null);
    try {
      const contractPayload = {
        objective: contractDraft.objective,
        allowedPaths: contractDraft.allowedPaths,
        ...(contractDraft.immutablePaths.trim() ? { immutablePaths: contractDraft.immutablePaths } : {}),
        ...(contractDraft.lockedInvariants.trim() ? { lockedInvariants: contractDraft.lockedInvariants } : {}),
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
          supervisorDefaults: draftSupDefaults,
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

  const handleAuditNow = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({ action: 'supervise-audit-now', sessionId }, betterSidebar);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries);
      setBanner({ error: false, text: `巡检完成：${data.audit?.verdict || 'PASS'}` });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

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
      setBanner({ error: false, text: '已携带最新 Diff 与运行日志回群继续讨论' });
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
      setBanner({ error: false, text: '预设配置已保存' });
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

  const openCollabSession = useCallback((targetId) => {
    if (!targetId) return;
    navigateTab('debate');
    setCollabSetupOpen(false);
    setActiveCollabId(targetId);
    if (!recordsById[targetId]) void loadOverview(targetId);
  }, [navigateTab, recordsById, loadOverview]);

  const openAutoSession = useCallback((targetId) => {
    if (!targetId) return;
    navigateTab('automation');
    setAutoSetupOpen(false);
    setActiveAutoId(targetId);
    if (!recordsById[targetId]) void loadOverview(targetId);
  }, [navigateTab, recordsById, loadOverview]);

  const openQuickSetup = useCallback((mode) => {
    if (mode === 'bot' || mode === 'patrol') {
      handleSwitchAutoSetupMode(mode);
      setAutoSetupOpen(true);
      navigateTab('automation');
    } else {
      setCollabSetupMode(mode === 'template' ? 'template' : 'tasks');
      setCollabSetupOpen(true);
      navigateTab('debate');
    }
  }, [navigateTab]);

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

  const collabLive = groupItems.some(g => g.running || ['blind_round', 'free_debate', 'synthesizing'].includes(g.phase));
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
      {/* Minimalist Borderless Underline Topbar */}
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
            onClick={() => navigateTab('debate')}
          >
            {collabLive && <span className="dad-sdot" data-tone="pass" />}
            <span>{t('subTabDebate')}</span>
          </button>

          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'automation')}
            onClick={() => navigateTab('automation')}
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
          nowMs={nowMs}
          busy={busy}
          defaultOrchMode={defaultOrchMode}
          customNodePos={customNodePos}
          setCustomNodePos={setCustomNodePos}
          activeCollabId={activeCollabId}
          activeAutoId={activeAutoId}
          recentDebates={recentDebates}
          sessionOrch={sessionOrch}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
          contractObjective={contractDraft.objective.trim()}
          activeContractMeta={activeContractMeta}
          recentAudits={recentAudits}
          onOpenCollab={openCollabSession}
          onOpenAuto={openAutoSession}
          onOpenQuickSetup={openQuickSetup}
          onOpenSupervise={() => navigateTab('supervise')}
          onPatchPatrol={handlePatchPatrol}
          onContinueDebate={handleContinueDebate}
          onToggleSupervise={handleToggleSupervise}
          onAuditNow={handleAuditNow}
        />
      )}

      {subTab === 'debate' && (
        <CollaborationView
          t={t}
          busy={busy}
          activeGroup={activeGroup}
          groupItems={groupItems}
          setupOpen={collabSetupOpen}
          setSetupOpen={setCollabSetupOpen}
          setupMode={collabSetupMode}
          onSwitchSetupMode={setCollabSetupMode}
          taskRows={taskRows}
          onUpdateTaskRow={(idx, patch) => setTaskRows(prev => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)))}
          onAddTaskRow={() => setTaskRows(prev => (prev.length >= 6 ? prev : [...prev, { id: `task_${Date.now()}`, task: '', showModel: false, route: '' }]))}
          onRemoveTaskRow={idx => setTaskRows(prev => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev))}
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
          onReopenEmpirical={handleReopenEmpirical}
          interjectInput={collabInterjectInput}
          setInterjectInput={setCollabInterjectInput}
          onInterject={handleCollabInterject}
          streamingEntries={collabStreams}
          activityEntries={collabActivities}
          foldedMsgIds={foldedMsgIds}
          onToggleMsgFold={toggleMsgFold}
          onSetAllFolded={(msgs, fold) => {
            const next = { ...foldedMsgIds };
            for (const m of msgs) {
              if (m.roleId !== 'system' && m.roleId !== 'user') next[m.id] = fold;
            }
            setFoldedMsgIds(next);
          }}
          openWorkspaceFile={openWorkspaceFile}
          hasFileOpener={Boolean(betterSidebar?.openFile)}
        />
      )}

      {subTab === 'automation' && (
        <AutomationConsoleView
          t={t}
          nowMs={nowMs}
          busy={busy}
          activeAuto={activeAuto}
          autoItems={autoItems}
          availableGroupChats={groupItems}
          setupOpen={autoSetupOpen}
          setSetupOpen={setAutoSetupOpen}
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
          openWorkspaceFile={openWorkspaceFile}
          onOpenCollab={openCollabSession}
          hasFileOpener={Boolean(betterSidebar?.openFile)}
        />
      )}

      {subTab === 'supervise' && (
        <SupervisorView
          t={t}
          busy={busy}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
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
      icon: size => <AlarmClockIcon size={size} />,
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
