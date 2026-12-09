import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type BatchRuleItem,
  type CapabilityKind,
  type ControlStateSnapshot,
  type ScopeLevel,
  type ToolEntryView,
  type TriState,
  type WorkspaceSummary,
} from '../../shared/types.js';
import { type ControlApiClient } from '../api.js';
import { purposeLabel, translate, type UiLang } from '../i18n.js';
import { TriStateControl } from './TriStateControl.js';

type ActiveTab = 'tools' | 'mcp' | 'skills';
type FilterMode = 'all' | 'overridden' | 'disabled';

/**
 * Groups start collapsed. A key the user toggled keeps that choice; otherwise the
 * active search query or state filter opens the group so hits are visible at once.
 */
export function resolveGroupOpen(
  expanded: Readonly<Record<string, boolean>>,
  key: string,
  autoExpand: boolean,
): boolean {
  return expanded[key] ?? autoExpand;
}

/**
 * Only reuse `snapshot.workspaceKey` when the snapshot belongs to the active session,
 * preventing stale workspace fallback while switching between sessions.
 */
export function resolveEffectiveWorkspace(
  workspacePath: string | undefined,
  sessionId: string | undefined,
  snapshot: Pick<ControlStateSnapshot, 'sessionId' | 'workspaceKey'> | null,
): string | undefined {
  if (workspacePath) return workspacePath;
  if (!snapshot) return undefined;
  if ((snapshot.sessionId ?? undefined) !== (sessionId ?? undefined)) {
    return undefined;
  }
  return snapshot.workspaceKey;
}

export interface CapabilityPanelProps {
  api: ControlApiClient;
  mode: 'sidebar' | 'settings';
  lang: UiLang;
  /** Controlled scope in settings mode; initial scope hint in sidebar mode. */
  scope?: ScopeLevel;
  sessionId?: string;
  workspacePath?: string;
  visible?: boolean;
  initialSnapshot?: ControlStateSnapshot;
  refreshTick?: number;
  onWorkspacesUpdated?: (workspaces: WorkspaceSummary[]) => void;
}

