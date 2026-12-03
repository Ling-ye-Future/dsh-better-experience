import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { ensureStyles, readClientService } from '@local/dsh-better-shared/client';
import { SUITE_CATEGORIES, SUITE_MODULES } from './catalog.js';
import { getSuiteSnapshot, refreshSuiteStatus, subscribeSuiteStore } from './suite-status-store.js';
import { COMBINED_CSS, PLUGIN_ID, createTranslator } from './suite-ui.js';

export function SuiteSettingsSection({
  ctx = null,
  sidebarRef = null,
  t: rawT,
  initialModules,
  initialConfig,
  initialError,
  sidebarMissing: sidebarMissingProp,
}) {
  const t = createTranslator(rawT);
  const suiteState = useSyncExternalStore(subscribeSuiteStore, getSuiteSnapshot, getSuiteSnapshot);

  useEffect(() => {
    ensureStyles(PLUGIN_ID, COMBINED_CSS);
  }, []);

  const refresh = useCallback(async () => {
    await refreshSuiteStatus(ctx);
  }, [ctx]);

  useEffect(() => {
    if (!initialModules && initialConfig === undefined && !initialError) {
      void refresh();
    }
  }, [initialModules, initialConfig, initialError, refresh]);

  const showOverview = typeof initialConfig?.showSettingsOverview === 'boolean'
    ? initialConfig.showSettingsOverview
    : suiteState.config.showSettingsOverview;

  const modules = initialModules ?? suiteState.modules;
  const error = initialError ?? suiteState.error;
  const hasModules = Array.isArray(modules);
  const loading = !initialModules && !initialError && (suiteState.loading || (!suiteState.loaded && !hasModules && !error));
  const activeCount = hasModules ? modules.filter(m => m.state !== 'disabled').length : 0;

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

                    return (
                      <div key={mod.entryId} className="dbe-row" data-module={mod.entryId}>
                        <div className="dbe-row-body">
                          <div className="dbe-row-name">
                            <span className="dbe-row-title">{modTitle}</span>
                            <span className="dbe-pkg">{mod.packageName}@{mod.version}</span>
                            {requiresSidebar && sidebarMissing && (
                              <span className="dbe-tag-neutral">{t('requiresSidebarTag')}</span>
                            )}
                          </div>
                          {modDesc && <p className="dbe-row-desc">{modDesc}</p>}
                        </div>
                        <span className="dbe-status" data-state={mod.state} title={stateHint}>
                          <span
                            className="dsh-sdot"
                            data-tone={mod.state === 'disabled' ? undefined : 'pass'}
                            aria-hidden="true"
                          />
                          <span>{stateLabel}</span>
                        </span>
                      </div>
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
