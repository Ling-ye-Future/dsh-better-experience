import { useEffect, useState } from 'react';
import { readClientService } from '@local/dsh-better-shared/client';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { registerChatFences } from './client-chat-fence.jsx';
import { registerGrillCapsule } from './client-grill.jsx';
import { installPlanTabDeduplicator, startTrailLiveBridge } from './client-trail-store.js';
import { loadPanelChunk } from './client-chunks.js';
import { parsePlanAddress } from './plan-address.js';

const id = '@local/dsh-better-plan';
const nativeId = '@deepseek-ai/dsh-client-ui-plan';
const locale = 'betterPlan';
const bodySlot = 'sidebar.right.pane.tab';
const titleSlot = 'sidebar.right.pane.tab.title';
const walkthroughTabId = 'better-plan:walkthrough';

export const inject = ['slots', 'sidebarRightTabs', 'resources', 'locale', 'uiSession'];

function sessionListOf(scope) {
  const list = readClientService(scope, 'sessions')?.list;
  return typeof list?.getSnapshot === 'function' ? list : undefined;
}

function sessionCwdOf(scope, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  try {
    const cwd = sessionListOf(scope)?.getSnapshot?.()?.byId?.[sessionId]?.cwd;
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined;
  } catch {
    return undefined;
  }
}

function usePanelChunk() {
  const cached = loadPanelChunk.getCached();
  const [mod, setMod] = useState(cached);
  useEffect(() => {
    if (cached) return undefined;
    let cancelled = false;
    loadPanelChunk().then(
      loaded => { if (!cancelled) setMod(loaded); },
      () => { /* fallback handled by null render */ },
    );
    return () => { cancelled = true; };
  }, [cached]);
  return cached ?? mod;
}

function LazyPlanBodySlot(props) {
  const panel = usePanelChunk();
  if (!panel) {
    return <div className="dbp-status" role="status" aria-busy="true">{props.t?.('loading') ?? 'Loading...'}</div>;
  }
  const Comp = panel.PlanBodySlot;
  return <Comp {...props} />;
}

function PendingPlanTitle(props) {
  const { tab } = props.useTabInfo();
  return <>{tab?.title || props.t?.('document') || 'Plan'}</>;
}

function LazyPlanTitleSlot(props) {
  const panel = usePanelChunk();
  if (!panel) {
    return <PendingPlanTitle {...props} />;
  }
  const Comp = panel.PlanTitleSlot;
  return <Comp {...props} />;
}

function LazyWalkthroughPanel(props) {
  const panel = usePanelChunk();
  const [TabComp, setTabComp] = useState(null);
  useEffect(() => {
    if (!panel || TabComp) return;
    let captured = null;
    const mockSidebar = {
      ...props.betterSidebar,
      registerTab(desc) {
        captured = desc.component;
        return () => { /* captured */ };
      },
    };
    const dispose = panel.mountWalkthroughTab(props.scope, mockSidebar, locale);
    if (typeof dispose === 'function') dispose();
    if (typeof captured === 'function') setTabComp(() => captured);
  }, [panel, TabComp, props.betterSidebar, props.scope]);
  if (!TabComp) {
    return <div className="dbp-status" role="status" aria-busy="true">{props.t?.('loading') ?? 'Loading...'}</div>;
  }
  return <TabComp {...props.tabProps} />;
}

function WalkthroughIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 3.5h10M3 8h7M3 12.5h5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <path d="M11.2 10.5l1.4 1.4 2.2-2.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function registerLazyWalkthroughTab(scope, betterSidebar) {
  if (typeof betterSidebar?.registerTab !== 'function') return () => { /* noop */ };
  const t = scope.locale.bind(locale);
  const cachedPanel = loadPanelChunk.getCached();
  if (cachedPanel?.mountWalkthroughTab) {
    return cachedPanel.mountWalkthroughTab(scope, betterSidebar, locale);
  }
  return betterSidebar.registerTab({
    id: walkthroughTabId,
    title: () => t('wtTabTitle'),
    description: () => t('wtTabDesc'),
    single: true,
    order: 56,
    icon: size => <WalkthroughIcon size={size} />,
    component: tabProps => <LazyWalkthroughPanel scope={scope} betterSidebar={betterSidebar} t={t} tabProps={tabProps} />,
  });
}

