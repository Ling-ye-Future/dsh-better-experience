import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { isDocumentVisible, postHostJson, subscribeDocumentVisibility } from '@local/dsh-better-shared/client';
import { PluginErrorBoundary, readPreviewFailureLabels } from '@local/dsh-better-shared/error-boundary';
import {
  WALKTHROUGH_TAB_ID,
  getSessionTrailState,
  resolveWalkthroughPlan,
  subscribeSessionTrail,
  updateSessionTrailState,
} from './client-trail-store.js';

export { WALKTHROUGH_TAB_ID };
const AUTO_REFRESH_COOLDOWN_MS = 3000;

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function buildWalkthroughExportMarkdown(entry) {
  if (!entry) return '';
  const parts = [];
  if (entry.planRef?.title) {
    parts.push(`> Plan: ${entry.planRef.title} (v${entry.planRef.rev})`);
  }
  if (Array.isArray(entry.files) && entry.files.length > 0) {
    parts.push('## Changed Files', ...entry.files.map(f => `- [${f.action}] \`${f.path}\``));
  }
  if (Array.isArray(entry.commands) && entry.commands.length > 0) {
    parts.push('## Commands & Verification', ...entry.commands.map(c => `- ${c.ok === null ? 'UNVERIFIED' : c.ok === false ? 'FAILED' : 'OK'}: \`${c.command}\``));
  }
  if (entry.summaryMarkdown) parts.push(entry.summaryMarkdown);
  return parts.join('\n\n');
}

