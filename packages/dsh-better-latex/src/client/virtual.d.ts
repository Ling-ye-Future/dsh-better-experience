declare const __dshLoadChunk: ((specifier: string) => Promise<unknown>) | undefined;

declare module '*.css' {
  const content: string;
  export default content;
}

declare module 'virtual:katex-css' {
  const katexCss: string;
  export default katexCss;
}

declare module '@deepseek-ai/dsh-tools' {
  export function defineTool(spec: Record<string, any>): any;
}

declare module '@local/dsh-better-shared/host' {
  import type { IncomingMessage, ServerResponse } from 'node:http';
  export function readVolatile<T = any>(value: unknown, fallback: T): T;
  export function readService<T = any>(ctx: any, name: string): T | undefined;
  export function checkAdmission(connection: any, req: IncomingMessage): number | undefined;
  export function readJsonBody<T = Record<string, any>>(req: IncomingMessage, maxBytes?: number): Promise<T>;
  export function sendJson(res: ServerResponse, status: number, payload: unknown): void;
  export function resolveSessionCwd(ctx: any, sessionId?: string, opts?: { real?: boolean }): Promise<string | undefined>;
}

declare module '@local/dsh-better-shared/client' {
  export function ensureStyles(styleId: string, cssText: string): void;
  export function readClientService<T = any>(ctx: any, name: string): T | undefined;
  export function resolveHostApiUrl(ctx: any, routePath: string): string;
}

declare module '@local/dsh-better-shared/composer-bridge' {
  export function foldClipboardOffset(draft: string, occurrences: Array<{ offset: number; length: number }>, offset: number): number;
  export function insertTextIntoComposer(
    ctxOrList: any,
    sessionId: string | undefined,
    text: string,
    opts?: { separator?: string },
  ): boolean;
  export function insertQuoteReferenceIntoComposer(
    ctxOrList: any,
    sessionId: string | undefined,
    refSpec: { relativePath: string; lineStart?: number; lineEnd?: number; quote?: string },
  ): boolean;
  export function copyTextFallback(text: string): Promise<boolean>;
}

declare module '@local/dsh-better-shared/minimalist.css' {
  const css: string;
  export default css;
}
