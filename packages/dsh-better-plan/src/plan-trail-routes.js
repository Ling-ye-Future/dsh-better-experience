import {
  buildLlmUserMessage,
  checkAdmission,
  readJsonBody,
  readService,
  sendJson,
} from '@local/dsh-better-shared/host';
import { buildManualWalkthroughPrompt } from './walkthrough-guidance.js';

const PRUNE_COOLDOWN_MS = 30_000;

/**
 * @param {any} webScope
 * @param {any} req
 * @param {any} res
 */
function rejectUnauthorizedOrBadMethod(webScope, req, res) {
  const rejection = checkAdmission(readService(webScope, 'connection'), req);
  if (rejection !== undefined) {
    sendJson(res, rejection, { ok: false, error: 'unauthorized' });
    return true;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    return true;
  }
  return false;
}

/**
 * @param {any} latest
 */
function formatWalkthroughDigest(latest) {
  if (!latest) {
    return 'No substantive work trajectory recorded for this session yet. Use `/walkthrough refresh` to ask the agent to summarize current work.';
  }
  const filesCount = Array.isArray(latest.files) ? latest.files.length : 0;
  const cmdsCount = Array.isArray(latest.commands) ? latest.commands.length : 0;
  return `Latest Walkthrough (Turn #${latest.turn}: ${latest.title}): ${filesCount} changed file(s), ${cmdsCount} command(s). Open the "Walkthrough" tab in Better Sidebar to view the full report, or run \`/walkthrough refresh\` to regenerate.`;
}

/**
 * @param {ReturnType<import('./plan-store.js').createPlanStore>} store
 * @param {() => { enableWalkthrough: boolean, reusePlanView: boolean }} getTrailCfg
 */
function createWalkthroughCommandHandler(store, getTrailCfg) {
  /** @param {{ agent: any, rawInput?: unknown }} params */
  return async ({ agent, rawInput }) => {
    if (!getTrailCfg().enableWalkthrough) {
      return { kind: 'error', text: 'Walkthrough mode is disabled in Better Plan settings (enableWalkthrough: false).' };
    }
    const sid = String(agent?.session?.header?.id ?? '');
    const rec = sid ? await store.load(sid) : null;
    const latest = rec?.walkthroughs?.at?.(-1) ?? null;
    const arg = String(rawInput ?? '').trim();
    if (!arg) return { kind: 'success', text: formatWalkthroughDigest(latest) };
    if (typeof agent?.steer === 'function') {
      const prompt = buildManualWalkthroughPrompt(arg, latest);
      agent.steer(await buildLlmUserMessage(prompt, []));
    }
    return { kind: 'success', text: 'Requested a refreshed Walkthrough report from the agent.' };
  };
}

/**
 * @param {any} webScope
 * @param {ReturnType<import('./plan-store.js').createPlanStore>} store
 * @param {() => { enableWalkthrough: boolean, reusePlanView: boolean }} getTrailCfg
 * @param {(scope: any) => void} maybePrune
 */
function createTrailStateHandler(webScope, store, getTrailCfg, maybePrune) {
  /** @param {any} req @param {any} res */
  return async (req, res) => {
    if (rejectUnauthorizedOrBadMethod(webScope, req, res)) return;
    try {
      const { sessionId } = await readJsonBody(req, 16_384);
      if (typeof sessionId !== 'string' || !sessionId) {
        return sendJson(res, 400, { ok: false, error: 'missing-session-id' });
      }
      maybePrune(webScope);
      const rec = await store.load(sessionId);
      return sendJson(res, 200, {
        ok: true,
        config: getTrailCfg(),
        planCycles: rec?.planCycles ?? [],
        walkthroughs: rec ? [...rec.walkthroughs].reverse() : [],
      });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * @param {any} webScope
 * @param {ReturnType<import('./plan-store.js').createPlanStore>} store
 */
function createTrailDeleteHandler(webScope, store) {
  /** @param {any} req @param {any} res */
  return async (req, res) => {
    if (rejectUnauthorizedOrBadMethod(webScope, req, res)) return;
    try {
      const { sessionId, id } = await readJsonBody(req, 16_384);
      if (typeof sessionId !== 'string' || !sessionId) {
        return sendJson(res, 400, { ok: false, error: 'missing-session-id' });
      }
      const rec = await store.load(sessionId);
      if (rec) {
        rec.walkthroughs = typeof id === 'string' && id
          ? rec.walkthroughs.filter((/** @type {any} */ w) => w.id !== id)
          : [];
        await store.save(sessionId, rec);
      }
      return sendJson(res, 200, { ok: true, walkthroughs: rec ? [...rec.walkthroughs].reverse() : [] });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * Register `/walkthrough` command and `/better-plan/api/*` endpoints.
 * @param {any} ctx
 * @param {{
 *   store: ReturnType<import('./plan-store.js').createPlanStore>,
 *   getTrailCfg: () => { enableWalkthrough: boolean, reusePlanView: boolean },
 * }} deps
 */
export function registerPlanTrailRoutes(ctx, { store, getTrailCfg }) {
  let lastPruneAt = 0;

  /** @param {any} scope */
  function maybePruneInBackground(scope) {
    const now = Date.now();
    if (now - lastPruneAt < PRUNE_COOLDOWN_MS) return;
    lastPruneAt = now;
    void store.pruneArchivedOrDeleted(scope).catch(() => undefined);
  }

  ctx.inject(['commands'], (/** @type {any} */ cmdScope) => {
    if (typeof cmdScope?.commands?.register !== 'function') return;
    const unregister = cmdScope.commands.register({
      name: 'walkthrough',
      description: 'Inspect or generate the Walkthrough work trajectory report for this session',
      input: { hint: '[refresh|focus]', attachments: false },
      handler: createWalkthroughCommandHandler(store, getTrailCfg),
    });
    if (typeof cmdScope.effect === 'function' && typeof unregister === 'function') {
      cmdScope.effect(() => unregister, 'better-plan: /walkthrough command');
    }
  });

  ctx.inject(['webServer', 'connection'], (/** @type {any} */ webScope) => {
    if (typeof webScope?.webServer?.register !== 'function') return;
    const disposeState = webScope.webServer.register({
      kind: 'exact',
      path: '/better-plan/api/state',
      handler: createTrailStateHandler(webScope, store, getTrailCfg, maybePruneInBackground),
    });
    const disposeClear = webScope.webServer.register({
      kind: 'exact',
      path: '/better-plan/api/walkthrough/delete',
      handler: createTrailDeleteHandler(webScope, store),
    });
    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        disposeState?.();
        disposeClear?.();
      }, 'better-plan: trail http routes');
    }
  });
}
