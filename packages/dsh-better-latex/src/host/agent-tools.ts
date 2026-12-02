import z from '@deepseek-ai/schemastery';
import type { LatexDiagnostic } from '../shared/types.js';
import { readService } from './security.js';

export interface AgentToolBridge {
  resolveAgentCwd: (exec: any) => Promise<string | undefined>;
  triggerBuildForCwd: (cwd: string, opts: { rootFile?: string; recipeId?: string }) => Promise<{
    status: string;
    rootFile: string | null;
    pdfPath: string | null;
    durationMs: number | null;
    diagnostics: LatexDiagnostic[];
  }>;
  readDiagnosticsForCwd: (cwd: string, severityFilter?: string) => Promise<{
    rootFile: string | null;
    diagnostics: LatexDiagnostic[];
  }>;
  isEnabled: () => boolean;
}

export function mountLatexAgentTools(ctx: any, bridge: AgentToolBridge): void {
  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['tools'], async (toolScope: any) => {
    const toolsSvc = readService(toolScope, 'tools');
    if (typeof toolsSvc?.register !== 'function') return;

    let defineToolFn: ((spec: any) => any) | undefined;
    try {
      const mod: any = await import('@deepseek-ai/dsh-tools');
      if (typeof mod?.defineTool === 'function') defineToolFn = mod.defineTool;
    } catch {
      // Optional in standalone unit tests without @deepseek-ai/dsh-tools installed.
      return;
    }
    if (!defineToolFn) return;

    const buildTool = defineToolFn({
      name: 'latex_build',
      description: 'Compile the workspace LaTeX project using @local/dsh-better-latex recipes and return structured build status and .log/ChkTeX diagnostics.',
      parameters: z.object({
        rootFile: z.string().description('Optional workspace-relative path to root .tex file (auto-detected when omitted).'),
        recipeId: z.string().description('Optional recipe id (e.g. latexmk-xelatex, latexmk-pdflatex, tectonic).'),
      }),
      async execute(args: { rootFile?: string; recipeId?: string }, exec: any) {
        exec?.signal?.throwIfAborted?.();
        if (!bridge.isEnabled()) {
          throw new Error('latex_build tool is disabled in Better LaTeX settings.');
        }
        const cwd = await bridge.resolveAgentCwd(exec);
        if (!cwd) throw new Error('Unable to determine active workspace directory for latex_build.');
        const res = await bridge.triggerBuildForCwd(cwd, args);
        const errors = res.diagnostics.filter(d => d.severity === 'error');
        const warnings = res.diagnostics.filter(d => d.severity === 'warning');
        return {
          status: res.status,
          rootFile: res.rootFile,
          pdfPath: res.pdfPath,
          durationMs: res.durationMs,
          errorCount: errors.length,
          warningCount: warnings.length,
          diagnostics: res.diagnostics.slice(0, 40),
        };
      },
      render(result: any) {
        const lines = [
          `LaTeX Build: ${result.status} (root: ${result.rootFile ?? 'none'}, pdf: ${result.pdfPath ?? 'none'}, ${result.durationMs ?? 0}ms)`,
          `Errors: ${result.errorCount}, Warnings: ${result.warningCount}`,
        ];
        for (const d of (result.diagnostics ?? []).slice(0, 15)) {
          lines.push(`- [${d.severity.toUpperCase()}] ${d.file}:${d.line} — ${d.message}`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    });

    const diagTool = defineToolFn({
      name: 'latex_diagnostics',
      description: 'Read structured LaTeX compiler (.log / BibTeX) and ChkTeX diagnostics for the current workspace without re-running compilation.',
      parameters: z.object({
        severity: z.union([z.const('all'), z.const('error'), z.const('warning')]).default('all')
          .description('Filter diagnostics by severity.'),
      }),
      async execute(args: { severity?: string }, exec: any) {
        exec?.signal?.throwIfAborted?.();
        if (!bridge.isEnabled()) {
          throw new Error('latex_diagnostics tool is disabled in Better LaTeX settings.');
        }
        const cwd = await bridge.resolveAgentCwd(exec);
        if (!cwd) throw new Error('Unable to determine active workspace directory for latex_diagnostics.');
        return bridge.readDiagnosticsForCwd(cwd, args.severity);
      },
      render(result: any) {
        const list: LatexDiagnostic[] = result.diagnostics ?? [];
        if (list.length === 0) {
          return [{ type: 'text', text: `No LaTeX diagnostics reported (root: ${result.rootFile ?? 'none'}).` }];
        }
        return [{
          type: 'text',
          text: list.slice(0, 30).map(d => `[${d.severity.toUpperCase()}] ${d.file}:${d.line} — ${d.message}`).join('\n'),
        }];
      },
    });

    const d1 = toolsSvc.register(buildTool);
    const d2 = toolsSvc.register(diagTool);
    if (typeof toolScope.effect === 'function') {
      toolScope.effect(() => () => {
        if (typeof d1 === 'function') d1();
        if (typeof d2 === 'function') d2();
      }, 'dsh-better-latex: agent tools');
    }
  });
}