function WalkthroughFileChips({ files, onOpenFile, t }) {
  if (!Array.isArray(files) || files.length === 0) return null;
  return (
    <div className="dbp-wt-section">
      <div className="dbp-wt-sec-title">{t('wtFilesHeading', { count: files.length })}</div>
      <div className="dbp-wt-chips">
        {files.map(item => (
          <button
            key={`${item.action}:${item.path}`}
            type="button"
            className="dbp-wt-file-chip"
            data-action={item.action}
            title={item.path}
            onClick={() => onOpenFile(item.path)}
          >
            <span className="dbp-wt-action">{item.action}</span>
            <span className="dbp-wt-path">{item.path}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function WalkthroughCommands({ commands, t }) {
  if (!Array.isArray(commands) || commands.length === 0) return null;
  return (
    <div className="dbp-wt-section">
      <div className="dbp-wt-sec-title">{t('wtCommandsHeading', { count: commands.length })}</div>
      <ul className="dbp-wt-cmd-list">
        {commands.map((cmd, idx) => (
          <li key={`${idx}:${cmd.command}`} className="dbp-wt-cmd-item">
            <span className="dsh-sdot" data-tone={cmd.ok === null ? undefined : cmd.ok === false ? 'critical' : 'pass'} title={cmd.ok === null ? t('wtCommandUnverified') : undefined} aria-hidden="true" />
            <code>{cmd.command}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}

function WalkthroughToolbar({ items, selectedId, onSelect, onRefresh, onCopy, copied, loading, t }) {
  return (
    <div className="dbp-wt-toolbar">
      <div className="dbp-wt-toolbar-left">
        <span className="dbp-wt-heading">{t('wtTabTitle')}</span>
        {items.length > 0 && (
          <select
            className="dbp-rev-select"
            aria-label={t('wtSelectTurn')}
            value={selectedId}
            onChange={ev => onSelect(ev.target.value)}
          >
            {items.map(item => (
              <option key={item.id} value={item.id}>
                {t('wtTurnOption', { turn: item.turn, title: item.title })}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="dbp-wt-toolbar-actions">
        {items.length > 0 && (
          <button type="button" className="dbp-code-btn" onClick={onCopy}>
            {copied ? t('copied') : t('wtCopyMarkdown')}
          </button>
        )}
        <button type="button" className="dbp-code-btn" disabled={loading} onClick={onRefresh}>
          {loading ? t('wtRefreshing') : t('wtRefresh')}
        </button>
      </div>
    </div>
  );
}

function WalkthroughMetaBar({ entry, canOpenPlan, onOpenPlan, planToggleRef, t }) {
  const duration = formatDuration(entry.durationMs);
  return (
    <div className="dbp-wt-meta">
      {entry.planRef?.title && (canOpenPlan ? (
        <button ref={planToggleRef} type="button" className="dbp-code-btn" onClick={onOpenPlan}>
          {t('wtOpenLinkedPlan', { title: entry.planRef.title, rev: entry.planRef.rev })}
        </button>
      ) : (
        <span className="dbp-wt-pill" data-tone="plan">
          {t('wtLinkedPlan', { title: entry.planRef.title, rev: entry.planRef.rev })} · {t('wtPlanUnavailable')}
        </span>
      ))}
      <span className="dbp-wt-pill">{t('wtToolCalls', { count: entry.toolCount ?? 0 })}</span>
      {duration && <span className="dbp-wt-pill">{duration}</span>}
      {entry.markdownFile && (
        <span className="dbp-wt-pill">{t('wtSavedFile', { file: entry.markdownFile })}</span>
      )}
    </div>
  );
}

function useWalkthroughAutoRefresh(sessionId, inFlightRef, lastRefreshAtRef, refresh) {
  useEffect(() => {
    if (!sessionId) return undefined;
    const maybeSilentRefresh = () => {
      if (!isDocumentVisible() || inFlightRef.current) return;
      if (Date.now() - lastRefreshAtRef.current < AUTO_REFRESH_COOLDOWN_MS) return;
      void refresh({ silent: true });
    };
    const offVisibility = subscribeDocumentVisibility(maybeSilentRefresh);
    const hasWindowFocus = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (hasWindowFocus) window.addEventListener('focus', maybeSilentRefresh);
    return () => {
      offVisibility();
      if (hasWindowFocus) window.removeEventListener('focus', maybeSilentRefresh);
    };
  }, [sessionId, inFlightRef, lastRefreshAtRef, refresh]);
}

function applyTrailRefreshPayload(sessionId, payload) {
  if (!payload?.ok) return;
  updateSessionTrailState(sessionId, {
    ...(Array.isArray(payload.planCycles) ? { planCycles: payload.planCycles } : {}),
    ...(Array.isArray(payload.walkthroughs) ? { walkthroughs: payload.walkthroughs } : {}),
    ...(payload.config ? { config: payload.config } : {}),
  });
}

function useWalkthroughData(ctx, sessionId, pinnedEntryId) {
  const trailState = useSyncExternalStore(
    subscribeSessionTrail,
    () => getSessionTrailState(sessionId),
    () => getSessionTrailState(sessionId),
  );
  const { planCycles, walkthroughs: items } = trailState;
  const enabled = trailState.config.enableWalkthrough !== false;
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const latestHeadRef = useRef('');
  const inFlightRef = useRef(false);
  const lastRefreshAtRef = useRef(0);

  // Follow newly arriving walkthroughs automatically when user was viewing the latest turn (or empty).
  useEffect(() => {
    const headId = items[0]?.id ?? '';
    const prevHead = latestHeadRef.current;
    latestHeadRef.current = headId;
    setSelectedId((prev) => {
      if (!headId) return '';
      if (pinnedEntryId && items.some(it => it.id === pinnedEntryId)) return pinnedEntryId;
      if (!prev || prev === prevHead || !items.some(it => it.id === prev)) return headId;
      return prev;
    });
  }, [items, pinnedEntryId]);

  const refresh = useCallback(async ({ silent = false } = {}) => {
    if (!sessionId || typeof fetch !== 'function' || inFlightRef.current) return;
    inFlightRef.current = true;
    lastRefreshAtRef.current = Date.now();
    if (!silent) setLoading(true);
    try {
      applyTrailRefreshPayload(sessionId, await postHostJson(ctx, 'better-plan/api/state', { sessionId }));
    } catch {
      // Keep previous list on transient network error.
    } finally {
      inFlightRef.current = false;
      if (!silent) setLoading(false);
    }
  }, [ctx, sessionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useWalkthroughAutoRefresh(sessionId, inFlightRef, lastRefreshAtRef, refresh);

  return { planCycles, items, loading, enabled, selectedId, setSelectedId, refresh };
}

function resolveActiveEntry(items, selectedId) {
  return items.find(it => it.id === selectedId) ?? items[0] ?? null;
}

function WalkthroughBody({ enabled, active, linkedPlan, viewPlan, onOpenPlan, onBack, planToggleRef,
  onOpenFilePath, onOpenLink, workspaceCwd, PlanDocument, articleRef, labels, t }) {
  if (!enabled) {
    return <div className="dbp-status" role="status"><p>{t('wtDisabled')}</p></div>;
  }
  if (!active) {
    return (
      <div className="dbp-status" role="status">
        <span className="dbp-status-label">{t('wtEmptyTitle')}</span>
        <p>{t('wtEmptyHint')}</p>
      </div>
    );
  }
  const markdown = viewPlan ? linkedPlan.markdown : active.summaryMarkdown;
  return (
    <div className="dbp-wt-body">
      {viewPlan ? (
        <div className="dbp-wt-meta">
          <button type="button" ref={planToggleRef} className="dbp-code-btn" onClick={onBack}>{t('wtBackToReport')}</button>
          <span className="dbp-wt-pill" data-tone="plan">
            {t('wtLinkedPlan', { title: linkedPlan.title || active.planRef.title, rev: linkedPlan.rev })}
          </span>
        </div>
      ) : <>
        <WalkthroughMetaBar entry={active} t={t} canOpenPlan={Boolean(linkedPlan && PlanDocument)}
          onOpenPlan={onOpenPlan} planToggleRef={planToggleRef} />
        <div className="dbp-wt-facts">
          <WalkthroughFileChips files={active.files} onOpenFile={onOpenFilePath} t={t} />
          <WalkthroughCommands commands={active.commands} t={t} />
        </div>
      </>}
      {PlanDocument && Boolean(markdown?.trim()) && (
        <PlanDocument
          key={viewPlan ? `${active.id}:plan` : active.id}
          articleRef={articleRef}
          markdown={markdown}
          visible
          openFile={onOpenLink}
          scrollToFragment={NOOP_SCROLL_TO_FRAGMENT}
          workspaceCwd={workspaceCwd}
          codeLabels={labels.codeLabels}
          mermaidLabels={labels.mermaidLabels}
          previewLabels={labels.previewLabels}
          tableLabel={t('table')}
          footnotesLabel={t('footnotes')}
          fileErrorLabel={t('fileUnavailable')}
        />
      )}
    </div>
  );
}

const NOOP_SCROLL_TO_FRAGMENT = () => false;

function buildWorkspaceLinkOpener(betterSidebar, sessionId, createFileOpener) {
  if (!sessionId || typeof betterSidebar?.openFile !== 'function') {
    return () => { /* Better Sidebar openFile unavailable. */ };
  }
  if (typeof createFileOpener === 'function') {
    const opener = createFileOpener(betterSidebar, sessionId);
    return link => { if (link?.path) opener?.(link); };
  }
  return (link) => {
    if (!link?.path) return;
    const opts = link.line === undefined
      ? undefined
      : (link.lineEnd === undefined ? { line: link.line } : { line: link.line, lineEnd: link.lineEnd });
    betterSidebar.openFile({ sessionId }, link.path, undefined, opts);
  };
}

function useWalkthroughCopy(active) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const onCopy = useCallback(() => {
    const md = buildWalkthroughExportMarkdown(active);
    if (!md || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(md).then(() => {
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1400);
    }).catch(() => undefined);
  }, [active]);

  return { copied, onCopy };
}

function useWalkthroughActions(betterSidebar, sessionId, active, createFileOpener) {
  const { copied, onCopy } = useWalkthroughCopy(active);
  const openWorkspaceLink = useMemo(
    () => buildWorkspaceLinkOpener(betterSidebar, sessionId, createFileOpener),
    [betterSidebar, sessionId, createFileOpener],
  );
  const openFilePath = useCallback((relPath) => {
    if (relPath) openWorkspaceLink({ path: relPath });
  }, [openWorkspaceLink]);

  return { copied, openFilePath, openWorkspaceLink, onCopy };
}

export function WalkthroughTabView({
  ctx,
  sessionId,
  betterSidebar,
  workspaceCwd,
  PlanDocument,
  installPlanStyles,
  createFileOpener,
  labels,
  t,
}) {
  installPlanStyles?.();
  useEffect(() => {
    installPlanStyles?.();
  }, [installPlanStyles]);
  const [openedPlan, setOpenedPlan] = useState(null);
  const pinnedEntryId = openedPlan?.sessionId === sessionId ? openedPlan.entryId : '';
  const data = useWalkthroughData(ctx, sessionId, pinnedEntryId);
  const articleRef = useRef(null);
  const activeId = pinnedEntryId || data.selectedId;
  const active = useMemo(() => resolveActiveEntry(data.items, activeId), [data.items, activeId]);
  const actions = useWalkthroughActions(betterSidebar, sessionId, active, createFileOpener);
  const planToggleRef = useRef(null);
  const focusPlanToggle = useRef(false);
  const linkedPlan = resolveWalkthroughPlan(data.planCycles, active?.planRef);
  const viewPlan = Boolean(linkedPlan && pinnedEntryId === active?.id);
  useEffect(() => {
    if (!focusPlanToggle.current) return;
    focusPlanToggle.current = false;
    planToggleRef.current?.focus();
  }, [viewPlan]);

  return (
    <section className="dbp-preview dbp-wt-view" aria-label={t('wtTabTitle')}>
      <WalkthroughToolbar
        items={data.items}
        selectedId={active?.id ?? ''}
        onSelect={id => { setOpenedPlan(null); data.setSelectedId(id); }}
        onRefresh={() => { void data.refresh(); }}
        onCopy={actions.onCopy}
        copied={actions.copied}
        loading={data.loading}
        t={t}
      />
      <WalkthroughBody
        enabled={data.enabled}
        active={active}
        linkedPlan={linkedPlan}
        viewPlan={viewPlan}
        planToggleRef={planToggleRef}
        onOpenPlan={() => { focusPlanToggle.current = true; setOpenedPlan({ sessionId, entryId: active.id }); }}
        onBack={() => { focusPlanToggle.current = true; setOpenedPlan(null); }}
        onOpenFilePath={actions.openFilePath}
        onOpenLink={actions.openWorkspaceLink}
        workspaceCwd={workspaceCwd}
        PlanDocument={PlanDocument}
        articleRef={articleRef}
        labels={labels}
        t={t}
      />
    </section>
  );
}

function WalkthroughIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 4h10M3 8h7M3 12h5m4.5-1.5 1.25 1.25L15 9.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function registerWalkthroughTab(scope, betterSidebar, deps) {
  if (typeof betterSidebar?.registerTab !== 'function') {
    return () => { /* Better Sidebar registerTab unavailable. */ };
  }
  const t = scope.locale.bind(deps.locale);
  const labels = {
    codeLabels: deps.buildCodeLabels(t),
    mermaidLabels: deps.buildMermaidLabels(t),
    previewLabels: deps.buildPreviewLabels(t),
  };
  const WalkthroughTabComponent = (tabProps) => {
    const sessionId = tabProps?.scope?.sessionId ?? tabProps?.sessionId ?? '';
    const cwd = deps.sessionCwdOf(scope, sessionId);
    return (
      <PluginErrorBoundary
        resetKey={sessionId}
        surfaceId="better-plan:walkthrough"
        labels={readPreviewFailureLabels(t)}
      >
        <WalkthroughTabView
          key={sessionId}
          ctx={scope}
          sessionId={sessionId}
          betterSidebar={betterSidebar}
          workspaceCwd={cwd}
          PlanDocument={deps.PlanDocument}
          installPlanStyles={deps.installPlanStyles}
          createFileOpener={deps.createWorkspaceFileOpener}
          labels={labels}
          t={t}
        />
      </PluginErrorBoundary>
    );
  };
  const dispose = betterSidebar.registerTab({
    id: WALKTHROUGH_TAB_ID,
    kind: WALKTHROUGH_TAB_ID,
    title: () => t('wtTabTitle'),
    description: () => t('wtTabDesc'),
    icon: size => <WalkthroughIcon size={size} />,
    single: true,
    order: 60,
    component: WalkthroughTabComponent,
  });
  return () => {
    if (typeof dispose === 'function') dispose();
  };
}
