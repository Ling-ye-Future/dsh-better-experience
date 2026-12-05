import {
  buildLlmUserMessage,
  checkAdmission,
  readJsonBody,
  readService,
  sendJson,
} from '@local/dsh-better-shared/host';
import { buildManualWalkthroughPrompt } from './walkthrough-guidance.js';

const PRUNE_COOLDOWN_MS = 30_000;
const STREAM_PATH = '/better-plan/api/stream';
const HEARTBEAT_MS = 15_000;

/**
 * Lightweight SSE subscriber hub for live plan revision and walkthrough pushes.
 */
export function createTrailSseHub() {
  /** @type {Set<{ sessionId: string, res: any }>} */
  const clients = new Set();

  /** @param {string} sessionId @param {any} res */
  function subscribe(sessionId, res) {
    const entry = { sessionId, res };
    clients.add(entry);
    return () => { clients.delete(entry); };
  }

  /** @param {{ type: string, sessionId?: string, [key: string]: any }} payload */
  function publish(payload) {
    const serialized = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...clients]) {
      if (client.sessionId && payload.sessionId && client.sessionId !== payload.sessionId) continue;
      try {
        client.res.write(serialized);
      } catch {
        clients.delete(client);
      }
    }
  }

  function closeAll() {
    for (const client of [...clients]) {
      try { client.res.end?.(); } catch { /* ignore */ }
    }
    clients.clear();
  }

  return { subscribe, publish, closeAll, size: () => clients.size };
}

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
 * @param {() => { enableWalkthrough: boolean, autoOpenWalkthrough: boolean, reusePlanView: boolean }} getTrailCfg
 * @param {{ requestForcedWalkthrough?: (sid: string) => void }} tracker
 * @param {ReturnType<typeof createTrailSseHub>} sseHub
 */
function createWalkthroughCommandHandler(store, getTrailCfg, tracker, sseHub) {
  /** @param {{ agent: any, rawInput?: unknown }} params */
  return async ({ agent, rawInput }) => {
    const cfg = getTrailCfg();
    if (!cfg.enableWalkthrough) {
      return { kind: 'error', text: 'Walkthrough mode is disabled in Better Plan settings (enableWalkthrough: false).' };
    }
    const sid = String(agent?.session?.header?.id ?? '');
    const rec = sid ? await store.load(sid) : null;
    const latest = rec?.walkthroughs?.at?.(-1) ?? null;
    const arg = String(rawInput ?? '').trim();
    if (!arg) {
      if (sid) {
        sseHub.publish({
          type: 'walkthrough/open',
          sessionId: sid,
          config: cfg,
          walkthroughs: rec ? [...rec.walkthroughs].reverse() : [],
        });
      }
      return { kind: 'success', text: formatWalkthroughDigest(latest) };
    }
    if (sid) tracker?.requestForcedWalkthrough?.(sid);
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
 * @param {() => { enableWalkthrough: boolean, autoOpenWalkthrough: boolean, reusePlanView: boolean }} getTrailCfg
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
 * @param {{ recordPlanDocument?: (sid: string, input: { callId?: string, markdown: string, authoritative?: boolean }) => Promise<any> }} tracker
 * @param {ReturnType<import('./plan-store.js').createPlanStore>} store
 */
function createPlanRecordHandler(webScope, tracker, store) {
  /** @param {any} req @param {any} res */
  return async (req, res) => {
    if (rejectUnauthorizedOrBadMethod(webScope, req, res)) return;
    try {
      const body = await readJsonBody(req, 512_000);
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
      const callId = typeof body?.callId === 'string' ? body.callId.trim() : '';
      const markdown = typeof body?.markdown === 'string' ? body.markdown : '';
      const authoritative = body?.authoritative !== false;
      if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing-session-id' });
      if (!markdown.trim()) return sendJson(res, 400, { ok: false, error: 'missing-markdown' });
      const recorded = await tracker?.recordPlanDocument?.(sessionId, { callId, markdown, authoritative });
      const rec = recorded ? null : await store.load(sessionId);
      return sendJson(res, 200, {
        ok: true,
        planCycles: recorded?.planCycles ?? rec?.planCycles ?? [],
      });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * @param {any} webScope
 * @param {ReturnType<typeof createTrailSseHub>} sseHub
 */
function createTrailStreamHandler(webScope, sseHub) {
  /** @param {any} req @param {any} res */
  return (req, res) => {
    const rejection = checkAdmission(readService(webScope, 'connection'), req);
    if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

    let sessionId = '';
    try {
      const parsed = new URL(req.url || STREAM_PATH, 'http://localhost');
      sessionId = parsed.searchParams.get('sessionId') || '';
    } catch {
      sessionId = '';
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'connected', sessionId })}\n\n`);

    const unsubscribe = sseHub.subscribe(sessionId, res);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      unsubscribe();
    };
    const timer = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        cleanup();
      }
    }, HEARTBEAT_MS);
    if (typeof timer?.unref === 'function') timer.unref();

    req.on?.('close', cleanup);
    res.on?.('close', cleanup);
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
 * Register `/walkthrough` command and `/better-plan/api/*` endpoints (including SSE stream).
 * @param {any} ctx
 * @param {{
 *   store: ReturnType<import('./plan-store.js').createPlanStore>,
 *   tracker?: { requestForcedWalkthrough?: (sid: string) => void, recordPlanDocument?: (sid: string, input: { callId?: string, markdown: string, authoritative?: boolean }) => Promise<any> },
 *   getTrailCfg: () => { enableWalkthrough: boolean, autoOpenWalkthrough: boolean, reusePlanView: boolean },
 * }} deps
 */
export function registerPlanTrailRoutes(ctx, { store, tracker = {}, getTrailCfg }) {
  const sseHub = createTrailSseHub();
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
      handler: createWalkthroughCommandHandler(store, getTrailCfg, tracker, sseHub),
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
    const disposeRecord = webScope.webServer.register({
      kind: 'exact',
      path: '/better-plan/api/plan/record',
      handler: createPlanRecordHandler(webScope, tracker, store),
    });
    const disposeStream = webScope.webServer.register({
      kind: 'exact',
      path: STREAM_PATH,
      handler: createTrailStreamHandler(webScope, sseHub),
    });
    const disposeClear = webScope.webServer.register({
      kind: 'exact',
      path: '/better-plan/api/walkthrough/delete',
      handler: createTrailDeleteHandler(webScope, store),
    });
    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        disposeState?.();
        disposeRecord?.();
        disposeStream?.();
        disposeClear?.();
        sseHub.closeAll();
      }, 'better-plan: trail http & sse routes');
    }
  });

  return sseHub;
}
