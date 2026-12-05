import { useEffect, useState } from 'react';
import { ensureStyles, readClientService } from '@local/dsh-better-shared/client';
import {
  type ClientContextLike,
  type ClientLocaleServiceLike,
  type SlotsServiceLike,
} from './types.js';
import { createControlApiClient } from './api.js';
import {
  detectUiLang,
  LOCALE_NAMESPACE,
  MESSAGES,
  originBadgeText,
  purposeLabel,
  translate,
  type UiLang,
} from './i18n.js';
import stylesCss from './styles.css';
import { CapabilityPanel, resolveGroupOpen } from './components/CapabilityPanel.js';
import { SettingsSection } from './components/SettingsSection.js';
import { TriStateControl } from './components/TriStateControl.js';
import { registerSidebarBridge, SIDEBAR_TAB_ID } from './sidebar-bridge.js';

export const PLUGIN_ID = '@local/dsh-better-tools-ctrl';
export const name = PLUGIN_ID;
export const inject = ['slots', 'locale'];

export function readLangFromCtx(ctx: ClientContextLike): UiLang {
  try {
    const locale = readClientService<ClientLocaleServiceLike>(ctx, 'locale');
    const snap = typeof locale?.getSnapshot === 'function' ? locale.getSnapshot() : undefined;
    const raw =
      snap?.active ??
      snap?.current ??
      (typeof locale?.getLocale === 'function' ? locale.getLocale() : undefined) ??
      locale?.current ??
      locale?.language;
    return detectUiLang(raw);
  } catch {
    return detectUiLang(undefined);
  }
}

function useClientLang(ctx: ClientContextLike): UiLang {
  const [lang, setLang] = useState<UiLang>(() => readLangFromCtx(ctx));

  useEffect(() => {
    const locale = readClientService<ClientLocaleServiceLike>(ctx, 'locale');
    const update = () => setLang(readLangFromCtx(ctx));
    update();
    if (typeof locale?.subscribe === 'function') {
      return locale.subscribe(update);
    }
    if (typeof locale?.on === 'function') {
      const dispose = locale.on('change', update);
      return typeof dispose === 'function' ? dispose : undefined;
    }
    return undefined;
  }, [ctx]);

  return lang;
}

function resolveFallbackSession(ctx: ClientContextLike): { sessionId?: string; cwd?: string } {
  try {
    const sessions = readClientService<{
      getSnapshot?: () => { current?: string; items?: Array<{ id?: string; cwd?: string }> };
    }>(ctx, 'sessions');
    const snap = sessions?.getSnapshot?.();
    const currentId = typeof snap?.current === 'string' ? snap.current : undefined;
    if (!currentId) return {};
    const match = snap?.items?.find((item) => item.id === currentId);
    return {
      sessionId: currentId,
      ...(typeof match?.cwd === 'string' ? { cwd: match.cwd } : {}),
    };
  } catch {
    return {};
  }
}

export function apply(ctx: ClientContextLike): void {
  ensureStyles(PLUGIN_ID, stylesCss);

  const api = createControlApiClient(ctx);
  const locale = readClientService<ClientLocaleServiceLike>(ctx, 'locale');
  const slots = readClientService<SlotsServiceLike>(ctx, 'slots');

  if (typeof locale?.register === 'function') {
    const cleanups: Array<() => void> = [];
    try {
      const offBundle = locale.register(LOCALE_NAMESPACE, {
        en: MESSAGES.en,
        zh: MESSAGES.zh,
      });
      if (typeof offBundle === 'function') cleanups.push(offBundle);
    } catch {
      try {
        const offZh = locale.register(LOCALE_NAMESPACE, 'zh', MESSAGES.zh);
        if (typeof offZh === 'function') cleanups.push(offZh);
        const offEn = locale.register(LOCALE_NAMESPACE, 'en', MESSAGES.en);
        if (typeof offEn === 'function') cleanups.push(offEn);
      } catch {
        // Ignore locale dictionary registration mismatch across DSH versions.
      }
    }
    if (cleanups.length > 0) {
      ctx.effect?.(() => () => {
        for (const fn of cleanups) {
          try {
            fn();
          } catch {
            // Ignore cleanup errors on locale teardown.
          }
        }
      }, 'dsh-better-tools-ctrl: locale dictionary');
    }
  }

  function SidebarRoot(props: { sessionId?: string; cwd?: string; visible?: boolean }) {
    const lang = useClientLang(ctx);
    const fallback = !props.sessionId ? resolveFallbackSession(ctx) : {};
    const sessionId = props.sessionId ?? fallback.sessionId;
    const workspacePath = props.cwd ?? fallback.cwd;
    return (
      <CapabilityPanel
        api={api}
        mode="sidebar"
        lang={lang}
        {...(sessionId ? { sessionId } : {})}
        {...(workspacePath ? { workspacePath } : {})}
        visible={props.visible !== false}
      />
    );
  }

  function SettingsRoot() {
    const lang = useClientLang(ctx);
    return <SettingsSection api={api} lang={lang} />;
  }

  // 1. Register right sidebar panel (dsh-better-sidebar priority -> native sidebarRightTabs fallback)
  const disposeSidebar = registerSidebarBridge(
    ctx,
    () => readLangFromCtx(ctx),
    (params) => <SidebarRoot {...params} />,
  );
  ctx.effect?.(() => disposeSidebar, 'dsh-better-tools-ctrl: sidebar bridge');

  // 2. Register DSH Settings section for Global & Workspace management (order 29, right after Better Experience 28)
  if (slots) {
    const disposeSettings = slots.inject('settings.section', () =>
      slots.register(
        {
          name: 'settings.section',
          id: 'better-tools-ctrl',
          order: 29,
          locale: LOCALE_NAMESPACE,
          label: () => translate(readLangFromCtx(ctx), 'plugin.settingsNav'),
        },
        () => <SettingsRoot />,
      ),
    );
    if (typeof disposeSettings === 'function') {
      ctx.effect?.(() => disposeSettings, 'dsh-better-tools-ctrl: settings section');
    }
  }
}

export {
  CapabilityPanel,
  createControlApiClient,
  resolveGroupOpen,
  detectUiLang,
  LOCALE_NAMESPACE,
  originBadgeText,
  purposeLabel,
  registerSidebarBridge,
  SettingsSection,
  SIDEBAR_TAB_ID,
  translate,
  TriStateControl,
};
