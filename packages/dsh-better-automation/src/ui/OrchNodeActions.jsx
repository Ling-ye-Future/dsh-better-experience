import { isNodeActionable } from './orch-node-actions.js';

export function OrchNodeActions({
  t,
  busy,
  node,
  superviseState,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
  onEnterDomain,
  onOpenNode,
  onClose,
}) {
  if (!node) return null;
  const actionable = isNodeActionable(node);
  const peerReceipt = node.kind === 'peer-main' ? node.peer?.handoffReceipt : null;

  return (
    <div className="dad-row-nowrap" style={{ flex: 'none' }}>
      {typeof onEnterDomain === 'function' && (node.kind === 'main' || node.kind === 'peer-main') && node.sessionId && (
        <button
          type="button"
          className="dad-btn-ghost dad-btn-xs"
          onClick={() => onEnterDomain(node.sessionId)}
        >
          {t('orchEnterStarDomainBtn')}
        </button>
      )}

      {(node.kind === 'bot' || node.kind === 'patrol') && node.item && (
        <>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy}
            onClick={() => void onPatchPatrol?.({ enabled: !node.item.patrolEnabled }, node.item.id)}
          >
            {node.item.patrolEnabled ? t('botPauseBtn') : t('botEnableBtn')}
          </button>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy || node.item.running}
            onClick={() => void onContinueDebate?.(1, true, node.item.id)}
          >
            {t(node.item.isBot ? 'botNowBtn' : 'patrolNowBtn')}
          </button>
        </>
      )}

      {node.kind === 'supervise' && (
        <>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy}
            onClick={() => void onToggleSupervise?.()}
          >
            {superviseState?.active ? t('superviseToggleOn') : t('superviseToggleOff')}
          </button>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy || superviseState?.auditing}
            onClick={() => void onAuditNow?.()}
          >
            {t('auditNowBtn')}
          </button>
        </>
      )}

      {node.kind === 'peer-main' && peerReceipt?.status === 'queued' && (
        <>
          {peerReceipt.summary && typeof onCopyActionText === 'function' && (
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              onClick={() => onCopyActionText(peerReceipt.summary)}
            >
              {t('copyActionBtn')}
            </button>
          )}
          {typeof onCancelPendingHandoff === 'function' && (
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              disabled={busy}
              onClick={() => void onCancelPendingHandoff({
                pendingId: peerReceipt.pendingId || '',
                targetSessionId: node.peer.id,
                debateId: peerReceipt.debateId || node.linkedDebateId || '',
              })}
            >
              {t('cancelPendingBtn')}
            </button>
          )}
        </>
      )}

      {actionable && (
        <button
          type="button"
          className="dad-btn-link"
          onClick={() => onOpenNode?.(node)}
        >
          {node.kind === 'main'
            ? t('locateInMainBtn')
            : node.kind === 'peer-main'
              ? t('orchViewLinkedGroupBtn')
              : t('orchOpenDetail')}
        </button>
      )}

      {typeof onClose === 'function' && (
        <button
          type="button"
          className="dad-btn-ghost dad-btn-xs"
          title={t('orchHudUnlockTitle')}
          aria-label="close"
          onClick={onClose}
        >
          ×
        </button>
      )}
    </div>
  );
}
