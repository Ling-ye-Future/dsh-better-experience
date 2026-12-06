import { useEffect, useState } from 'react';
import { ensureStyles, readClientService } from '@local/dsh-better-shared/client';
import {
  type ClientContextLike,
  type ClientLocaleServiceLike,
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
import {
  CapabilityPanel,
  resolveEffectiveWorkspace,
  resolveGroupOpen,
} from './components/CapabilityPanel.js';
import { SettingsSection } from './components/SettingsSection.js';
import { TriStateControl } from './components/TriStateControl.js';
import { registerSidebarBridge, SIDEBAR_TAB_ID } from './sidebar-bridge.js';

export const PLUGIN_ID = '@local/dsh-better-tools-ctrl';
export const name = PLUGIN_ID;
export const inject = ['slots', 'locale'];

/** Client service the Better Experience settings page reads to embed this panel. */
export const SETTINGS_PANEL_SERVICE = 'betterExperienceToolsCtrlPanel';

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

  // 2. Publish the Global & Workspace panel for the Better Experience settings page.
  //
  // The suite page hosts this panel inside its own Tools Ctrl card, so this
  // plugin no longer claims a separate `settings.section` seat. The service is
  // the only seam: the suite reads it lazily and renders the panel where the
  // user expects one consolidated settings surface.
  if (typeof ctx.provide === 'function') {
    ctx.provide(SETTINGS_PANEL_SERVICE, { SettingsRoot });
  }
}

export {
  CapabilityPanel,
  createControlApiClient,
  resolveEffectiveWorkspace,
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
