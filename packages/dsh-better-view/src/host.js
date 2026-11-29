import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import {
  buildLlmUserMessage,
  checkAdmission,
  readJsonBody,
  readService,
  readVolatile,
  resolveSessionCwd,
  sendJson,
} from '@local/dsh-better-shared/host';

const COMPANION_DIRS = ['scripts', 'references', 'examples', 'resources', 'assets', 'docs'];
const SKILL_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'flow-diagram');
const FRONTMATTER_STRIP_RE = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const HTML_INTENT_RE = /\bhtml?\b|独立页|独立文件|网页|画布文件/i;

export const Config = z.object({
  enableAgentDocCards: z.boolean().default(true).volatile()
    .description('Render structured header cards for Antigravity Workflow, Skill, and Rule documents.'),
  enableCarousel: z.boolean().default(true).volatile()
    .description('Render fenced ```carousel blocks with <!-- slide --> dividers as interactive slide carousels.'),
  enableAnnotations: z.boolean().default(true).volatile()
    .description('Enable selection quote-to-chat and block review annotations in document previews.'),
  defaultShowToc: z.boolean().default(false).volatile()
    .description('Expand the floating table-of-contents outline by default when a document has headings.'),
  enableFlowDiagramCommand: z.boolean().default(true).volatile()
    .description('Register the /flow-diagram slash command for generating interactive obstacle-avoiding workflow diagrams.'),
});

let cachedSkillAssetsPromise = null;

function loadBundledFlowSkillAssets() {
  if (!cachedSkillAssetsPromise) {
    cachedSkillAssetsPromise = Promise.all([
      readFile(path.join(SKILL_ROOT_DIR, 'SKILL.md'), 'utf8'),
      readFile(path.join(SKILL_ROOT_DIR, 'resources', 'workflow_template.html'), 'utf8'),
    ]).then(([rawSkill, rawTemplate]) => ({
      skillBody: rawSkill.replace(FRONTMATTER_STRIP_RE, '').trim(),
      htmlTemplate: rawTemplate.trim(),
    })).catch((err) => {
      cachedSkillAssetsPromise = null;
      throw err;
    });
  }
  return cachedSkillAssetsPromise;
}

export async function buildFlowDiagramPrompt(userRequest) {
  const cleanReq = String(userRequest ?? '').trim();
  const { skillBody, htmlTemplate } = await loadBundledFlowSkillAssets();
  const includeHtmlTemplate = HTML_INTENT_RE.test(cleanReq);
  const parts = [
    'Follow the DSH Interactive Flow & Topology Diagram specification below to fulfill the user request:',
    '',
    skillBody,
  ];
  if (includeHtmlTemplate) {
    parts.push(
      '',
      '<reference_template name="workflow_template.html">',
      htmlTemplate,
      '</reference_template>',
    );
  }
  if (cleanReq) {
    parts.push('', '## User Request', cleanReq);
  }
  return parts.join('\n');
}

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
    enableFlowDiagramCommand: readVolatile(rawConfig?.enableFlowDiagramCommand, true) !== false,
  });

  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['commands'], (cmdScope) => {
    if (typeof cmdScope?.commands?.register !== 'function') return;
    const unregister = cmdScope.commands.register({
      name: 'flow-diagram',
      description: 'Generate an interactive obstacle-avoiding workflow or architecture flow diagram',
      input: {
        hint: '<workflow or architecture description>',
        attachments: true,
      },
      handler: async ({ agent, rawInput, attachments = [] }) => {
        if (!readHostConfig().enableFlowDiagramCommand) {
          return { kind: 'error', text: '/flow-diagram command is disabled in Better View settings.' };
        }
        const promptText = String(rawInput ?? '').trim();
        if (!promptText && attachments.length === 0) {
          return {
            kind: 'error',
            text: 'Usage: /flow-diagram <describe the workflow, stages, or architecture to visualize>',
          };
        }
        if (typeof agent?.steer !== 'function') {
          return { kind: 'error', text: 'Active agent session does not support command steering.' };
        }
        const steeredText = await buildFlowDiagramPrompt(promptText);
        agent.steer(await buildLlmUserMessage(steeredText, attachments));
        return {
          kind: 'success',
          text: 'Flow-diagram generation guide injected for the current request.',
        };
      },
    });
    if (typeof cmdScope.effect === 'function' && typeof unregister === 'function') {
      cmdScope.effect(() => unregister, 'dsh-better-view: /flow-diagram command');
    }
  });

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
