import { useCallback, useEffect, useRef, useState } from 'react';
import { CountdownBadge } from './shared.jsx';
import { LinkedSessionChips } from './orch-session-units.jsx';
import { OrchNodeActions } from './OrchNodeActions.jsx';
import { MetroLineageStage } from './MetroLineageStage.jsx';
import { SynapseConstellationStage } from './SynapseConstellationStage.jsx';

function useContainerMetrics(containerRef, defaultW = 620, defaultH = 256) {
  const [size, setSize] = useState({ w: defaultW, h: defaultH });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const sync = () => {
      const w = Math.round(el.clientWidth || defaultW);
      const h = Math.round(el.clientHeight || defaultH);
      if (w > 100) {
        setSize(prev => (Math.abs(prev.w - w) <= 1 && Math.abs(prev.h - h) <= 1 ? prev : { w, h }));
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef, defaultW, defaultH]);

  return size;
}

function useOrchSelection(model) {
  const [hoveredId, setHoveredId] = useState('');
  const [lockedId, setLockedId] = useState('');
  const [archiveIdx, setArchiveIdx] = useState(0);
  const lockedIdRef = useRef(lockedId);
  lockedIdRef.current = lockedId;
  const archiveIdxRef = useRef(archiveIdx);
  archiveIdxRef.current = archiveIdx;

  useEffect(() => {
    if (lockedId && !model.byId.has(lockedId)) {
      setLockedId('');
      setArchiveIdx(0);
    }
  }, [lockedId, model.byId]);

  const activeId = lockedId || hoveredId || 'main:hub';
  const rawActiveNode = model.byId.get(activeId) || model.mainNode;
  const isLocked = Boolean(lockedId && model.byId.has(lockedId));

  const bindItemEvents = useCallback((node, onDoubleOpen) => ({
    onMouseEnter: () => {
      if (!lockedIdRef.current) setHoveredId(node.id);
    },
    onMouseLeave: () => {
      if (!lockedIdRef.current) setHoveredId(prev => (prev === node.id ? '' : prev));
    },
    onClick: (ev) => {
      ev.stopPropagation();
      if (node.kind === 'placeholder') {
        onDoubleOpen?.(node);
        return;
      }
      setArchiveIdx(0);
      setLockedId(prev => (prev === node.id ? '' : node.id));
    },
    onDoubleClick: (ev) => {
      ev.stopPropagation();
      if (node.kind === 'archive' && Array.isArray(node.archivedItems) && node.archivedItems.length > 0) {
        const picked = (lockedIdRef.current === node.id && node.archivedItems[archiveIdxRef.current])
          ? node.archivedItems[archiveIdxRef.current]
          : node.archivedItems[0];
        onDoubleOpen?.(picked);
      } else {
        onDoubleOpen?.(node);
      }
    },
    onKeyDown: (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        setArchiveIdx(0);
        setLockedId(prev => (prev === node.id ? '' : node.id));
      }
    },
  }), []);

  return {
    activeId,
    rawActiveNode,
    isLocked,
    hoveredId,
    lockedId,
    setLockedId,
    archiveIdx,
    setArchiveIdx,
    bindItemEvents,
  };
}

