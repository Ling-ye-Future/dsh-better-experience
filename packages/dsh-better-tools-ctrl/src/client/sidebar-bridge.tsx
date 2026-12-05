import { type ReactNode } from 'react';
import { readClientService } from '@local/dsh-better-shared/client';
import {
  type BetterSidebarServiceLike,
  type BetterSidebarTabComponentProps,
  type ClientContextLike,
  type SessionScopeLike,
  type SidebarRightTabsServiceLike,
  type SlotsServiceLike,
} from './types.js';
import { LOCALE_NAMESPACE, translate, type UiLang } from './i18n.js';

export const SIDEBAR_TAB_ID = 'dsh-better-tools-ctrl';

export function SlidersTabIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="4" rx="2" />
      <circle cx="16.5" cy="6" r="1.2" fill="currentColor" stroke="none" />
      <rect x="3" y="10" width="18" height="4" rx="2" />
      <circle cx="8" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <rect x="3" y="16" width="18" height="4" rx="2" />
      <circle cx="13.5" cy="18" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

function disposeSeat(seat: unknown): void {
  if (typeof seat === 'function') {
    seat();
  } else if (
    typeof seat === 'object' &&
    seat !== null &&
    'dispose' in seat &&
    typeof (seat as { dispose?: unknown }).dispose === 'function'
  ) {
    (seat as { dispose: () => void }).dispose();
  }
}

export interface SidebarPanelRenderParams {
  sessionId?: string;
  cwd?: string;
  visible?: boolean;
}

/**
 * Register the right-sidebar panel with strict priority for `dsh-better-sidebar`:
 * 1. When `ctx.betterSidebar` is mounted, register via `betterSidebar.registerTab(...)`.
 *    Because `dsh-better-sidebar` mirrors non-`bottomOnly` tabs into DSH's native right
 *    sidebar automatically, native `sidebarRightTabs` registration is suppressed to avoid
 *    duplicate tabs.
 * 2. When `ctx.betterSidebar` is NOT mounted, gracefully fall back to native
 *    `sidebarRightTabs` + `sidebar.right.pane.tab` slots.
 * 3. If `betterSidebar` mounts later (load-order / HMR), dispose native fallback cleanly.
 */