export function CapabilityPanel({
  api,
  mode,
  lang,
  scope: controlledScope,
  sessionId,
  workspacePath,
  visible = true,
  initialSnapshot,
  refreshTick = 0,
  onWorkspacesUpdated,
}: CapabilityPanelProps) {
  const [sidebarScope, setSidebarScope] = useState<ScopeLevel>(
    sessionId ? 'session' : workspacePath ? 'workspace' : 'global',
  );
  const activeScope: ScopeLevel =
    mode === 'settings' ? (controlledScope ?? 'global') : sidebarScope;

  const [tab, setTab] = useState<ActiveTab>('tools');
  const [query, setQuery] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [snapshot, setSnapshot] = useState<ControlStateSnapshot | null>(initialSnapshot ?? null);
  const [loading, setLoading] = useState(!initialSnapshot);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only keys the user toggled explicitly; every other group follows the default (collapsed).
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mutatingRef = useRef(false);
  const mountedRef = useRef(true);
  const prevSessionIdRef = useRef(sessionId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      if (!initialSnapshot) {
        setSnapshot(null);
      }
    }
  }, [sessionId, initialSnapshot]);

  // Sync sidebar default scope when switching into a session
  useEffect(() => {
    if (mode !== 'sidebar') return;
    if (!sessionId && sidebarScope === 'session') {
      setSidebarScope(workspacePath ? 'workspace' : 'global');
    }
  }, [mode, sessionId, workspacePath, sidebarScope]);

  const effectiveWorkspace = resolveEffectiveWorkspace(workspacePath, sessionId, snapshot);
  const activeScopeId =
    activeScope === 'session'
      ? sessionId
      : activeScope === 'workspace'
        ? effectiveWorkspace
        : undefined;

  const loadSnapshot = useCallback(async () => {
    if (!visible) return;
    const seq = ++loadSeqRef.current;
    abortRef.current?.abort();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current = controller;
    setError(null);
    try {
      const next = await api.getState({
        scope: activeScope,
        ...(sessionId ? { sessionId } : {}),
        ...(workspacePath ? { workspace: workspacePath } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!mountedRef.current || seq !== loadSeqRef.current || controller?.signal.aborted) {
        return;
      }
      setSnapshot(next);
      onWorkspacesUpdated?.(next.workspaces);
    } catch (err) {
      if (
        !mountedRef.current ||
        seq !== loadSeqRef.current ||
        controller?.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setLoading(false);
      }
    }
  }, [api, activeScope, sessionId, workspacePath, visible, onWorkspacesUpdated]);

  useEffect(() => {
    if (initialSnapshot && refreshTick === 0) return;
    setLoading(true);
    void loadSnapshot();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadSnapshot, initialSnapshot, refreshTick]);

  const runMutation = async (action: () => Promise<void>) => {
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
      await loadSnapshot();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      mutatingRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleSetRuleRef = useRef<(kind: CapabilityKind, name: string, state: TriState) => void>(() => {
    /* replaced below */
  });
  handleSetRuleRef.current = (kind: CapabilityKind, name: string, state: TriState) => {
    void runMutation(() =>
      api.setRule({
        scope: activeScope,
        ...(activeScopeId ? { scopeId: activeScopeId } : {}),
        kind,
        name,
        state,
      }),
    );
  };
  const handleSetRule = useCallback((kind: CapabilityKind, name: string, state: TriState) => {
    handleSetRuleRef.current(kind, name, state);
  }, []);

  const handleBatch = (items: BatchRuleItem[]) => {
    if (items.length === 0) return Promise.resolve();
    return runMutation(() =>
      api.setBatch({
        scope: activeScope,
        ...(activeScopeId ? { scopeId: activeScopeId } : {}),
        items,
      }),
    );
  };

  const handleResetScope = (kind?: CapabilityKind) =>
    runMutation(() =>
      api.resetScope({
        scope: activeScope,
        ...(activeScopeId ? { scopeId: activeScopeId } : {}),
        ...(kind ? { kind } : {}),
      }),
    );

  /** Tool rows are shared by the flat single-category group and the nested subgroup. */
  const renderToolRows = (tools: readonly ToolEntryView[]) =>
    tools.map((tool) => (
      <div key={tool.name} className="dtc-row" data-enabled={tool.state.effective}>
        <div className="dtc-row-info">
          <div className="dtc-row-title">
            <span className="dtc-dot" data-enabled={tool.state.effective} />
            <span className="dtc-code" title={tool.name}>
              {tool.name}
            </span>
          </div>
          {tool.description ? (
            <span className="dtc-desc" title={tool.description}>
              {tool.description}
            </span>
          ) : null}
        </div>
        <TriStateControl
          state={tool.state}
          scope={activeScope}
          lang={lang}
          disabled={busy || scopeDisabled}
          itemKind="tool"
          itemName={tool.name}
          onSetRule={handleSetRule}
        />
      </div>
    ));

  const lowerQuery = query.trim().toLowerCase();

  // Groups start collapsed; searching or filtering opens the matching ones.
  const autoExpand = lowerQuery !== '' || filterMode !== 'all';

  const isGroupOpen = (key: string): boolean => resolveGroupOpen(expanded, key, autoExpand);

  const toggleGroup = (key: string) => {
    const next = !isGroupOpen(key);
    setExpanded((prev) => ({ ...prev, [key]: next }));
  };

  const matchesStateFilter = useCallback(
    (effective: boolean, localState: TriState) => {
      if (filterMode === 'overridden') return localState !== 'inherit';
      if (filterMode === 'disabled') return !effective;
      return true;
    },
    [filterMode],
  );

  const filteredToolGroups = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.toolGroups
      .map((pg) => {
        const pluginLabel = lang === 'zh' ? pg.pluginLabelZh : pg.pluginLabelEn;
        const pluginMatches =
          lowerQuery !== '' &&
          (pluginLabel.toLowerCase().includes(lowerQuery) ||
            pg.pluginId.toLowerCase().includes(lowerQuery));

        const purposes = pg.purposes
          .map((purpose) => {
            // A single-purpose group renders flat, so its label is not on screen to match.
            const pLabel = purposeLabel(purpose.purposeId, lang).toLowerCase();
            const purposeMatches =
              lowerQuery !== '' && pg.purposes.length > 1 && pLabel.includes(lowerQuery);

            const tools = purpose.tools.filter((tool) => {
              if (!matchesStateFilter(tool.state.effective, tool.state.localState)) {
                return false;
              }
              if (!lowerQuery || pluginMatches || purposeMatches) return true;
              return (
                tool.name.toLowerCase().includes(lowerQuery) ||
                tool.description.toLowerCase().includes(lowerQuery)
              );
            });

            return { ...purpose, tools };
          })
          .filter((p) => p.tools.length > 0);

        return { ...pg, purposes };
      })
      .filter((pg) => pg.purposes.length > 0);
  }, [snapshot, lang, lowerQuery, matchesStateFilter]);

  const filteredMcpServers = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.mcpServers
      .map((srv) => {
        const serverMatches =
          !lowerQuery || srv.server.toLowerCase().includes(lowerQuery);
        const tools = srv.tools.filter((t) => {
          if (!matchesStateFilter(t.state.effective, t.state.localState)) {
            return false;
          }
          if (serverMatches) return true;
          return (
            t.toolName.toLowerCase().includes(lowerQuery) ||
            t.fullName.toLowerCase().includes(lowerQuery) ||
            t.description.toLowerCase().includes(lowerQuery)
          );
        });
        const keepServer =
          tools.length > 0 ||
          (serverMatches &&
            matchesStateFilter(srv.state.effective, srv.state.localState) &&
            srv.tools.length === 0);
        return keepServer ? { ...srv, tools } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [snapshot, lowerQuery, matchesStateFilter]);

  const filteredSkills = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.skills.filter((s) => {
      if (!matchesStateFilter(s.state.effective, s.state.localState)) return false;
      if (!lowerQuery) return true;
      return (
        s.name.toLowerCase().includes(lowerQuery) ||
        s.description.toLowerCase().includes(lowerQuery) ||
        s.provider.toLowerCase().includes(lowerQuery)
      );
    });
  }, [snapshot, lowerQuery, matchesStateFilter]);

  const scopeDisabled =
    (activeScope === 'session' && !sessionId) ||
    (activeScope === 'workspace' && !effectiveWorkspace);

  return (
    <div className="dtc-root">
      <div className="dtc-header">
        <div className="dtc-scope-row">
          {mode === 'sidebar' ? (
            <div className="dtc-segmented" role="tablist">
              <button
                type="button"
                className="dtc-seg-btn"
                data-active={activeScope === 'session'}
                disabled={!sessionId}
                onClick={() => setSidebarScope('session')}
              >
                {translate(lang, 'scope.session')}
              </button>
              <button
                type="button"
                className="dtc-seg-btn"
                data-active={activeScope === 'workspace'}
                disabled={!effectiveWorkspace}
                onClick={() => setSidebarScope('workspace')}
              >
                {translate(lang, 'scope.workspace')}
              </button>
              <button
                type="button"
                className="dtc-seg-btn"
                data-active={activeScope === 'global'}
                onClick={() => setSidebarScope('global')}
              >
                {translate(lang, 'scope.global')}
              </button>
            </div>
          ) : (
            <div className="dtc-meta-bar">
              <span className="dtc-pill" data-tone="accent">
                {activeScope === 'global'
                  ? translate(lang, 'scope.global')
                  : snapshot?.workspaceDisplayName || effectiveWorkspace || translate(lang, 'scope.workspace')}
              </span>
              {activeScope === 'workspace' && effectiveWorkspace ? (
                <span className="dtc-desc" title={effectiveWorkspace}>
                  {effectiveWorkspace}
                </span>
              ) : null}
            </div>
          )}

          <div className="dtc-group-actions">
            <button
              type="button"
              className="dtc-btn dtc-btn-xs"
              disabled={busy}
              onClick={() => void loadSnapshot()}
            >
              {translate(lang, 'action.refresh')}
            </button>
            <button
              type="button"
              className="dtc-btn dtc-btn-xs"
              disabled={busy || scopeDisabled}
              onClick={() => void handleResetScope()}
            >
              {translate(lang, 'action.resetScope')}
            </button>
          </div>
        </div>

        {mode === 'sidebar' ? (
          <div className="dtc-meta-bar">
            {snapshot?.workspaceDisplayName ? (
              <span className="dtc-pill" title={snapshot.workspaceKey}>
                {snapshot.workspaceDisplayName}
              </span>
            ) : null}
            {snapshot && snapshot.parentSessionIds.length > 0 ? (
              <span className="dtc-pill" data-tone="amber">
                {translate(lang, 'scope.subagentBadge')} ({snapshot.parentSessionIds.length})
              </span>
            ) : null}
            {!sessionId ? (
              <span>{translate(lang, 'scope.noSession')}</span>
            ) : activeScope === 'workspace' && !effectiveWorkspace ? (
              <span>{translate(lang, 'scope.noWorkspace')}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="dtc-tabs" role="tablist">
        <button
          type="button"
          className="dtc-tab"
          data-active={tab === 'tools'}
          onClick={() => setTab('tools')}
        >
          <span>{translate(lang, 'tab.tools')}</span>
          <span className="dtc-tab-count">
            {snapshot ? `${snapshot.counts.tools.enabled}/${snapshot.counts.tools.total}` : '—'}
          </span>
        </button>
        <button
          type="button"
          className="dtc-tab"
          data-active={tab === 'mcp'}
          onClick={() => setTab('mcp')}
        >
          <span>{translate(lang, 'tab.mcp')}</span>
          <span className="dtc-tab-count">
            {snapshot
              ? `${snapshot.counts.mcpServers.enabled}/${snapshot.counts.mcpServers.total}`
              : '—'}
          </span>
        </button>
        <button
          type="button"
          className="dtc-tab"
          data-active={tab === 'skills'}
          onClick={() => setTab('skills')}
        >
          <span>{translate(lang, 'tab.skills')}</span>
          <span className="dtc-tab-count">
            {snapshot ? `${snapshot.counts.skills.enabled}/${snapshot.counts.skills.total}` : '—'}
          </span>
        </button>
      </div>

      <div className="dtc-toolbar">
        <input
          type="search"
          className="dtc-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={translate(lang, 'search.placeholder')}
        />
        <div className="dtc-segmented">
          {(['all', 'overridden', 'disabled'] as const).map((m) => (
            <button
              key={m}
              type="button"
              className="dtc-seg-btn"
              data-active={filterMode === m}
              onClick={() => setFilterMode(m)}
            >
              {translate(lang, `filter.${m}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="dtc-body">
        {error ? (
          <div className="dtc-banner" style={{ color: 'var(--dtc-red)' }}>
            {translate(lang, 'status.error')}: {error}
          </div>
        ) : null}

        {loading && !snapshot ? (
          <div className="dtc-empty">{translate(lang, 'status.loading')}</div>
        ) : null}

        {snapshot && tab === 'tools' ? (
          filteredToolGroups.length === 0 ? (
            <div className="dtc-empty">{translate(lang, 'empty.tools')}</div>
          ) : (
            filteredToolGroups.map((pg) => {
              const pluginKey = `plugin:${pg.pluginId}`;
              const isCollapsed = !isGroupOpen(pluginKey);
              const allTools = pg.purposes.flatMap((p) => p.tools);
              const pluginLabel = lang === 'zh' ? pg.pluginLabelZh : pg.pluginLabelEn;

              return (
                <div key={pg.pluginId} className="dtc-group">
                  <div className="dtc-group-head" data-collapsed={isCollapsed}>
                    <button
                      type="button"
                      className="dtc-group-toggle"
                      onClick={() => toggleGroup(pluginKey)}
                    >
                      <span className="dtc-chevron" data-open={!isCollapsed}>
                        ▶
                      </span>
                      <span>{pluginLabel}</span>
                      <span className="dtc-pill" data-tone={pg.pluginBuiltin ? undefined : 'accent'}>
                        {translate(lang, pg.pluginBuiltin ? 'plugin.builtin' : 'plugin.thirdParty')}
                      </span>
                      <span className="dtc-tab-count">
                        {pg.enabledCount}/{pg.totalCount}
                      </span>
                    </button>

                    <div className="dtc-group-actions dtc-batch-actions">
                      <button
                        type="button"
                        className="dtc-btn dtc-btn-xs"
                        disabled={busy || scopeDisabled}
                        onClick={() =>
                          void handleBatch(
                            allTools.map((t) => ({ kind: 'tool', name: t.name, state: 'allow' })),
                          )
                        }
                      >
                        {translate(lang, 'batch.allowAll')}
                      </button>
                      <button
                        type="button"
                        className="dtc-btn dtc-btn-xs"
                        disabled={busy || scopeDisabled}
                        onClick={() =>
                          void handleBatch(
                            allTools.map((t) => ({ kind: 'tool', name: t.name, state: 'deny' })),
                          )
                        }
                      >
                        {translate(lang, 'batch.denyAll')}
                      </button>
                      <button
                        type="button"
                        className="dtc-btn dtc-btn-xs"
                        disabled={busy || scopeDisabled}
                        onClick={() =>
                          void handleBatch(
                            allTools.map((t) => ({ kind: 'tool', name: t.name, state: 'inherit' })),
                          )
                        }
                      >
                        {translate(lang, 'batch.reset')}
                      </button>
                    </div>
                  </div>

                  {!isCollapsed
                    ? pg.purposes.map((purpose) => {
                        // One category needs no header of its own: render its rows flat.
                        if (pg.purposes.length === 1) {
                          return (
                            <div key={purpose.purposeId} className="dtc-subgroup" data-flat="true">
                              {renderToolRows(purpose.tools)}
                            </div>
                          );
                        }

                        const subKey = `${pluginKey}:${purpose.purposeId}`;
                        const subCollapsed = !isGroupOpen(subKey);

                        return (
                          <div key={purpose.purposeId} className="dtc-subgroup">
                            <div className="dtc-subgroup-head" data-collapsed={subCollapsed}>
                              <button
                                type="button"
                                className="dtc-subgroup-title"
                                onClick={() => toggleGroup(subKey)}
                              >
                                <span className="dtc-chevron" data-open={!subCollapsed}>
                                  ▶
                                </span>
                                <span>{purposeLabel(purpose.purposeId, lang)}</span>
                                <span className="dtc-tab-count">
                                  {purpose.enabledCount}/{purpose.totalCount}
                                </span>
                              </button>
                              <div className="dtc-group-actions dtc-batch-actions">
                                <button
                                  type="button"
                                  className="dtc-btn dtc-btn-xs"
                                  disabled={busy || scopeDisabled}
                                  onClick={() =>
                                    void handleBatch(
                                      purpose.tools.map((t) => ({
                                        kind: 'tool',
                                        name: t.name,
                                        state: 'allow',
                                      })),
                                    )
                                  }
                                >
                                  {translate(lang, 'batch.allowAll')}
                                </button>
                                <button
                                  type="button"
                                  className="dtc-btn dtc-btn-xs"
                                  disabled={busy || scopeDisabled}
                                  onClick={() =>
                                    void handleBatch(
                                      purpose.tools.map((t) => ({
                                        kind: 'tool',
                                        name: t.name,
                                        state: 'deny',
                                      })),
                                    )
                                  }
                                >
                                  {translate(lang, 'batch.denyAll')}
                                </button>
                                <button
                                  type="button"
                                  className="dtc-btn dtc-btn-xs"
                                  disabled={busy || scopeDisabled}
                                  onClick={() =>
                                    void handleBatch(
                                      purpose.tools.map((t) => ({
                                        kind: 'tool',
                                        name: t.name,
                                        state: 'inherit',
                                      })),
                                    )
                                  }
                                >
                                  {translate(lang, 'batch.reset')}
                                </button>
                              </div>
                            </div>

                            {!subCollapsed ? renderToolRows(purpose.tools) : null}
                          </div>
                        );
                      })
                    : null}
                </div>
              );
            })
          )
        ) : null}

        {snapshot && tab === 'mcp' ? (
          filteredMcpServers.length === 0 ? (
            <div className="dtc-empty">{translate(lang, 'empty.mcp')}</div>
          ) : (
            filteredMcpServers.map((srv) => {
              const srvKey = `mcp:${srv.server}`;
              const isCollapsed = !isGroupOpen(srvKey);

              return (
                <div key={srv.server} className="dtc-group">
                  <div className="dtc-group-head" data-collapsed={isCollapsed}>
                    <button
                      type="button"
                      className="dtc-group-toggle"
                      onClick={() => toggleGroup(srvKey)}
                    >
                      <span className="dtc-chevron" data-open={!isCollapsed}>
                        ▶
                      </span>
                      <span className="dtc-dot" data-enabled={srv.state.effective} />
                      <span>{srv.server}</span>
                      <span className="dtc-tab-count">
                        {srv.enabledCount}/{srv.totalCount}
                      </span>
                    </button>

                    <div className="dtc-group-actions">
                      {srv.tools.length > 0 ? (
                        <button
                          type="button"
                          className="dtc-btn dtc-btn-xs dtc-batch-actions"
                          disabled={busy || scopeDisabled}
                          onClick={() =>
                            void handleBatch(
                              srv.tools.map((t) => ({
                                kind: 'mcpTool',
                                name: t.fullName,
                                state: 'inherit',
                              })),
                            )
                          }
                        >
                          {translate(lang, 'mcp.resetTools')}
                        </button>
                      ) : null}
                      <TriStateControl
                        state={srv.state}
                        scope={activeScope}
                        lang={lang}
                        disabled={busy || scopeDisabled}
                        itemKind="mcpServer"
                        itemName={srv.server}
                        onSetRule={handleSetRule}
                      />
                    </div>
                  </div>

                  {!isCollapsed ? (
                    srv.tools.length === 0 ? (
                      <div className="dtc-row" data-flat="true">
                        <span className="dtc-desc">{translate(lang, 'mcp.noTools')}</span>
                      </div>
                    ) : (
                      srv.tools.map((tool) => (
                        <div
                          key={tool.fullName}
                          className="dtc-row"
                          data-enabled={tool.state.effective}
                        >
                          <div className="dtc-row-info">
                            <div className="dtc-row-title">
                              <span className="dtc-dot" data-enabled={tool.state.effective} />
                              <span className="dtc-code" title={tool.fullName}>
                                {tool.toolName}
                              </span>
                            </div>
                            {tool.description ? (
                              <span className="dtc-desc" title={tool.description}>
                                {tool.description}
                              </span>
                            ) : null}
                          </div>
                          <TriStateControl
                            state={tool.state}
                            scope={activeScope}
                            lang={lang}
                            disabled={busy || scopeDisabled}
                            itemKind="mcpTool"
                            itemName={tool.fullName}
                            onSetRule={handleSetRule}
                          />
                        </div>
                      ))
                    )
                  ) : null}
                </div>
              );
            })
          )
        ) : null}

        {snapshot && tab === 'skills' ? (
          <>
            <div className="dtc-banner" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span>{translate(lang, 'skills.hint')}</span>
              {filteredSkills.length > 0 ? (
                <div className="dtc-group-actions">
                  <button
                    type="button"
                    className="dtc-btn dtc-btn-xs"
                    disabled={busy || scopeDisabled}
                    onClick={() =>
                      void handleBatch(
                        filteredSkills.map((s) => ({ kind: 'skill', name: s.name, state: 'allow' })),
                      )
                    }
                  >
                    {translate(lang, 'batch.allowAll')}
                  </button>
                  <button
                    type="button"
                    className="dtc-btn dtc-btn-xs"
                    disabled={busy || scopeDisabled}
                    onClick={() =>
                      void handleBatch(
                        filteredSkills.map((s) => ({ kind: 'skill', name: s.name, state: 'deny' })),
                      )
                    }
                  >
                    {translate(lang, 'batch.denyAll')}
                  </button>
                  <button
                    type="button"
                    className="dtc-btn dtc-btn-xs"
                    disabled={busy || scopeDisabled}
                    onClick={() =>
                      void handleBatch(
                        filteredSkills.map((s) => ({
                          kind: 'skill',
                          name: s.name,
                          state: 'inherit',
                        })),
                      )
                    }
                  >
                    {translate(lang, 'batch.reset')}
                  </button>
                </div>
              ) : null}
            </div>

            {filteredSkills.length === 0 ? (
              <div className="dtc-empty">{translate(lang, 'empty.skills')}</div>
            ) : (
              <div className="dtc-group">
                {filteredSkills.map((skill) => (
                  <div
                    key={skill.name}
                    className="dtc-row"
                    data-flat="true"
                    data-enabled={skill.state.effective}
                  >
                    <div className="dtc-row-info">
                      <div className="dtc-row-title">
                        <span className="dtc-dot" data-enabled={skill.state.effective} />
                        <span className="dtc-code" title={skill.name}>
                          {skill.name}
                        </span>
                        <span className="dtc-pill">{skill.source}</span>
                      </div>
                      {skill.description ? (
                        <span className="dtc-desc" title={skill.description}>
                          {skill.description}
                        </span>
                      ) : null}
                    </div>
                    <TriStateControl
                      state={skill.state}
                      scope={activeScope}
                      lang={lang}
                      disabled={busy || scopeDisabled}
                      itemKind="skill"
                      itemName={skill.name}
                      onSetRule={handleSetRule}
                    />
                  </div>
                ))}
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
