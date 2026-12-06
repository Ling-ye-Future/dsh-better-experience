export interface IncomingRequestLike {
  readonly url?: string;
  readonly method?: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly socket?: {
    readonly remoteAddress?: string;
  };
  on?(event: 'data', listener: (chunk: unknown) => void): void;
  on?(event: 'end', listener: () => void): void;
  on?(event: 'error', listener: (error: unknown) => void): void;
  pause?(): void;
  [Symbol.asyncIterator]?(): AsyncIterator<unknown>;
}

export interface ServerResponseLike {
  writeHead(status: number, headers: Record<string, string>): void;
  end(body?: string): void;
}

export interface ConnectionServiceLike {
  admit?(req: IncomingRequestLike): { peer?: Record<string, unknown>; rejection?: number } | undefined;
  requestRejection?(req: IncomingRequestLike): number | undefined;
}

export interface ToolSchemaLike {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly plugin?: unknown;
  readonly pluginId?: unknown;
  readonly provider?: unknown;
  readonly source?: unknown;
  readonly owner?: unknown;
}

export interface ToolsServiceLike {
  schemas(scope?: unknown): Iterable<ToolSchemaLike>;
  guard?(
    guard: (execution: {
      name?: unknown;
      arguments?: unknown;
      agent?: { id?: unknown };
    }) => string | undefined,
  ): () => void;
}

export interface ScopedToolsRegistryLike {
  restrict(filter: { deny: readonly string[] }): () => void;
}

export interface SkillSummaryLike {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly source?: unknown;
  readonly provider?: unknown;
  readonly path?: unknown;
  readonly resourceBase?: unknown;
  readonly invocation?: {
    readonly modelInvocable?: unknown;
    readonly userInvocable?: unknown;
  };
}

export interface SkillDefinitionLike extends SkillSummaryLike {
  readonly content?: unknown;
}

export interface SkillsServiceLike {
  list(lookup?: { cwd?: string; scope?: unknown }): Promise<readonly SkillSummaryLike[]>;
  get(
    name: string,
    lookup?: { cwd?: string; scope?: unknown },
  ): Promise<SkillDefinitionLike | undefined>;
}

export interface ScopedSkillsRegistryLike {
  register(definition: {
    name: string;
    description: string;
    content: string;
    source: string;
    provider: string;
    resourceBase?: unknown;
    path?: string;
    invocation: {
      modelInvocable: boolean;
      userInvocable: boolean;
    };
  }): () => void;
}

export interface SystemPromptServiceLike {
  context(entry: {
    name: string;
    order?: number;
    text: () => string;
  }): () => void;
}

export interface AgentLike {
  readonly id?: string;
  readonly parentId?: string;
  readonly disposed?: boolean;
  readonly closed?: boolean;
  readonly session?: {
    readonly header?: {
      readonly cwd?: string;
      readonly parentSessionId?: string;
      readonly parentId?: string;
    };
  };
  readonly ctx?: {
    readonly scope?: {
      readonly active?: boolean;
    };
    readonly fiber?: {
      readonly disposed?: boolean;
    };
    get(name: 'tools', strict?: boolean): ScopedToolsRegistryLike | undefined;
    get(name: 'skills', strict?: boolean): ScopedSkillsRegistryLike | undefined;
    get(name: 'systemPrompt', strict?: boolean): SystemPromptServiceLike | undefined;
    get(name: string, strict?: boolean): unknown;
    effect?(factory: () => (() => void) | void, label?: string): (() => void) | void;
  };
}

export interface AgentsServiceLike {
  get(sessionId: string): AgentLike | undefined;
  list?(): Iterable<AgentLike>;
  values?(): Iterable<AgentLike>;
}

export interface SubagentsServiceLike {
  getParent?(sessionId: string): string | undefined;
  getDescriptor?(sessionId: string): { parentSessionId?: string; parentId?: string } | undefined;
  list?(): Iterable<{ id?: string; sessionId?: string; childId?: string; parentSessionId?: string; parentId?: string }>;
}

export interface WorkspaceRegistryLike {
  list?(): readonly (string | { path?: string; cwd?: string; root?: string; name?: string })[];
}

export interface LoaderLike {
  entries?(): Iterable<{ id?: unknown; name?: unknown; options?: { id?: unknown; name?: unknown } }>;
  list?(): Iterable<{ id?: unknown; name?: unknown }>;
}

export interface WebServerLike {
  register(spec: {
    kind: 'prefix';
    path: string;
    handler: (req: IncomingRequestLike, res: ServerResponseLike) => Promise<void> | void;
  }): () => void;
}

export interface SystemPromptAssembly {
  tools?: readonly { name?: unknown }[];
  [key: string]: unknown;
}

export interface HostServicesLike {
  readonly webServer?: WebServerLike;
  readonly connection?: ConnectionServiceLike;
  get(name: 'tools', strict?: boolean): ToolsServiceLike | undefined;
  get(name: 'skills', strict?: boolean): SkillsServiceLike | undefined;
  get(name: 'agents', strict?: boolean): AgentsServiceLike | undefined;
  get(name: 'subagents', strict?: boolean): SubagentsServiceLike | undefined;
  get(name: 'workspaceRegistry', strict?: boolean): WorkspaceRegistryLike | undefined;
  get(name: 'loader', strict?: boolean): LoaderLike | undefined;
  get(name: 'webServer', strict?: boolean): WebServerLike | undefined;
  get(name: 'connection', strict?: boolean): ConnectionServiceLike | undefined;
  get(name: 'dshHomePath', strict?: boolean): ((...segments: string[]) => string) | string | undefined;
  get(name: 'logger', strict?: boolean): { warn?(...args: unknown[]): void } | ((name?: string) => { warn?(...args: unknown[]): void }) | undefined;
  get(name: string, strict?: boolean): unknown;
  on(
    event: 'agent/created',
    listener: (payload: { readonly agent: AgentLike }) => void | Promise<void>,
  ): (() => void) | void;
  on(event: 'tools/change', listener: () => void | Promise<void>): (() => void) | void;
  on(
    event: 'system-prompt/assemble',
    listener: (
      assembly: SystemPromptAssembly,
      context: { readonly agent?: AgentLike },
      next: () => Promise<SystemPromptAssembly>,
    ) => Promise<SystemPromptAssembly>,
  ): (() => void) | void;
  on(
    event:
      | 'agent/disposed'
      | 'agent/dispose'
      | 'agent/closed'
      | 'agent/removed'
      | 'session/delete'
      | 'session/archive'
      | 'session/remove'
      | 'session/closed',
    listener: (payload: unknown) => void | Promise<void>,
  ): (() => void) | void;
  effect(factory: () => (() => void) | void, label?: string): void;
  inject?(
    deps: string[],
    callback: (injected: HostServicesLike) => (() => void) | void,
  ): { dispose?: () => void } | (() => void) | void;
}
