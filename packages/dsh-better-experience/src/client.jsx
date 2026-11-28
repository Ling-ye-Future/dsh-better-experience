import { useCallback, useEffect, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { SUITE_MODULES } from './catalog.js';
import css from './suite.css';

const PLUGIN_ID = '@local/dsh-better-experience';
const LOCALE_NS = 'betterExperience';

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

function statusApiUrl() {
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL('better-experience/api/status', window.location.href).href;
    } catch {
      // Fallback below
    }
  }
  return '/better-experience/api/status';
}

export function SuiteSettingsSection({ t: rawT, initialModules }) {
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);
  const [modules, setModules] = useState(
    () => initialModules ?? SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
  );
  const [loading, setLoading] = useState(false);

  useEffect(ensureStyles, []);

  const refresh = useCallback(async () => {
    if (typeof fetch !== 'function') return;
    setLoading(true);
    try {
      const res = await fetch(statusApiUrl(), { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.ok && Array.isArray(data.modules)) {
        setModules(data.modules);
      }
    } catch {
      // Keep static fallback list if endpoint is unreachable.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialModules) void refresh();
  }, [initialModules, refresh]);

  const isZh = t('refresh') === zh.ui.refresh;
  const activeCount = modules.filter(m => m.state !== 'disabled').length;

  return (
    <div className="dbe-panel" data-plugin={PLUGIN_ID}>
      <div className="dbe-header">
        <div className="dbe-heading">
          <h3 className="dbe-title">{t('title')}</h3>
          <span className="dbe-count">{activeCount}/{modules.length} {t('activeSummary')}</span>
        </div>
        <button type="button" className="dbe-refresh" disabled={loading} onClick={() => { void refresh(); }}>
          {loading ? t('loading') : t('refresh')}
        </button>
      </div>
      <div className="dbe-list">
        {modules.map((mod) => {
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
            <div key={mod.entryId} className="dbe-row" title={isZh ? mod.descZh : mod.descEn}>
              <span className="dbe-row-name">
                <span>{isZh ? mod.titleZh : mod.titleEn}</span>
                <span className="dbe-pkg">{mod.packageName}@{mod.version}</span>
              </span>
              <span className="dbe-status" data-state={mod.state} title={stateHint}>
                <span className="dbe-dot" aria-hidden="true" />
                <span>{stateLabel}</span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-better-experience: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'better-experience',
    order: 28,
    label: () => t('navLabel'),
  }, () => <SuiteSettingsSection t={t} />));
}
