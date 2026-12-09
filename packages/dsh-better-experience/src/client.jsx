import { useEffect, useState } from 'react';
import { buildRemoteCommandExecutor, readClientService, resolveComposerSessionId } from '@local/dsh-better-shared/client';
import { createChunkLoader, createPreviewChunkLoaders } from '@local/dsh-better-shared/chunk-loader';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { SuiteComposerHub } from './SuiteComposerHub.jsx';
import { mountSuiteStatusStore } from './suite-status-store.js';
import { PLUGIN_ID, createTranslator } from './suite-ui.js';

const loadSettingsChunk = createChunkLoader(
  './client.settings.js',
  chunk => typeof chunk?.SuiteSettingsSection === 'function',
  typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined,
);

export function SuiteSettingsSection(props) {
  const cached = loadSettingsChunk.getCached();
  const [mod, setMod] = useState(cached);
  useEffect(() => {
    if (cached) return undefined;
    let cancelled = false;
    loadSettingsChunk().then(
      loaded => { if (!cancelled) setMod(loaded); },
      () => { /* fallback handled by loading shell */ },
    );
    return () => { cancelled = true; };
  }, [cached]);
  const chunk = cached ?? mod;
  if (!chunk) {
    return <div className="dbe-settings" style={{ padding: 14, opacity: 0.7 }}>{props.t?.('loading') ?? 'Loading...'}</div>;
  }
  const Comp = chunk.SuiteSettingsSection;
  return <Comp {...props} />;
}

export { effectiveProjectionActive } from '@local/dsh-better-shared/client';
export { SuiteComposerHub };
export {
  refreshModuleConfig,
  refreshSuiteStatus,
  resetSuiteStatusStore,
  setModuleBoolean,
  subscribeSuiteStore,
} from './suite-status-store.js';

const LOCALE_NS = 'betterExperience';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
const DEBATE_WORKBENCH_TAB_ID = 'agents-debate:workbench';

export const COMPOSER_HUB_FLAG = '__DSH_EXPERIENCE_COMPOSER_HUB__';
export const COMPOSER_HUB_EVENT = 'dsh-experience-composer-hub';

export const inject = ['slots', 'locale'];

const previewChunks = createPreviewChunkLoaders(
  typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined,
);

// Called only by embedded Plan, View, and LaTeX consumers.
export function loadSharedPreviewChunkV1(kind) {
  if (!Object.hasOwn(previewChunks, kind)) {
    return Promise.reject(new Error(`Unknown shared preview chunk: ${kind}`));
  }
  return previewChunks[kind]();
}

export function buildWorkbenchOpener(ctx, sessionId, sidebarRef, rawT) {
  if (!sessionId) return undefined;
  const t = createTranslator(rawT);
  return (options) => {
    const subTab = typeof options?.subTab === 'string' && options.subTab ? options.subTab : undefined;
    try {
      const sb = sidebarRef?.current ?? readClientService(ctx, 'betterSidebar');
      if (sb) {
        if (sb.isTabEnabled?.(DEBATE_WORKBENCH_TAB_ID) === false) {
          return t('errWorkbenchTabDisabled');
        }
        if (typeof sb.openTab === 'function') {
          const seed = subTab
            ? { type: DEBATE_WORKBENCH_TAB_ID, subTab }
            : { type: DEBATE_WORKBENCH_TAB_ID };
          sb.openTab(seed, { sessionId });
          if (subTab && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('dsh-better-automation:navigate', { detail: { sessionId, subTab } }));
          }
          return null;
        }
        const fallbackFn = sb.activateTab ?? sb.selectTab;
        if (typeof fallbackFn === 'function') {
          fallbackFn.call(sb, DEBATE_WORKBENCH_TAB_ID, subTab ? { sessionId, subTab } : { sessionId });
          return null;
        }
      }
      const right = readClientService(ctx, 'sidebarRight');
      if (right && typeof right.openTab === 'function') {
        right.openTab(DEBATE_WORKBENCH_TAB_ID);
        return null;
      }
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return t('errSidebarMissing');
  };
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-better-experience: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

  ctx.effect(() => mountSuiteStatusStore(ctx), 'dsh-better-experience: composer hub signal');

  const sidebarRef = { current: readClientService(ctx, 'betterSidebar') };
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['betterSidebar'], (sbScope) => {
        const resolved = readClientService(sbScope, 'betterSidebar');
        if (resolved) sidebarRef.current = resolved;
        if (typeof sbScope?.effect === 'function') {
          sbScope.effect(() => () => {
            if (sidebarRef.current === resolved) sidebarRef.current = null;
          }, 'dsh-better-experience: track betterSidebar');
        }
      });
    } catch {
      // Optional sidebar injection unavailable.
    }
  }

  ctx.slots.inject(SLOT_INPUT_RIGHT, () => ctx.slots.register({
    name: SLOT_INPUT_RIGHT,
    id: `${PLUGIN_ID}:composer-hub`,
    order: 950,
    locale: LOCALE_NS,
    inject: (rawSessionId) => {
      const sessionId = resolveComposerSessionId(ctx, rawSessionId);
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      const openDebateWorkbench = buildWorkbenchOpener(ctx, sessionId, sidebarRef, t);
      return {
        ctx,
        sessionId,
        t,
        ...(executeCommand ? { executeCommand } : {}),
        ...(openDebateWorkbench ? { openDebateWorkbench } : {}),
      };
    },
  }, SuiteComposerHub));

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'better-experience',
    order: 28,
    label: () => t('navLabel'),
  }, () => <SuiteSettingsSection ctx={ctx} sidebarRef={sidebarRef} t={t} />));
}
