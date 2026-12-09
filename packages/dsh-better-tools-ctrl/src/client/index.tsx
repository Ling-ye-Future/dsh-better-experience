import { useEffect, useState } from 'react';
import { createChunkLoader } from '@local/dsh-better-shared/chunk-loader';
import { readClientService } from '@local/dsh-better-shared/client';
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
import { registerSidebarBridge, SIDEBAR_TAB_ID } from './sidebar-bridge.js';
import type { CapabilityPanelProps } from './components/CapabilityPanel.js';
import type { SettingsSectionProps } from './components/SettingsSection.js';
import type { TriStateControlProps } from './components/TriStateControl.js';
import type { ControlStateSnapshot } from '../shared/types.js';

export const PLUGIN_ID = '@local/dsh-better-tools-ctrl';
export const name = PLUGIN_ID;
export const inject = ['slots', 'locale'];

/** Client service the Better Experience settings page reads to embed this panel. */
export const SETTINGS_PANEL_SERVICE = 'betterExperienceToolsCtrlPanel';

interface ToolsCtrlPanelChunk {
  CapabilityPanel: (props: CapabilityPanelProps) => ReturnType<typeof Object>;
  SettingsSection: (props: SettingsSectionProps) => ReturnType<typeof Object>;
  TriStateControl: (props: TriStateControlProps) => ReturnType<typeof Object>;
}

const loadPanelChunk = createChunkLoader<ToolsCtrlPanelChunk>(
  './client.panel.js',
  (mod): mod is ToolsCtrlPanelChunk =>
    typeof (mod as ToolsCtrlPanelChunk | null)?.CapabilityPanel === 'function' &&
    typeof (mod as ToolsCtrlPanelChunk | null)?.SettingsSection === 'function',
  typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined,
);

function useToolsCtrlPanelChunk(): ToolsCtrlPanelChunk | null {
  const cached = loadPanelChunk.getCached();
  const [mod, setMod] = useState<ToolsCtrlPanelChunk | null>(cached);
  useEffect(() => {
    if (cached) return undefined;
    let cancelled = false;
    void loadPanelChunk().then(
      (loaded) => {
        if (!cancelled) setMod(loaded);
      },
      () => {
        /* fallback handled by loading shell */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cached]);
  return cached ?? mod;
}

export function CapabilityPanel(props: CapabilityPanelProps) {
  const panel = useToolsCtrlPanelChunk();
  if (!panel) {
    return (
      <div className="dtc-root" style={{ padding: 14, opacity: 0.7 }}>
        {translate(props.lang, 'status.loading')}
      </div>
    );
  }
  const Comp = panel.CapabilityPanel;
  return <Comp {...props} />;
}

export function SettingsSection(props: SettingsSectionProps) {
  const panel = useToolsCtrlPanelChunk();
  if (!panel) {
    return (
      <div className="dtc-root dtc-settings" style={{ padding: 14, opacity: 0.7 }}>
        {translate(props.lang, 'status.loading')}
      </div>
    );
  }
  const Comp = panel.SettingsSection;
  return <Comp {...props} />;
}

export function TriStateControl(props: TriStateControlProps) {
  const panel = useToolsCtrlPanelChunk();
  if (!panel) return null;
  const Comp = panel.TriStateControl;
  return <Comp {...props} />;
}

export function resolveGroupOpen(
  expanded: Readonly<Record<string, boolean>>,
  key: string,
  autoExpand: boolean,
): boolean {
  return expanded[key] ?? autoExpand;
}

export function resolveEffectiveWorkspace(
  workspacePath: string | undefined,
  sessionId: string | undefined,
  snapshot: Pick<ControlStateSnapshot, 'sessionId' | 'workspaceKey'> | null,
): string | undefined {
  if (workspacePath) return workspacePath;
  if (!snapshot) return undefined;
  if ((snapshot.sessionId ?? undefined) !== (sessionId ?? undefined)) {
    return undefined;
  }
  return snapshot.workspaceKey;
}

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
  if (typeof ctx.provide === 'function') {
    ctx.provide(SETTINGS_PANEL_SERVICE, { SettingsRoot });
  }
}

export {
  createControlApiClient,
  detectUiLang,
  LOCALE_NAMESPACE,
  originBadgeText,
  purposeLabel,
  registerSidebarBridge,
  SIDEBAR_TAB_ID,
  translate,
};
