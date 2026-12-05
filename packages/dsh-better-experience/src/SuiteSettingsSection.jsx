import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ensureStyles, readClientService } from '@local/dsh-better-shared/client';
import { SUITE_CATEGORIES, SUITE_MODULES } from './catalog.js';
import {
  getSuiteSnapshot,
  refreshModuleConfig,
  refreshSuiteStatus,
  setModuleBoolean,
  subscribeSuiteStore,
} from './suite-status-store.js';
import { COMBINED_CSS, PLUGIN_ID, createTranslator } from './suite-ui.js';

const TOOLS_CTRL_ENTRY_ID = 'exp-better-tools-ctrl';
const TOOLS_CTRL_PANEL_SERVICE = 'betterExperienceToolsCtrlPanel';

/** Read the suite page's own module-config entry for one module row. */
function findConfigEntry(configModules, entryId) {
  if (!Array.isArray(configModules)) return null;
  return configModules.find((item) => item?.entryId === entryId) ?? null;
}

/**
 * Resolve the label for one boolean field.
 *
 * A translated `field.<key>` label wins; otherwise the schema's own description
 * is shown, and the raw key is the last resort. Showing an English schema
 * description beats inventing a meaning for a field we did not translate.
 */
function resolveFieldLabel(t, field) {
  const key = `field.${field.key}`;
  const translated = t(key);
  if (translated && translated !== key) return translated;
  if (field.description) return field.description;
  return field.key;
}

