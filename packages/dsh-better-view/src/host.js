import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import {
  checkAdmission,
  readJsonBody,
  readService,
  readVolatile,
  resolveSessionCwd,
  sendJson,
} from '@local/dsh-better-shared/host';

const COMPANION_DIRS = ['scripts', 'references', 'examples', 'resources', 'assets', 'docs'];

export const Config = z.object({
  enableAgentDocCards: z.boolean().default(true).volatile()
    .description('Render structured header cards for Antigravity Workflow, Skill, and Rule documents.'),
  enableCarousel: z.boolean().default(true).volatile()
    .description('Render fenced ```carousel blocks with <!-- slide --> dividers as interactive slide carousels.'),
  enableAnnotations: z.boolean().default(true).volatile()
    .description('Enable selection quote-to-chat and block review annotations in document previews.'),
  defaultShowToc: z.boolean().default(false).volatile()
    .description('Expand the floating table-of-contents outline by default when a document has headings.'),
});

function isInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function inspectCompanionDirs(cwd, docPath) {
  if (typeof cwd !== 'string' || !cwd.trim() || typeof docPath !== 'string' || !docPath.trim()) {
    return [];
  }
  let rootReal;
  let targetFileReal;
  try {
    rootReal = await realpath(cwd);
    const candidate = path.isAbsolute(docPath) ? docPath : path.resolve(rootReal, docPath);
    targetFileReal = await realpath(candidate);
  } catch {
    return [];
  }
  if (!isInsideRoot(rootReal, targetFileReal)) return [];

  const docDir = path.dirname(targetFileReal);
  if (docDir !== rootReal && !isInsideRoot(rootReal, docDir)) return [];

  const companions = [];
  for (const dirName of COMPANION_DIRS) {
    try {
      const subPath = path.join(docDir, dirName);
      const subReal = await realpath(subPath);
      if (!isInsideRoot(rootReal, subReal)) continue;
      const entries = await readdir(subReal, { withFileTypes: true });
      const files = entries
        .filter(entry => entry.isFile())
        .map(entry => entry.name)
        .sort()
        .slice(0, 12);
      const totalCount = entries.filter(entry => entry.isFile() || entry.isDirectory()).length;
      if (totalCount > 0) {
        companions.push({ dir: dirName, count: totalCount, files });
      }
    } catch {
      // Directory absent or unreadable — skip silently.
    }
  }
  return companions;
}

export function apply(ctx, rawConfig) {
  const readHostConfig = () => ({
    enableAgentDocCards: readVolatile(rawConfig?.enableAgentDocCards, true) !== false,
    enableCarousel: readVolatile(rawConfig?.enableCarousel, true) !== false,
    enableAnnotations: readVolatile(rawConfig?.enableAnnotations, true) !== false,
    defaultShowToc: readVolatile(rawConfig?.defaultShowToc, false) === true,
  });

  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['webServer', 'connection'], (webScope) => {
    const dispose = webScope.webServer.register({
      kind: 'exact',
      path: '/better-view/api/doc-meta',
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method === 'GET') {
          return sendJson(res, 200, { ok: true, config: readHostConfig(), companions: [] });
        }
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        try {
          const { sessionId, path: docPath, cwd: fallbackCwd, kind } = await readJsonBody(req, 16_384);
          const sessionCwd = await resolveSessionCwd(webScope, sessionId);
          const effectiveCwd = sessionCwd || (typeof fallbackCwd === 'string' ? fallbackCwd : '');
          const shouldScanCompanions = kind === undefined || kind === 'skill' || kind === 'workflow';
          const companions = shouldScanCompanions && effectiveCwd && docPath
            ? await inspectCompanionDirs(effectiveCwd, docPath)
            : [];
          return sendJson(res, 200, {
            ok: true,
            config: readHostConfig(),
            companions,
          });
        } catch (error) {
          return sendJson(res, 400, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
    if (typeof webScope.effect === 'function') {
      webScope.effect(() => dispose, 'dsh-better-view: doc-meta route');
    }
  });
}