export function registerSidebarBridge(
  ctx: ClientContextLike,
  getLang: () => UiLang,
  renderPanel: (params: SidebarPanelRenderParams) => ReactNode,
): () => void {
  let disposed = false;
  let betterSidebarActive = false;
  let activeBetterService: BetterSidebarServiceLike | undefined;
  let nativeCleanup: (() => void) | undefined;
  let betterCleanup: (() => void) | undefined;

  const teardownNative = () => {
    const fn = nativeCleanup;
    nativeCleanup = undefined;
    if (fn) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors during tab teardown.
      }
    }
  };

  const teardownBetter = () => {
    const fn = betterCleanup;
    betterCleanup = undefined;
    activeBetterService = undefined;
    if (fn) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors during tab teardown.
      }
    }
  };

  const mountNativeFallback = (targetCtx: ClientContextLike) => {
    if (disposed || betterSidebarActive || nativeCleanup) return;
    const tabs = readClientService<SidebarRightTabsServiceLike>(targetCtx, 'sidebarRightTabs');
    const slots = readClientService<SlotsServiceLike>(targetCtx, 'slots');
    if (!tabs || typeof tabs.register !== 'function' || !slots) return;

    const handles: Array<() => void> = [];
    const push = (fn: unknown) => {
      if (typeof fn === 'function') handles.push(fn as () => void);
    };

    try {
      push(
        tabs.register({
          id: SIDEBAR_TAB_ID,
          kind: SIDEBAR_TAB_ID,
          title: () => translate(getLang(), 'plugin.title'),
          guide: [
            {
              id: SIDEBAR_TAB_ID,
              order: 45,
              title: () => translate(getLang(), 'plugin.title'),
              description: () => translate(getLang(), 'sidebar.guideDesc'),
              icon: (size: number) => <SlidersTabIcon size={size} />,
            },
          ],
        }),
      );

      push(
        slots.inject('sidebar.right.pane.tab', () =>
          slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: SIDEBAR_TAB_ID,
              locale: LOCALE_NAMESPACE,
            },
            (props) => {
              const sessionId =
                typeof props.sessionId === 'string'
                  ? props.sessionId
                  : typeof (props.scope as SessionScopeLike | undefined)?.sessionId === 'string'
                    ? (props.scope as SessionScopeLike).sessionId
                    : undefined;
              const cwd =
                typeof props.cwd === 'string'
                  ? props.cwd
                  : typeof (props.scope as SessionScopeLike | undefined)?.cwd === 'string'
                    ? (props.scope as SessionScopeLike).cwd
                    : undefined;
              return renderPanel({
                ...(sessionId ? { sessionId } : {}),
                ...(cwd ? { cwd } : {}),
                visible: props.visible !== false,
              });
            },
          ),
        ),
      );

      push(
        slots.inject('sidebar.right.pane.tab.title', () =>
          slots.register(
            {
              name: 'sidebar.right.pane.tab.title',
              key: SIDEBAR_TAB_ID,
            },
            () => translate(getLang(), 'plugin.title'),
          ),
        ),
      );

      nativeCleanup = () => {
        for (const h of handles) {
          try {
            h();
          } catch {
            // Ignore slot disposal errors.
          }
        }
      };
    } catch {
      for (const h of handles) {
        try {
          h();
        } catch {
          // Ignore rollback disposal errors.
        }
      }
    }
  };

  const mountBetterSidebar = (service: BetterSidebarServiceLike) => {
    if (disposed) return;
    if (activeBetterService === service && betterCleanup) return;
    betterSidebarActive = true;
    teardownNative();
    teardownBetter();
    activeBetterService = service;

    const disposeTab = service.registerTab({
      id: SIDEBAR_TAB_ID,
      title: () => translate(getLang(), 'plugin.title'),
      description: () => translate(getLang(), 'sidebar.guideDesc'),
      icon: (size: number) => <SlidersTabIcon size={size} />,
      order: 45,
      single: true,
      component: (props: BetterSidebarTabComponentProps) =>
        renderPanel({
          ...(props.scope?.sessionId ? { sessionId: props.scope.sessionId } : {}),
          ...(props.scope?.cwd ? { cwd: props.scope.cwd } : {}),
          visible: props.visible !== false,
        }),
    });

    betterCleanup = () => {
      try {
        disposeTab();
      } catch {
        // Ignore betterSidebar tab disposal errors.
      }
    };
  };

  const seats: unknown[] = [];

  // Immediate check in case betterSidebar is already mounted
  const existingBetter = readClientService<BetterSidebarServiceLike>(ctx, 'betterSidebar');
  if (existingBetter && typeof existingBetter.registerTab === 'function') {
    mountBetterSidebar(existingBetter);
  }

  // Subscribe to betterSidebar lifecycle (priority)
  if (typeof ctx.inject === 'function') {
    seats.push(
      ctx.inject(['betterSidebar'], (injected) => {
        const svc = readClientService<BetterSidebarServiceLike>(injected, 'betterSidebar');
        if (!svc || typeof svc.registerTab !== 'function') return;
        mountBetterSidebar(svc);
        return () => {
          betterSidebarActive = false;
          teardownBetter();
          if (!disposed) {
            mountNativeFallback(ctx);
          }
        };
      }),
    );

    // Subscribe to native sidebarRightTabs (fallback only when betterSidebar is absent)
    seats.push(
      ctx.inject(['sidebarRightTabs'], (injected) => {
        if (!betterSidebarActive) {
          mountNativeFallback(injected);
        }
        return () => {
          teardownNative();
        };
      }),
    );
  } else if (!betterSidebarActive) {
    mountNativeFallback(ctx);
  }

  return () => {
    disposed = true;
    teardownBetter();
    teardownNative();
    for (const seat of seats) {
      disposeSeat(seat);
    }
  };
}
