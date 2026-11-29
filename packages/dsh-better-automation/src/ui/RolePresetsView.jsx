import { useMemo, useState } from 'react';
import { BUILTIN_ROLES } from '../roles-presets.js';
import {
  ModelRouteSelect,
  SessionSubbarHeader,
  decodeRouteValue,
  encodeRouteValue,
} from './shared.jsx';

const BUILTIN_PROMPT_MAP = new Map(BUILTIN_ROLES.map(r => [r.id, r.systemPrompt]));

export function RolePresetsView({
  t,
  busy,
  roles,
  catalog,
  allModelOptions,
  draftBindings,
  setDraftBindings,
  draftPromptOverrides,
  setDraftPromptOverrides,
  hasUnsavedPresets,
  onSavePresets,
  newRoleName,
  setNewRoleName,
  newRolePrompt,
  setNewRolePrompt,
  newRoleIsSkeptic,
  setNewRoleIsSkeptic,
  onAddCustomRole,
  onRemoveCustomRole,
  onBack,
}) {
  const [openPromptIds, setOpenPromptIds] = useState({});
  const [researchOpen, setResearchOpen] = useState(false);

  const grouped = useMemo(() => ({
    shared: roles.filter(r => !r.domain || r.domain === 'shared'),
    code: roles.filter(r => r.domain === 'code'),
    research: roles.filter(r => r.domain === 'research'),
    custom: roles.filter(r => r.domain === 'custom' || !r.builtin),
  }), [roles]);

  const renderRoleRow = (role) => {
    const curVal = encodeRouteValue(draftBindings[role.id]);
    const defaultPrompt = BUILTIN_PROMPT_MAP.get(role.id) ?? role.systemPrompt ?? '';
    const overrideVal = draftPromptOverrides[role.id];
    const effectivePrompt = typeof overrideVal === 'string' && overrideVal.trim()
      ? overrideVal
      : role.systemPrompt || defaultPrompt;
    const isCustomized = Boolean(
      role.builtin
      && typeof overrideVal === 'string'
      && overrideVal.trim()
      && overrideVal.trim() !== defaultPrompt.trim(),
    );
    const promptOpen = Boolean(openPromptIds[role.id]);

    return (
      <div key={role.id} className="dad-flat-row">
        <div className="dad-space-between">
          <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
            <span className="dad-label dad-truncate" title={role.description}>{role.name}</span>
            <span className="dad-subtle dad-code">@{role.id}</span>
            {isCustomized && <span className="dad-subtle">· {t('promptCustomizedTag')}</span>}
          </div>

          <div className="dad-row-nowrap" style={{ flex: 'none' }}>
            <ModelRouteSelect
              compact
              value={curVal}
              ariaLabel={role.name}
              allModelOptions={allModelOptions}
              followLabel={t('followMainModel')}
              onChange={(val) => {
                const decoded = decodeRouteValue(val);
                setDraftBindings(prev => ({ ...prev, [role.id]: decoded }));
              }}
            />

            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              data-active={String(promptOpen)}
              onClick={() => setOpenPromptIds(prev => ({ ...prev, [role.id]: !prev[role.id] }))}
            >
              {t('promptToggleBtn')}
            </button>

            {!role.builtin && (
              <button
                type="button"
                className="dad-btn-ghost dad-btn-xs"
                onClick={() => void onRemoveCustomRole(role.id)}
              >
                {t('deleteBtn')}
              </button>
            )}
          </div>
        </div>

        {promptOpen && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, paddingTop: 4 }}>
            <div className="dad-subtle">{role.description}</div>
            <textarea
              rows={3}
              className="dad-textarea dad-code"
              value={effectivePrompt}
              onChange={(e) => {
                const val = e.target.value;
                setDraftPromptOverrides(prev => ({ ...prev, [role.id]: val }));
              }}
            />
            {role.builtin && isCustomized && (
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="dad-btn-ghost dad-btn-xs"
                  onClick={() => {
                    setDraftPromptOverrides(prev => ({ ...prev, [role.id]: '' }));
                  }}
                >
                  {t('resetPromptBtn')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <SessionSubbarHeader
        t={t}
        busy={busy}
        leftSlot={(
          <div className="dad-row-nowrap">
            <button type="button" className="dad-btn-ghost dad-btn-xs" onClick={onBack}>
              {t('backBtn')}
            </button>
            <span className="dad-label">{t('presetsTitle')}</span>
          </div>
        )}
        actions={(
          <>
            {hasUnsavedPresets && <span className="dad-subtle">{t('unsavedHint')}</span>}
            <button
              type="button"
              className="dad-btn dad-btn-xs dad-btn-primary"
              disabled={busy}
              onClick={() => void onSavePresets()}
            >
              {t('saveBindingsBtn')}
            </button>
          </>
        )}
      />

      <div className="dad-body">
        <div className="dad-subtle">
          {t('bindingsHint')}
          {catalog.mainRoute && (
            <span> · <code className="dad-code">{catalog.mainRoute.provider}/{catalog.mainRoute.model}</code></span>
          )}
        </div>

        <div>
          <div className="dad-section-head">
            <span>{t('domainSharedTitle')}</span>
            <span>{grouped.shared.length}</span>
          </div>
          {grouped.shared.map(renderRoleRow)}
        </div>

        <div>
          <div className="dad-section-head">
            <span>{t('domainCodeTitle')}</span>
            <span>{grouped.code.length}</span>
          </div>
          {grouped.code.map(renderRoleRow)}
        </div>

        <div>
          <button
            type="button"
            className="dad-section-toggle"
            onClick={() => setResearchOpen(v => !v)}
          >
            <span>{t('domainResearchTitle')} ({grouped.research.length})</span>
            <span>{researchOpen ? '▴' : '▾'}</span>
          </button>
          {researchOpen && grouped.research.map(renderRoleRow)}
        </div>

        {grouped.custom.length > 0 && (
          <div>
            <div className="dad-section-head">
              <span>{t('domainCustomTitle')}</span>
              <span>{grouped.custom.length}</span>
            </div>
            {grouped.custom.map(renderRoleRow)}
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 7, paddingTop: 4 }}>
          <div className="dad-section-head">
            <span>{t('addCustomRoleTitle')}</span>
          </div>
          <input
            type="text"
            className="dad-input"
            placeholder={t('roleNamePlaceholder')}
            value={newRoleName}
            onChange={e => setNewRoleName(e.target.value)}
          />
          <textarea
            rows={2}
            className="dad-textarea"
            placeholder={t('rolePromptPlaceholder')}
            value={newRolePrompt}
            onChange={e => setNewRolePrompt(e.target.value)}
          />
          <div className="dad-space-between">
            <label className="dad-row dad-subtle">
              <input
                type="checkbox"
                checked={newRoleIsSkeptic}
                onChange={e => setNewRoleIsSkeptic(e.target.checked)}
              />
              <span>{t('roleSkepticLabel')}</span>
            </label>
            <button
              type="button"
              className="dad-btn dad-btn-xs dad-btn-primary"
              disabled={busy || !newRoleName.trim()}
              onClick={() => void onAddCustomRole()}
            >
              {t('addRoleBtn')}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