function getAnnotationDraft(pending) {
  return loadPanelChunk.getCached()?.getAnnotationDraft?.(pending);
}

function registerPlanPreview(scope, betterSidebar) {
  const { sessionStatus } = scope.uiSession;
  scope.slots.inject(bodySlot, () => scope.slots.register({
    name: bodySlot, key: id, locale,
    inject: seatSessionId => ({
      ctx: scope,
      betterSidebar,
      seatSessionId,
      workspaceCwd: sessionCwdOf(scope, seatSessionId),
      sessionList: sessionListOf(scope),
      sessionStatus,
      getAnnotationDraft,
    }),
  }, LazyPlanBodySlot));
  scope.slots.inject(titleSlot, () => scope.slots.register({
    name: titleSlot, key: id, locale, inject: () => ({ betterSidebar }),
  }, LazyPlanTitleSlot));
  const t = scope.locale.bind(locale);
  scope.effect(() => scope.sidebarRightTabs.register({
    id, kind: 'plan', priority: 'extension', multiple: false,
    patterns: ['dsh-resource://plan/**', 'dsh-resource://plan-review/**'],
    canOpen: address => parsePlanAddress(address) !== undefined,
    title: () => t('document'),
  }), 'better-plan: native plan resource adapter');
}

function isCompatibleBetterSidebar(betterSidebar) {
  const version = betterSidebar?.version;
  if (typeof version !== 'string' || typeof betterSidebar.fileIcon !== 'function' || typeof betterSidebar.openFile !== 'function') {
    return false;
  }
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return !(major === 0 && (minor < 32 || (minor === 32 && patch < 1)));
}

function installPlanStylesLazy() {
  const panel = loadPanelChunk.getCached();
  if (panel?.installPlanStyles) {
    panel.installPlanStyles();
    return;
  }
  void loadPanelChunk().then(loaded => loaded?.installPlanStyles?.(), () => { /* ignore */ });
}

export function apply(ctx) {
  ctx.inject(['slots', 'locale'], (scope) => {
    scope.effect(() => scope.locale.register(locale, { en: en.ui, zh: zh.ui }), 'better-plan: dictionaries');
    scope.effect(() => registerChatFences(scope, locale, installPlanStylesLazy), 'better-plan: chat fence layers');
    scope.effect(() => registerGrillCapsule(scope, locale), 'better-plan: grill composer capsule');
  });

  ctx.inject(['betterSidebar'], (scope) => {
    const { betterSidebar, sidebarRightTabs } = scope;
    if (!isCompatibleBetterSidebar(betterSidebar)) return;

    scope.effect(() => registerLazyWalkthroughTab(scope, betterSidebar), 'better-plan: walkthrough sidebar tab');
    scope.effect(() => startTrailLiveBridge(scope, betterSidebar), 'better-plan: live trail sse bridge');
    scope.effect(() => installPlanTabDeduplicator(scope), 'better-plan: single plan tab deduplicator');

    scope.effect(() => {
      let waiting = true;
      const stop = () => {
        if (!waiting) return;
        waiting = false;
        unsubscribe();
      };
      const tryRegister = () => {
        if (!waiting || sidebarRightTabs.get('plan')?.id !== nativeId) return;
        stop();
        registerPlanPreview(scope, betterSidebar);
      };
      const unsubscribe = sidebarRightTabs.subscribe(tryRegister);
      tryRegister();
      return stop;
    }, 'better-plan: wait for native plan type');
  });
}
