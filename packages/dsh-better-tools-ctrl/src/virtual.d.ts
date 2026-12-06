declare module '*.css' {
  const content: string;
  export default content;
}

declare module '@local/dsh-better-shared/host' {
  export function readService<T = unknown>(ctx: unknown, name: string): T | undefined;
  export function checkAdmission(connection: unknown, req: unknown): number | undefined;
  export function readJsonBody(req: unknown, maxBytes?: number): Promise<unknown>;
  export function sendJson(res: { writeHead(status: number, headers: Record<string, string>): void; end(body?: string): void }, status: number, payload: unknown): void;
}

declare module '@local/dsh-better-shared/client' {
  export function ensureStyles(styleId: string, cssText: string): void;
  export function readClientService<T = unknown>(ctx: unknown, name: string): T | undefined;
  export function resolveHostApiUrl(ctx: unknown, routePath: string): string;
}
