import { ensureStyles, readClientService, resolveHostApiUrl } from '@local/dsh-better-shared/client';
import { copyTextFallback, insertTextIntoComposer } from '@local/dsh-better-shared/composer-bridge';
import type { LatexDiagnostic } from '../shared/types.js';

export { copyTextFallback, ensureStyles, readClientService };

export function resolveLatexHostUrl(betterSidebar: any, routePath: string): string {
  const clean = String(routePath ?? '').replace(/^\/+/, '');
  if (typeof betterSidebar?.hostRouteUrl === 'function') {
    const res = betterSidebar.hostRouteUrl(clean);
    return typeof res === 'string' ? res : String(res?.href ?? `/${clean}`);
  }
  return resolveHostApiUrl({ betterSidebar }, clean);
}

export function deliverTextToComposer(
  contexts: any[],
  sessionId: string | undefined,
  text: string,
): 'composer' | 'clipboard' | 'failed' {
  const trimmed = text.trim();
  if (!trimmed) return 'failed';

  // Allow standalone preview environments to intercept composer delivery cleanly
  const previewHook = (globalThis as any).__dshLatexPreviewComposerHook__;
  if (typeof previewHook === 'function') {
    previewHook(trimmed);
    return 'composer';
  }

  if (insertTextIntoComposer(contexts, sessionId, trimmed, { separator: '\n\n' })) {
    return 'composer';
  }

  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    void copyTextFallback(trimmed);
    return 'clipboard';
  }
  return 'failed';
}

export function formatDiagnosticsFixPrompt(diagnostics: LatexDiagnostic[], rootFile?: string | null): string {
  const list = diagnostics.slice(0, 8);
  const header = `Please diagnose and fix the following LaTeX compilation issue(s)${rootFile ? ` in project \`${rootFile}\`` : ''}:`;
  const blocks = list.map((d, idx) => {
    const loc = `${d.file}:${d.line}${d.column ? `:${d.column}` : ''}`;
    const ctx = d.rawContext ? `\n\`\`\`text\n${d.rawContext.trim()}\n\`\`\`` : '';
    return `${idx + 1}. **[${d.severity.toUpperCase()}]** \`${loc}\` — ${d.message}${ctx}`;
  });
  return `${header}\n\n${blocks.join('\n\n')}`;
}

export function formatQuotePrompt(fileRel: string, lineStart: number, lineEnd: number, quote: string): string {
  const range = lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}-L${lineEnd}`;
  return `From \`${fileRel}:${range}\`:\n\`\`\`latex\n${quote.trim()}\n\`\`\``;
}
