import { type ReactNode } from 'react';

export interface SessionScopeLike {
  readonly sessionId?: string;
  readonly cwd?: string;
}

export interface BetterSidebarTabComponentProps {
  readonly ctx?: ClientContextLike;
  readonly scope?: SessionScopeLike;
  readonly visible?: boolean;
}

export interface BetterSidebarTabDescriptor {
  id: string;
  title: string | (() => string);
  description?: string | (() => string);
  icon?: ReactNode | ((size: number) => ReactNode);
  order?: number;
  single?: boolean;
  component: (props: BetterSidebarTabComponentProps) => ReactNode;
}

export interface BetterSidebarServiceLike {
  registerTab(descriptor: BetterSidebarTabDescriptor): () => void;
  hostRouteUrl?(routePath: string): string;
}

export interface SidebarRightTabsServiceLike {
  register(descriptor: {
    id: string;
    kind: string;
    title: () => string;
    guide?: Array<{
      id: string;
      order?: number;
      title: () => string;
      description?: () => string;
      icon?: ReactNode | ((size: number) => ReactNode);
    }>;
  }): () => void;
}

export interface SlotsServiceLike {
  inject(name: string, factory: () => (() => void) | void): (() => void) | void;
  register(
    spec: {
      name: string;
      id?: string;
      key?: string;
      order?: number;
      locale?: string;
      label?: () => string;
    },
    render: (props: Record<string, unknown>) => ReactNode,
  ): () => void;
}

export interface ClientLocaleServiceLike {
  readonly current?: unknown;
  readonly language?: unknown;
  getSnapshot?(): { readonly active?: unknown; readonly current?: unknown } | undefined;
  getLocale?(): unknown;
  subscribe?(listener: () => void): () => void;
  on?(event: string, listener: () => void): (() => void) | void;
  register?(
    namespace: string,
    langOrDict: string | Record<string, Record<string, string>>,
    dict?: Record<string, string>,
  ): () => void;
}

export interface ClientContextLike {
  readonly slots?: SlotsServiceLike;
  readonly locale?: ClientLocaleServiceLike;
  /** Publish a client service other plugins read through `ctx.get(name, false)`. */
  provide?(name: string, value: unknown): void;
  readonly betterSidebar?: BetterSidebarServiceLike;
  readonly sidebarRightTabs?: SidebarRightTabsServiceLike;
  get?(name: 'betterSidebar', strict?: boolean): BetterSidebarServiceLike | undefined;
  get?(name: 'sidebarRightTabs', strict?: boolean): SidebarRightTabsServiceLike | undefined;
  get?(name: 'slots', strict?: boolean): SlotsServiceLike | undefined;
  get?(name: 'locale', strict?: boolean): ClientLocaleServiceLike | undefined;
  get?(name: 'sessions', strict?: boolean): { getSnapshot?: () => { current?: string; items?: Array<{ id?: string; cwd?: string }> } } | undefined;
  get?(name: string, strict?: boolean): unknown;
  inject?(
    deps: string[],
    callback: (injected: ClientContextLike) => (() => void) | void,
  ): { dispose?: () => void } | (() => void) | void;
  effect?(factory: () => (() => void) | void, label?: string): void;
}
