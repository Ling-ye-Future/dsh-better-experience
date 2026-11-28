import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { BUILTIN_ROLES, DEBATE_TEMPLATES } from './roles-presets.js';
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

function resolveApiUrl(subPath) {
  const clean = subPath.replace(/^\/+/, '');
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL(clean, window.location.href).href;
    } catch {
      // Fallback to root-relative path.
    }
  }
  return `/${clean}`;
}

async function callDebateRpc(payload) {
  const res = await fetch(resolveApiUrl('agents-debate/api/rpc'), {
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
    t: rawT,
    locked = false,
  } = props;
  const sessionId = injectedSessionId ?? props.session?.id;
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);
  const hubActive = useComposerHubActive();

  useEffect(ensureStyles, []);

  const projected = typeof useProjection === 'function' ? useProjection('agentsDebate') : undefined;
  const [liveState, setLiveState] = useState({ active: false, lastVerdict: 'IDLE' });
  const [enabledInConfig, setEnabledInConfig] = useState(true);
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
        if (typeof data.config.showSuperviseCapsule === 'boolean') {
          setShowCapsuleInConfig(data.config.showSuperviseCapsule);
        }
      }
      if (data.supervise) setLiveState(data.supervise);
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

  if (hubActive || !sessionId || !enabledInConfig || !showCapsuleInConfig) return null;

  const isOn = Boolean(liveState.active || projected?.active);
  const verdict = isOn ? (liveState.lastVerdict === 'IDLE' ? 'PASS' : liveState.lastVerdict) : 'IDLE';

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

  // Overview state (pre-seeded with built-in code/research presets for zero-flash rendering)
  const [roles, setRoles] = useState(() => BUILTIN_ROLES.map(r => ({ ...r, builtin: true })));
  const [templates, setTemplates] = useState(() => DEBATE_TEMPLATES);
  const [catalog, setCatalog] = useState({ providers: [], recentRoutes: [], mainRoute: null });
  const [settings, setSettings] = useState({ roleBindings: {}, supervisorDefaults: {} });

  // Debate state (defaults to code-project preset)
  const [templateId, setTemplateId] = useState(DEFAULT_TEMPLATE.id);
  const [selectedRoleIds, setSelectedRoleIds] = useState(DEFAULT_TEMPLATE.participantIds);
  const [showAllRoles, setShowAllRoles] = useState(false);
  const [topicInput, setTopicInput] = useState('');
  const [activeDebate, setActiveDebate] = useState(null);
  const [recentDebates, setRecentDebates] = useState([]);
  const [streamingMsg, setStreamingMsg] = useState(null);
  const [interjectInput, setInterjectInput] = useState('');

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
      });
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
      if (data.activeDebate !== undefined) setActiveDebate(data.activeDebate);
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
  }, [sessionId, syncContractForm, t]);

  useEffect(() => {
    setBanner(null);
    setStreamingMsg(null);
    void loadOverview();
  }, [sessionId, loadOverview]);

  // Real-time SSE subscription for live streaming debate & supervisor updates
  useEffect(() => {
    if (!sessionId || typeof EventSource === 'undefined') return undefined;
    const url = `${resolveApiUrl('agents-debate/api/stream')}?sessionId=${encodeURIComponent(sessionId)}`;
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

      if (payload.type === 'debate/stream') {
        setStreamingMsg(payload);
      } else if (payload.type === 'debate/message' && payload.message) {
        setStreamingMsg(null);
        setActiveDebate((prev) => {
          if (!prev || prev.id !== payload.debateId) return prev;
          if (prev.messages?.some(m => m.id === payload.message.id)) return prev;
          return {
            ...prev,
            messages: [...(prev.messages || []), payload.message],
          };
        });
      } else if (payload.type === 'debate/state' && payload.record) {
        setActiveDebate(payload.record);
        if (['synthesizing', 'completed', 'paused', 'error', 'aborted'].includes(payload.phase)) {
          setStreamingMsg(null);
        }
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
  }, [sessionId, syncContractForm]);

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

  const handleTemplateChange = (nextTplId) => {
    setTemplateId(nextTplId);
    setShowAllRoles(false);
    const tpl = templates.find(item => item.id === nextTplId);
    if (tpl?.participantIds) {
      setSelectedRoleIds(tpl.participantIds);
    }
  };

  const toggleParticipantRole = (roleId) => {
    setSelectedRoleIds((prev) => (
      prev.includes(roleId)
        ? (prev.length > 2 ? prev.filter(id => id !== roleId) : prev)
        : [...prev, roleId]
    ));
  };

  const handleStartDebate = async () => {
    if (!sessionId || !topicInput.trim() || busy) return;
    setBusy(true);
    setBanner(null);
    setStreamingMsg(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-start',
        sessionId,
        topic: topicInput.trim(),
        templateId,
        participantIds: selectedRoleIds,
      });
      setActiveDebate(data.activeDebate);
      setTopicInput('');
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
      });
      if (data.activeDebate) setActiveDebate(data.activeDebate);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleInterject = async () => {
    if (!activeDebate?.id || !interjectInput.trim() || busy) return;
    setBusy(true);
    try {
      await callDebateRpc({
        action: 'debate-interject',
        sessionId,
        debateId: activeDebate.id,
        text: interjectInput.trim(),
      });
      setInterjectInput('');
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
      });
      if (data.contract) syncContractForm(data.contract);
      if (data.superviseStatus) setSuperviseState(data.superviseStatus);
      setSubTab('supervise');
      setBanner({
        error: false,
        text: `监督契约已激活并移交主会话执行（${data.delivered ? '已自动唤醒主 Agent' : '契约已就绪'}）。`,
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
      });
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
      });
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
      const data = await callDebateRpc({ action: 'supervise-audit-now', sessionId });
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
      });
      setReopenNote('');
      setActiveDebate(data.activeDebate);
      setSubTab('debate');
      setBanner({ error: false, text: '已携带最新 Git Diff、审计记录与运行日志拉回原群组开启二轮会诊。' });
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
      });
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
      });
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
      const data = await callDebateRpc({ action: 'role-remove', sessionId, roleId });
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

  const isDebateRunning = activeDebate && ['blind_round', 'free_debate', 'synthesizing', 'paused'].includes(activeDebate.phase);
  const activeVerdict = superviseState.active
    ? (superviseState.lastVerdict === 'IDLE' ? 'PASS' : superviseState.lastVerdict)
    : 'IDLE';

  return (
    <div className="dad-panel" data-plugin={PLUGIN_ID}>
      <div className="dad-topbar">
        <div className="dad-tabs" role="tablist">
          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'debate')}
            onClick={() => setSubTab('debate')}
          >
            {t('subTabDebate')}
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
        <button
          type="button"
          className="dad-btn"
          disabled={busy}
          onClick={() => { void loadOverview(); }}
        >
          {t('refresh')}
        </button>
      </div>

      <div className="dad-body">
        {banner && (
          <div className="dad-banner" data-error={String(Boolean(banner.error))} role="status">
            {banner.text}
          </div>
        )}

        {/* ==================== SUB-TAB 1: GROUP DEBATE ==================== */}
        {subTab === 'debate' && (
          <>
            <div className="dad-card">
              <div className="dad-space-between">
                <span className="dad-label">{t('templateLabel')}</span>
                {recentDebates.length > 0 && (
                  <select
                    className="dad-select"
                    style={{ width: 'auto', maxWidth: '180px' }}
                    value={activeDebate?.id || ''}
                    onChange={e => void loadOverview(e.target.value)}
                  >
                    {recentDebates.map(d => (
                      <option key={d.id} value={d.id}>
                        [{d.phase}] {d.topic.slice(0, 18)}
                      </option>
                    ))}
                  </select>
                )}
              </div>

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

              <button
                type="button"
                className="dad-btn dad-btn-primary"
                disabled={busy || !topicInput.trim()}
                onClick={() => void handleStartDebate()}
              >
                {t('startDebateBtn')}
              </button>
            </div>

            {activeDebate && (
              <div className="dad-card">
                <div className="dad-space-between">
                  <div>
                    <strong>{activeDebate.topic}</strong>
                    <div className="dad-meta">
                      状态 <code className="dad-code">{activeDebate.phase}</code> · 步数 {activeDebate.turnCount}/{activeDebate.maxTurns}
                      {activeDebate.reopenCount > 0 ? ` · 二轮会诊 #${activeDebate.reopenCount}` : ''}
                    </div>
                  </div>
                  {betterSidebar?.openFile && (
                    <button
                      type="button"
                      className="dad-btn"
                      onClick={() => openWorkspaceFile(`.agents/debate/debates/${activeDebate.id}.md`)}
                    >
                      {t('openMinutesBtn')}
                    </button>
                  )}
                </div>

                {isDebateRunning && (
                  <div className="dad-row">
                    {activeDebate.phase === 'paused' ? (
                      <button type="button" className="dad-btn dad-btn-primary" onClick={() => void handleDebateControl('resume')}>
                        {t('resumeBtn')}
                      </button>
                    ) : (
                      <button type="button" className="dad-btn" onClick={() => void handleDebateControl('pause')}>
                        {t('pauseBtn')}
                      </button>
                    )}
                    <button type="button" className="dad-btn" onClick={() => void handleDebateControl('converge')}>
                      {t('convergeBtn')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Messages Stream */}
            {(activeDebate?.messages || []).map(msg => (
              <div key={msg.id} className="dad-card">
                <div className="dad-space-between">
                  <div className="dad-row">
                    <strong>{msg.roleName || msg.roleId}</strong>
                    <span className="dad-subtle dad-code">@{msg.roleId}</span>
                    {msg.isBlindOpening && (
                      <span className="dad-pill">{t('blindBadge')}</span>
                    )}
                    {msg.roleId === 'skeptic' && (
                      <span className="dad-pill">{t('skepticTag')}</span>
                    )}
                    {msg.mentionHop > 0 && (
                      <span className="dad-pill">{t('hopBadge')} {msg.mentionHop}/2</span>
                    )}
                  </div>
                  {msg.modelRoute && (
                    <span className="dad-subtle dad-code">{msg.modelRoute.provider}/{msg.modelRoute.model}</span>
                  )}
                </div>

                {msg.moderatorNote && (
                  <div className="dad-meta">{t('moderatorPrefix')}{msg.moderatorNote}</div>
                )}

                <div className="dad-msg-text">{msg.text}</div>

                {((msg.verifiedCitations?.length > 0) || (msg.unverifiedClaims?.length > 0)) && (
                  <div className="dad-row">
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
            ))}

            {/* Live Streaming Bubble */}
            {streamingMsg && (
              <div className="dad-card">
                <div className="dad-space-between">
                  <strong>{streamingMsg.roleName} {t('speakingSuffix')}</strong>
                  {streamingMsg.modelRoute && (
                    <span className="dad-subtle dad-code">{streamingMsg.modelRoute.provider}/{streamingMsg.modelRoute.model}</span>
                  )}
                </div>
                <div className="dad-msg-text">{streamingMsg.text}</div>
              </div>
            )}

            {/* Human-in-the-Loop Interjection Box */}
            {isDebateRunning && (
              <div className="dad-card">
                <div className="dad-row">
                  {(activeDebate?.participants || []).map(p => (
                    <button
                      key={p.id}
                      type="button"
                      className="dad-pill dad-pill-link"
                      onClick={() => setInterjectInput(prev => `${prev}${prev ? ' ' : ''}@${p.id} `)}
                    >
                      @{p.id}
                    </button>
                  ))}
                </div>
                <div className="dad-row">
                  <input
                    type="text"
                    className="dad-input"
                    style={{ flex: 1 }}
                    placeholder={t('interjectPlaceholder')}
                    value={interjectInput}
                    onChange={e => setInterjectInput(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void handleInterject(); }}
                  />
                  <button
                    type="button"
                    className="dad-btn dad-btn-primary"
                    disabled={busy || !interjectInput.trim()}
                    onClick={() => void handleInterject()}
                  >
                    {t('sendInterjectBtn')}
                  </button>
                </div>
              </div>
            )}

            {/* Dissent-Preserving Synthesis & 1-Click Supervision Handoff */}
            {activeDebate?.synthesis && (
              <div className="dad-card">
                <div className="dad-label">{t('consensusTitle')}</div>
                <div className="dad-msg-text">{activeDebate.synthesis.recommendedDirection}</div>

                <div className="dad-subbox">
                  <div className="dad-label">{t('dissentTitle')}</div>
                  {(activeDebate.synthesis.preservedDissent || []).map((item, idx) => (
                    <div key={idx} className="dad-msg-text">- {item}</div>
                  ))}
                  <div className="dad-meta">
                    <strong>{t('stopLineLabel')}</strong>{activeDebate.synthesis.falsificationCriteria}
                  </div>
                </div>

                <button
                  type="button"
                  className="dad-btn dad-btn-primary"
                  disabled={busy}
                  onClick={() => void handleHandoff()}
                >
                  {t('handoffBtn')}
                </button>
              </div>
            )}
          </>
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

  ctx.slots.inject(SLOT_INPUT_RIGHT, () => ctx.slots.register({
    name: SLOT_INPUT_RIGHT,
    id: `${PLUGIN_ID}:supervise-capsule`,
    order: 958,
    locale: LOCALE_NS,
    inject: (sessionId) => {
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      return {
        sessionId,
        t,
        ...(executeCommand ? { executeCommand } : {}),
      };
    },
  }, SuperviseCapsuleControl));

  const registerWorkbenchTab = (betterSidebar) => {
    if (!betterSidebar || typeof betterSidebar.registerTab !== 'function') return undefined;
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