function OrchHudBar({
  t,
  busy,
  selection,
  superviseState,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
  onEnterDomain,
  onOpenNode,
}) {
  const { rawActiveNode, isLocked, setLockedId, archiveIdx, setArchiveIdx } = selection;
  const isArchive = rawActiveNode?.kind === 'archive' && Array.isArray(rawActiveNode.archivedItems);
  const effectiveNode = isArchive
    ? (rawActiveNode.archivedItems[archiveIdx] || rawActiveNode.archivedItems[0] || rawActiveNode)
    : rawActiveNode;

  return (
    <div
      className="dad-hud-bar"
      data-role={effectiveNode.role || 'main'}
      data-state={effectiveNode.visualState || 'main-idle'}
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <div className="dad-space-between">
        <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
          <span className="dad-sdot" data-tone={effectiveNode.dotTone || 'idle'} />
          {effectiveNode.badgeLabel && (
            <span
              className="dad-role-badge"
              data-role={effectiveNode.role || 'main'}
              data-state={effectiveNode.visualState || 'main-idle'}
            >
              {effectiveNode.badgeLabel}
            </span>
          )}
          <span className="dad-label dad-truncate" title={effectiveNode.title}>
            {effectiveNode.shortTitle || effectiveNode.title}
          </span>
          {effectiveNode.isCurrentSession && (
            <span className="dad-hud-lock-tag">{t('sessionPickerCurrentTag')}</span>
          )}
          {isLocked && <span className="dad-hud-lock-tag">{t('orchHudLocked')}</span>}
        </div>

        <OrchNodeActions
          t={t}
          busy={busy}
          node={effectiveNode}
          superviseState={superviseState}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
          onCancelPendingHandoff={onCancelPendingHandoff}
          onCopyActionText={onCopyActionText}
          onEnterDomain={onEnterDomain}
          onOpenNode={onOpenNode}
          onClose={isLocked ? () => setLockedId('') : undefined}
        />
      </div>

      <div className="dad-subtle dad-truncate" title={effectiveNode.detail || effectiveNode.sub}>
        {effectiveNode.countdownAt ? (
          <>
            <CountdownBadge targetAt={effectiveNode.countdownAt} />
            {effectiveNode.countdownSuffix}
          </>
        ) : (
          effectiveNode.detail || effectiveNode.sub
        )}
      </div>

      {Array.isArray(effectiveNode.participantSessions) && effectiveNode.participantSessions.length > 0 && (
        <LinkedSessionChips t={t} sessions={effectiveNode.participantSessions} />
      )}

      {isArchive && rawActiveNode.archivedItems.length > 1 && (
        <div className="dad-hud-archive-strip">
          {rawActiveNode.archivedItems.map((archItem, idx) => (
            <button
              key={archItem.id}
              type="button"
              className="dad-role-chip"
              data-selected={String(idx === archiveIdx)}
              onClick={() => setArchiveIdx(idx)}
            >
              <span className="dad-truncate" style={{ maxInlineSize: 140 }}>
                {archItem.shortTitle}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function NovelOrchestrationSurface({
  mode,
  t,
  busy,
  model,
  superviseState,
  initialFocusedDomainId = '',
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
  onOpenNode,
}) {
  const stageRef = useRef(null);
  const stageSize = useContainerMetrics(stageRef, 620, 256);
  const selection = useOrchSelection(model);
  const [focusedDomainId, setFocusedDomainId] = useState(initialFocusedDomainId || '');

  const canEnterDomainInHud = mode === 'synapse'
    && model.hasMultiSessionConvergence
    && !focusedDomainId;

  return (
    <div
      className="dad-orch-stage-wrap"
      data-orch-mode={mode}
      onClick={() => selection.setLockedId('')}
    >
      <div
        ref={stageRef}
        className="dad-orch-stage-body"
        data-aura={String(mode === 'metro')}
      >
        {mode === 'metro' && (
          <MetroLineageStage
            t={t}
            model={model}
            activeId={selection.activeId}
            hoveredId={selection.hoveredId}
            lockedId={selection.lockedId}
            bindItemEvents={selection.bindItemEvents}
            setLockedId={selection.setLockedId}
            onOpenNode={onOpenNode}
          />
        )}
        {mode === 'synapse' && (
          <SynapseConstellationStage
            t={t}
            model={model}
            activeId={selection.activeId}
            hoveredId={selection.hoveredId}
            lockedId={selection.lockedId}
            bindItemEvents={selection.bindItemEvents}
            setLockedId={selection.setLockedId}
            stageSize={stageSize}
            focusedDomainId={focusedDomainId}
            onChangeFocusedDomainId={setFocusedDomainId}
            onOpenNode={onOpenNode}
          />
        )}
      </div>

      <OrchHudBar
        t={t}
        busy={busy}
        selection={selection}
        superviseState={superviseState}
        onPatchPatrol={onPatchPatrol}
        onContinueDebate={onContinueDebate}
        onToggleSupervise={onToggleSupervise}
        onAuditNow={onAuditNow}
        onCancelPendingHandoff={onCancelPendingHandoff}
        onCopyActionText={onCopyActionText}
        onEnterDomain={canEnterDomainInHud ? sid => setFocusedDomainId(sid) : undefined}
        onOpenNode={onOpenNode}
      />
    </div>
  );
}