export function SuiteSettingsSection({
  ctx = null,
  sidebarRef = null,
  t: rawT,
  initialModules,
  initialConfig,
  initialError,
  initialExpanded = null,
  toolsCtrlPanel: toolsCtrlPanelProp = null,
  sidebarMissing: sidebarMissingProp,
}) {
  const t = createTranslator(rawT);
  const suiteState = useSyncExternalStore(subscribeSuiteStore, getSuiteSnapshot, getSuiteSnapshot);
  const [expanded, setExpanded] = useState(() => initialExpanded ?? {});
  const [busyField, setBusyField] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [toolsCtrlPanel, setToolsCtrlPanel] = useState(null);

  useEffect(() => {
    ensureStyles(PLUGIN_ID, COMBINED_CSS);
  }, []);

  // The Tools Ctrl client half may mount after this page, so the service is
  // read through a reactive injection rather than once at render time.
  useEffect(() => {
    if (!ctx || typeof ctx.inject !== 'function') return undefined;
    let disposed = false;
    try {
      ctx.inject([TOOLS_CTRL_PANEL_SERVICE], (scope) => {
        if (disposed) return;
        const panel = readClientService(scope, TOOLS_CTRL_PANEL_SERVICE);
        if (panel?.SettingsRoot) setToolsCtrlPanel(panel);
        if (typeof scope?.effect === 'function') {
          scope.effect(() => () => {
            if (!disposed) setToolsCtrlPanel(null);
          }, 'dsh-better-experience: track Tools Ctrl panel');
        }
      });
    } catch {
      // Optional Tools Ctrl service unavailable in this composition.
    }
    return () => {
      disposed = true;
    };
  }, [ctx]);

  const refresh = useCallback(async () => {
    await refreshSuiteStatus(ctx);
  }, [ctx]);

  useEffect(() => {
    if (!initialModules && initialConfig === undefined && !initialError) {
      void refresh();
    }
  }, [initialModules, initialConfig, initialError, refresh]);

  // A card opened by the caller (deep link, test) still needs its field view.
  useEffect(() => {
    if (!initialExpanded) return;
    if (Object.values(initialExpanded).some(Boolean)) {
      void refreshModuleConfig(ctx);
    }
  }, [ctx, initialExpanded]);

  const showOverview = typeof initialConfig?.showSettingsOverview === 'boolean'
    ? initialConfig.showSettingsOverview
    : suiteState.config.showSettingsOverview;

  const modules = initialModules ?? suiteState.modules;
  const error = initialError ?? suiteState.error;
  const hasModules = Array.isArray(modules);
  const loading = !initialModules && !initialError && (suiteState.loading || (!suiteState.loaded && !hasModules && !error));
  const activeCount = hasModules ? modules.filter(m => m.state !== 'disabled').length : 0;

  const toggleExpanded = useCallback((entryId, nextOpen) => {
    setExpanded((prev) => ({ ...prev, [entryId]: nextOpen }));
    setFieldError('');
    if (nextOpen && entryId !== TOOLS_CTRL_ENTRY_ID) {
      void refreshModuleConfig(ctx);
    }
  }, [ctx]);

  const handleToggleField = useCallback(async (entryId, fieldKey, value) => {
    setBusyField(`${entryId}:${fieldKey}`);
    setFieldError('');
    const result = await setModuleBoolean(ctx, { entryId, key: fieldKey, value });
    setBusyField('');
    if (!result.ok) {
      setFieldError(result.reason === 'conflict' ? t('configConflict') : t('configSaveFailed'));
    }
  }, [ctx, t]);

  if (showOverview === false) {
    return (
      <div className="dbe-panel" data-plugin={PLUGIN_ID} data-overview-disabled="true">
        <div className="dbe-header">
          <div className="dbe-heading">
            <h3 className="dbe-title">{t('title')}</h3>
          </div>
          <button type="button" className="dbe-refresh" disabled={suiteState.loading} onClick={() => { void refresh(); }}>
            {suiteState.loading ? t('loading') : t('refresh')}
          </button>
        </div>
        <p className="dbe-disabled-notice">{t('overviewDisabledNotice')}</p>
      </div>
    );
  }

  const sidebarMod = hasModules ? modules.find(m => m.packageName === 'dsh-better-sidebar') : null;
  const sidebarMissing = typeof sidebarMissingProp === 'boolean'
    ? sidebarMissingProp
    : (sidebarMod?.state === 'disabled'
      || Boolean(ctx && !sidebarRef?.current && !readClientService(ctx, 'betterSidebar')));

  const catalogByEntryId = new Map(SUITE_MODULES.map(m => [m.entryId, m]));

  const renderModuleBody = (mod, entryId, state) => {
    if (state === 'disabled') {
      return <p className="dbe-body-note">{t('hintDisabled')}</p>;
    }

    if (entryId === TOOLS_CTRL_ENTRY_ID) {
      const panel = toolsCtrlPanelProp ?? toolsCtrlPanel;
      if (!panel?.SettingsRoot) {
        return <p className="dbe-body-note">{t('toolsCtrlMissing')}</p>;
      }
      const PanelRoot = panel.SettingsRoot;
      return (
        <div className="dbe-embed">
          <PanelRoot />
        </div>
      );
    }

    if (suiteState.configLoading && !Array.isArray(suiteState.configModules)) {
      return <p className="dbe-body-note" role="status">{t('configLoading')}</p>;
    }
    if (suiteState.configError) {
      return <p className="dbe-body-note" role="alert">{t('configUnavailable')}</p>;
    }
    if (suiteState.configAvailable === false) {
      return <p className="dbe-body-note">{t('configUnavailable')}</p>;
    }

    const configEntry = findConfigEntry(suiteState.configModules, entryId);
    const fields = Array.isArray(configEntry?.fields) ? configEntry.fields : [];
    if (!configEntry?.writable || fields.length === 0) {
      return <p className="dbe-body-note">{t('noToggleableFields')}</p>;
    }

    return (
      <div className="dbe-fields">
        {fields.map((field) => {
          const rowKey = `${entryId}:${field.key}`;
          const busy = busyField === rowKey;
          return (
            <label key={field.key} className="dbe-field" data-busy={busy}>
              <span className="dbe-field-text">
                <span className="dbe-field-label">{resolveFieldLabel(t, field)}</span>
                <span className="dbe-field-key">{field.key}</span>
              </span>
              <input
                type="checkbox"
                className="dbe-switch"
                role="switch"
                checked={Boolean(field.value)}
                disabled={busy}
                onChange={(event) => { void handleToggleField(entryId, field.key, event.target.checked); }}
              />
            </label>
          );
        })}
        {fieldError ? <p className="dbe-body-note" role="alert">{fieldError}</p> : null}
      </div>
    );
  };

  return (
    <div className="dbe-panel" data-plugin={PLUGIN_ID}>
      <div className="dbe-header">
        <div className="dbe-heading">
          <h3 className="dbe-title">{t('title')}</h3>
          {hasModules ? (
            <span className="dbe-count">{activeCount}/{modules.length} {t('activeSummary')}</span>
          ) : loading ? (
            <span className="dbe-count">{t('loadingStatus')}</span>
          ) : null}
        </div>
        <button type="button" className="dbe-refresh" disabled={loading} onClick={() => { void refresh(); }}>
          {loading ? t('loading') : t('refresh')}
        </button>
      </div>

      {error && (
        <div className="dbe-error-banner" role="alert">
          <span className="dbe-error-text">{t('statusLoadFailed')}：{error}</span>
          <button type="button" className="dbe-retry-btn" disabled={loading} onClick={() => { void refresh(); }}>
            {t('retry')}
          </button>
        </div>
      )}

      {!hasModules && !error && (
        <div className="dbe-loading-state" role="status">
          {t('loadingStatus')}
        </div>
      )}

      {hasModules && (
        <div className="dbe-groups">
          {SUITE_CATEGORIES.map((category) => {
            const groupModules = modules.filter((mod) => {
              const cat = mod.category ?? catalogByEntryId.get(mod.entryId)?.category ?? 'workspace';
              return cat === category;
            });
            if (groupModules.length === 0) return null;

            return (
              <section key={category} className="dbe-group" data-category={category}>
                <h4 className="dbe-group-title">{t(`category_${category}`)}</h4>
                <div className="dbe-list">
                  {groupModules.map((mod) => {
                    const fallbackMeta = catalogByEntryId.get(mod.entryId);
                    const titleKey = mod.titleKey ?? fallbackMeta?.titleKey;
                    const descKey = mod.descKey ?? fallbackMeta?.descKey;
                    const modTitle = titleKey ? t(titleKey) : (mod.titleZh ?? mod.titleEn ?? mod.packageName);
                    const modDesc = descKey ? t(descKey) : (mod.descZh ?? mod.descEn ?? '');
                    const requiresSidebar = Boolean(mod.requiresSidebar ?? fallbackMeta?.requiresSidebar);
                    const stateLabel = mod.state === 'standalone'
                      ? t('stateStandalone')
                      : mod.state === 'disabled'
                        ? t('stateDisabled')
                        : t('stateBundled');
                    const stateHint = mod.state === 'standalone'
                      ? t('hintStandalone')
                      : mod.state === 'disabled'
                        ? t('hintDisabled')
                        : t('hintBundled');
                    const open = expanded[mod.entryId] === true;
                    const bodyId = `dbe-body-${mod.entryId}`;

                    return (
                      <section
                        key={mod.entryId}
                        className="dbe-card"
                        data-module={mod.entryId}
                        data-open={open ? 'true' : 'false'}
                        data-state={mod.state}
                      >
                        <button
                          type="button"
                          className="dbe-card-head"
                          aria-expanded={open}
                          aria-controls={bodyId}
                          onClick={() => toggleExpanded(mod.entryId, !open)}
                        >
                          <span className="dbe-chevron" data-open={open ? 'true' : 'false'} aria-hidden="true" />
                          <span className="dbe-row-body">
                            <span className="dbe-row-name">
                              <span className="dbe-row-title">{modTitle}</span>
                              <span className="dbe-pkg">{mod.packageName}@{mod.version}</span>
                              {requiresSidebar && sidebarMissing && (
                                <span className="dbe-tag-neutral">{t('requiresSidebarTag')}</span>
                              )}
                            </span>
                            {modDesc && <span className="dbe-row-desc">{modDesc}</span>}
                          </span>
                          <span className="dbe-status" data-state={mod.state} title={stateHint}>
                            <span
                              className="dsh-sdot"
                              data-tone={mod.state === 'disabled' ? undefined : 'pass'}
                              aria-hidden="true"
                            />
                            <span>{stateLabel}</span>
                          </span>
                        </button>
                        <div className="dbe-card-body" id={bodyId} hidden={!open}>
                          {open ? renderModuleBody(mod, mod.entryId, mod.state) : null}
                        </div>
                      </section>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
