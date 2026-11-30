import { useMemo, useState } from 'react';
import {
  GUARDRAIL_LABEL_KEYS,
  GUARDRAIL_ORDER,
  ModelRouteSelect,
  formatAuditTrigger,
  formatShortTime,
} from './shared.jsx';

function estimateTextareaRows(text, charsPerRow = 36, minRows = 1) {
  const raw = String(text ?? '');
  if (!raw) return minRows;
  const lines = raw.split(/\r?\n/);
  let total = 0;
  for (const line of lines) {
    total += Math.max(1, Math.ceil(Math.max(1, line.length) / charsPerRow));
  }
  return Math.max(minRows, Math.min(10, total));
}

export function SupervisorView({
  t,
  busy,
  superviseState,
  activeVerdict,
  allModelOptions = [],
  mainRoute = null,
  supervisorRoute = '',
  onChangeSupervisorModel,
  contractDraft,
  setContractDraft,
  draftSupDefaults,
  setDraftSupDefaults,
  activeContractMeta,
  groupItems,
  recentAudits,
  ledgerEntries,
  onToggleSupervise,
  onAuditNow,
  onSaveContract,
  onReopenEmpirical,
  onOpenCollab,
  openWorkspaceFile,
  hasFileOpener,
}) {
  const [rulesOpen, setRulesOpen] = useState(true);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [feedTab, setFeedTab] = useState('audits');

  const contractSourceId = activeContractMeta?.sourceDebateId || '';
  const contractSourceGroup = useMemo(
    () => (contractSourceId ? groupItems.find(g => g.id === contractSourceId) || null : null),
    [contractSourceId, groupItems],
  );

  const latestAudit = recentAudits[0] || null;
  const latestAlertVerdict = latestAudit?.verdict === 'CRITICAL' || latestAudit?.verdict === 'WARN'
    ? latestAudit.verdict
    : null;
  const triggeredSet = useMemo(
    () => new Set(superviseState.active ? (latestAudit?.guardrailsTriggered || []) : []),
    [superviseState.active, latestAudit?.guardrailsTriggered],
  );

  const statusLabel = !superviseState.active
    ? t('supStatusOff')
    : activeVerdict === 'CRITICAL'
      ? t('supStatusCritical')
      : activeVerdict === 'WARN'
        ? t('supStatusWarn')
        : t('supStatusPass');

  const sortedLedger = useMemo(
    () => [...ledgerEntries].reverse(),
    [ledgerEntries],
  );

  const auditsLabel = t('auditTabCount').replace('{count}', String(recentAudits.length));
  const ledgerLabel = t('ledgerTabCount').replace('{count}', String(ledgerEntries.length));

  return (
    <div className="dad-chat-shell">
      {/* Pinned Top Status & 4-Dot Guardrail Strip */}
      <div className="dad-flat-header">
        <div className="dad-space-between">
          <div className="dad-row-nowrap">
            <span className="dad-sdot" data-verdict={activeVerdict} />
            <span className="dad-label">{statusLabel}</span>
          </div>

          <div className="dad-row-nowrap">
            <button
              type="button"
              className={superviseState.active ? 'dad-btn-ghost dad-btn-xs' : 'dad-btn dad-btn-xs dad-btn-primary'}
              disabled={busy}
              onClick={() => void onToggleSupervise()}
            >
              {superviseState.active ? t('superviseToggleOn') : t('superviseToggleOff')}
            </button>
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              disabled={busy || superviseState.auditing}
              onClick={() => void onAuditNow()}
            >
              {superviseState.auditing ? t('auditingBtn') : t('auditNowBtn')}
            </button>
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              data-active={String(rulesOpen)}
              onClick={() => setRulesOpen(v => !v)}
            >
              {t(rulesOpen ? 'rulesCloseBtn' : 'rulesOpenBtn')}
            </button>
          </div>
        </div>

        {(!rulesOpen || contractSourceGroup) && (
          <div className="dad-subtle">
            {!rulesOpen && (
              <>
                <span>{contractDraft.objective.trim() || t('defaultRuleSummary')}</span>
                {contractDraft.immutablePaths.trim() && (
                  <span> · <code className="dad-code">{contractDraft.immutablePaths.trim()}</code></span>
                )}
              </>
            )}
            {contractSourceGroup && (
              <>
                {!rulesOpen && <span> · </span>}
                <button
                  type="button"
                  className="dad-btn-link"
                  onClick={() => onOpenCollab(contractSourceGroup.id)}
                >
                  {t('orchSuperviseSource').replace('{topic}', contractSourceGroup.topic.slice(0, 18))} →
                </button>
              </>
            )}
          </div>
        )}

        {/* Quiet Inline 4-Dot Guardrail Strip */}
        <div className="dad-guard-strip">
          {GUARDRAIL_ORDER.map((gid) => {
            const triggered = triggeredSet.has(gid);
            const dotTone = !superviseState.active
              ? 'idle'
              : triggered
                ? (activeVerdict === 'CRITICAL' ? 'critical' : 'warn')
                : 'pass';
            return (
              <span key={gid} className="dad-guard-item" data-triggered={String(triggered)}>
                <span className="dad-sdot" data-tone={dotTone} />
                <span>{t(GUARDRAIL_LABEL_KEYS[gid] || gid)}</span>
              </span>
            );
          })}
        </div>
      </div>

      {/* Scrollable Main Area: Full-Width Unclipped Rules & Policy Form */}
      <div className="dad-sup-main">
        {rulesOpen && (
          <div className="dad-sup-form">
            <div className="dad-space-between">
              <span className="dad-subtle" style={{ flex: 'none' }}>{t('supervisorModelLabel')}</span>
              <div className="dad-sup-model-select">
                <ModelRouteSelect
                  value={supervisorRoute}
                  ariaLabel={t('supervisorModelLabel')}
                  allModelOptions={allModelOptions}
                  followLabel={
                    mainRoute?.provider && mainRoute?.model
                      ? `${t('followMainModel')} (${mainRoute.provider}/${mainRoute.model})`
                      : t('followMainModel')
                  }
                  disabled={busy}
                  onChange={val => void onChangeSupervisorModel?.(val)}
                />
              </div>
            </div>

            <div className="dad-section-head">
              <span>{t('supSectionContract')}</span>
            </div>

            <div className="dad-sup-field">
              <span className="dad-subtle">{t('objectiveLabel')}</span>
              <textarea
                rows={estimateTextareaRows(contractDraft.objective, 30, 1)}
                className="dad-textarea dad-textarea-auto"
                placeholder={t('objectivePlaceholder')}
                aria-label={t('objectiveLabel')}
                value={contractDraft.objective}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) e.preventDefault();
                }}
                onChange={e => setContractDraft(p => ({ ...p, objective: e.target.value.replace(/\r?\n/g, ' ') }))}
              />
            </div>

            <div className="dad-sup-field">
              <span className="dad-subtle">{t('immutableLabel')}</span>
              <textarea
                rows={estimateTextareaRows(contractDraft.immutablePaths, 42, 1)}
                className="dad-textarea dad-textarea-auto dad-code"
                placeholder={t('immutablePlaceholder')}
                aria-label={t('immutableLabel')}
                value={contractDraft.immutablePaths}
                onChange={e => setContractDraft(p => ({ ...p, immutablePaths: e.target.value }))}
              />
            </div>

            <div className="dad-sup-field">
              <span className="dad-subtle">{t('allowedLabel')}</span>
              <textarea
                rows={estimateTextareaRows(contractDraft.allowedPaths, 42, 1)}
                className="dad-textarea dad-textarea-auto dad-code"
                placeholder={t('allowedPlaceholder')}
                aria-label={t('allowedLabel')}
                value={contractDraft.allowedPaths}
                onChange={e => setContractDraft(p => ({ ...p, allowedPaths: e.target.value }))}
              />
            </div>

            <div className="dad-sup-field">
              <span className="dad-subtle">{t('invariantsLabel')}</span>
              <textarea
                rows={estimateTextareaRows(contractDraft.lockedInvariants, 28, 3)}
                className="dad-textarea dad-textarea-auto"
                placeholder={t('invariantsLabel')}
                aria-label={t('invariantsLabel')}
                value={contractDraft.lockedInvariants}
                onChange={e => setContractDraft(p => ({ ...p, lockedInvariants: e.target.value }))}
              />
            </div>

            <div className="dad-section-head">
              <span>{t('supSectionPolicy')}</span>
            </div>

            <label className="dad-row dad-subtle">
              <input
                type="checkbox"
                checked={Boolean(draftSupDefaults.autoSteerOnCritical)}
                onChange={e => setDraftSupDefaults(p => ({ ...p, autoSteerOnCritical: e.target.checked }))}
              />
              <span>{t('criticalSteerLabel')}</span>
            </label>
            <label className="dad-row dad-subtle">
              <input
                type="checkbox"
                checked={Boolean(draftSupDefaults.autoInterruptOnCritical)}
                onChange={e => setDraftSupDefaults(p => ({ ...p, autoInterruptOnCritical: e.target.checked }))}
              />
              <span>{t('criticalInterruptLabel')}</span>
            </label>

            <div className="dad-space-between">
              <button
                type="button"
                className="dad-btn dad-btn-xs dad-btn-primary"
                disabled={busy}
                onClick={() => void onSaveContract()}
              >
                {t('saveRulesBtn')}
              </button>

              {hasFileOpener && (
                <button
                  type="button"
                  className="dad-btn-link"
                  onClick={() => openWorkspaceFile('.agents/debate/contracts/active-contract.md')}
                >
                  {t('openContractBtn')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Pinned Bottom Collapsible Drawer: Merged Audits + Test Log */}
      <div className="dad-sup-drawer" data-open={String(recordsOpen)}>
        {!recordsOpen ? (
          <button
            type="button"
            className="dad-sup-drawer-toggle"
            aria-expanded="false"
            onClick={() => setRecordsOpen(true)}
          >
            <span className="dad-row-nowrap">
              {latestAlertVerdict && <span className="dad-sdot" data-verdict={latestAlertVerdict} />}
              <span>{auditsLabel} · {ledgerLabel}</span>
            </span>
            <span className="dad-subtle">▴</span>
          </button>
        ) : (
          <>
            <div className="dad-subbar dad-sup-drawer-head">
              <div className="dad-text-switch" role="tablist">
                <button
                  type="button"
                  className="dad-switch-btn"
                  data-active={String(feedTab === 'audits')}
                  onClick={() => setFeedTab('audits')}
                >
                  {auditsLabel}
                </button>
                <button
                  type="button"
                  className="dad-switch-btn"
                  data-active={String(feedTab === 'ledger')}
                  onClick={() => setFeedTab('ledger')}
                >
                  {ledgerLabel}
                </button>
              </div>

              <div className="dad-row-nowrap">
                {feedTab === 'ledger' && hasFileOpener && ledgerEntries.length > 0 && (
                  <button
                    type="button"
                    className="dad-btn-link"
                    onClick={() => openWorkspaceFile('.agents/debate/ledger/EXPERIMENTS.md')}
                  >
                    {t('openLedgerBtn')}
                  </button>
                )}
                <button
                  type="button"
                  className="dad-btn-ghost dad-btn-xs"
                  aria-expanded="true"
                  onClick={() => setRecordsOpen(false)}
                >
                  ▾
                </button>
              </div>
            </div>

            <div className="dad-flat-list dad-sup-drawer-list">
              {feedTab === 'audits' ? (
                recentAudits.length === 0 ? (
                  <div className="dad-empty">{t('auditEmpty')}</div>
                ) : (
                  recentAudits.map((audit) => {
                    const isAlert = audit.verdict === 'WARN' || audit.verdict === 'CRITICAL';
                    const accentCls = audit.verdict === 'CRITICAL'
                      ? 'dad-left-critical'
                      : audit.verdict === 'WARN'
                        ? 'dad-left-warn'
                        : '';
                    return (
                      <div key={audit.id} className={`dad-flat-row ${accentCls}`}>
                        <div className="dad-space-between dad-subtle">
                          <div className="dad-row-nowrap">
                            <span className="dad-sdot" data-verdict={audit.verdict} />
                            <strong className="dad-label">{audit.verdict}</strong>
                            <span>· {formatAuditTrigger(audit.trigger, t)}</span>
                            {audit.guardrailsTriggered?.length > 0 && (
                              <span>
                                · {audit.guardrailsTriggered.map(gid => t(GUARDRAIL_LABEL_KEYS[gid] || gid)).join(', ')}
                              </span>
                            )}
                          </div>
                          <span className="dad-code">{formatShortTime(audit.timestamp)}</span>
                        </div>

                        <div className="dad-msg-text">{audit.summary}</div>

                        {(audit.evidenceRefs?.length > 0 || isAlert) && (
                          <div className="dad-space-between">
                            <div className="dad-row">
                              {(audit.evidenceRefs || []).map((ref, idx) => (
                                <button
                                  key={`${ref}-${idx}`}
                                  type="button"
                                  className="dad-cite-link"
                                  onClick={() => openWorkspaceFile(ref)}
                                >
                                  ↳ {ref}
                                </button>
                              ))}
                            </div>
                            {isAlert && (
                              <button
                                type="button"
                                className="dad-btn-link"
                                disabled={busy}
                                onClick={() => void onReopenEmpirical()}
                              >
                                {t('reopenFromAuditBtn')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )
              ) : sortedLedger.length === 0 ? (
                <div className="dad-empty">{t('ledgerEmpty')}</div>
              ) : (
                sortedLedger.map(row => (
                  <div key={row.id} className="dad-flat-row">
                    <div className="dad-space-between">
                      <span className="dad-label dad-truncate">
                        {row.turn ? `Turn #${row.turn} · ` : ''}{row.hypothesisOrChange}
                      </span>
                      <span className="dad-subtle dad-code">{row.verdict || 'PASS'}</span>
                    </div>
                    <div className="dad-space-between dad-subtle">
                      <span className="dad-truncate">{row.metrics}</span>
                      {row.logRef && row.logRef !== '-' ? (
                        <button
                          type="button"
                          className="dad-cite-link"
                          onClick={() => openWorkspaceFile(row.logRef)}
                        >
                          ↳ {row.logRef}
                        </button>
                      ) : (
                        <span className="dad-code">{formatShortTime(row.timestamp)}</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
