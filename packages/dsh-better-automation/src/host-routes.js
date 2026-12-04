import { checkAdmission, readJsonBody, readService, sendJson } from '@local/dsh-better-shared/host';
import { getCachedCatalogSnapshot, listAvailableCatalog } from './model-router.js';
import { summarizeDebateList } from './record-summary.js';
import { DEBATE_TEMPLATES, getEffectiveRoles, RESEARCH_GUARDRAILS, sanitizeCustomRoleId } from './roles-presets.js';
import { listSessionDebateRecords, mayHavePendingHandoffs, readActiveContract, readAuditRecords, readGlobalSettings, readLedgerEntries, readPendingHandoffs, saveActiveContract, saveGlobalSettings } from './storage.js';

export const RPC_PATH = '/agents-debate/api/rpc';
export const STREAM_PATH = '/agents-debate/api/stream';

export function registerHostRoutes(ctx, {
  getCfg,
  globalDir,
  sseHub,
  debateEngine,
  supervisorEngine,
  resolveSessionCwd,
  handoffDebateToSession,
  flushPendingHandoffsForSession,
  cancelPendingHandoff,
  buildSessionOrchestration,
  publishOrchestrationCluster,
  hasPendingColdDiscovery,
  scheduleClusterRefresh,
  resolveDebateSnapshotAcrossCluster,
  listSessionsForOrchestration,
  startWorkbenchAutomation,
}) {
  // 5. HTTP RPC + SSE stream endpoints for Better Sidebar workbench & Composer capsule.
  ctx.inject(['webServer', 'connection', 'sessions'], (webScope) => {
    const disposeRpc = webScope.webServer.register({
      kind: 'exact',
      path: RPC_PATH,
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

        try {
          const body = await readJsonBody(req);
          const { action, sessionId = '' } = body;
          const cfg = getCfg();
          const settingsOptions = {
            ...(globalDir ? { globalDir } : {}),
            defaultStepAuditInterval: cfg.defaultStepAuditInterval,
          };
          const storageOpts = globalDir ? { globalDir } : {};
          const cwd = sessionId ? await resolveSessionCwd(sessionId) : '';

          if (action === 'capsule-state') {
            if (sessionId) {
              await flushPendingHandoffsForSession(sessionId).catch(() => {});
            }
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId);
            }
            return sendJson(res, 200, {
              ok: true,
              config: cfg,
              supervise: supervisorEngine.getSessionStatus(sessionId),
              debate: debateEngine.getLiveSessionSummary(sessionId),
            });
          }

          if (action === 'sessions-list') {
            const candidateMainSessions = await listSessionsForOrchestration({
              sessionId,
              cwd,
              clientHints: body.clientHints,
              webScope,
            });
            return sendJson(res, 200, {
              ok: true,
              candidateMainSessions,
            });
          }

          if (action === 'catalog-list') {
            const catalog = await listAvailableCatalog(webScope, sessionId, {
              forceRefresh: Boolean(body.forceRefresh),
            });
            return sendJson(res, 200, {
              ok: true,
              catalog,
            });
          }

          if (action === 'debate-get') {
            const targetDebateId = String(body.debateId ?? '').trim();
            const activeDebate = targetDebateId
              ? await resolveDebateSnapshotAcrossCluster(cwd, sessionId, targetDebateId)
              : null;
            return sendJson(res, 200, {
              ok: true,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
            });
          }

          if (action === 'debate-snapshot') {
            const [activeDebate, recentDebates] = await Promise.all([
              resolveDebateSnapshotAcrossCluster(cwd, sessionId, body.debateId || ''),
              (cwd || sessionId) ? listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts }) : [],
            ]);
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId, recentDebates);
            }
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates,
              clientHints: body.clientHints,
              clientCompanionHints: body.clientCompanionHints,
              webScope,
            });
            return sendJson(res, 200, {
              ok: true,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
              sessionOrchestration,
            });
          }

          if (action === 'overview') {
            if (sessionId && mayHavePendingHandoffs(sessionId, storageOpts)) {
              void flushPendingHandoffsForSession(sessionId).catch(() => {});
            }
            const catalog = getCachedCatalogSnapshot(webScope, sessionId);
            const explicitDebateId = String(body.debateId || '').trim();
            const [
              settings,
              recentDebates,
              activeContract,
              recentAudits,
              ledgerEntries,
              pendingHandoffs,
              candidateMainSessions,
            ] = await Promise.all([
              readGlobalSettings(settingsOptions),
              (cwd || sessionId) ? listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts }) : [],
              cwd ? readActiveContract(cwd) : null,
              cwd && sessionId ? readAuditRecords(cwd, sessionId, 25) : [],
              cwd ? readLedgerEntries(cwd, 30) : [],
              readPendingHandoffs(storageOpts),
              body.includeCandidateSessions
                ? listSessionsForOrchestration({ sessionId, cwd, clientHints: body.clientHints, webScope })
                : [],
            ]);
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId, recentDebates);
            }
            let activeDebate = null;
            if (explicitDebateId) {
              activeDebate = debateEngine.activeRuns.get(explicitDebateId)?.record
                || recentDebates.find(r => r?.id === explicitDebateId)
                || await resolveDebateSnapshotAcrossCluster(cwd, sessionId, explicitDebateId);
            } else {
              const liveId = debateEngine.latestDebateBySession.get(sessionId);
              activeDebate = (liveId && debateEngine.activeRuns.get(liveId)?.record)
                || (liveId && recentDebates.find(r => r?.id === liveId))
                || recentDebates[0]
                || null;
            }
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates,
              clientHints: body.clientHints,
              clientCompanionHints: body.clientCompanionHints,
              webScope,
              skipColdDiscovery: true,
            });
            // Hydrate cold subagents in background and stream updates over SSE without blocking initial paint.
            if (sessionId) {
              scheduleClusterRefresh(sessionId);
            }

            return sendJson(res, 200, {
              ok: true,
              config: cfg,
              cwd,
              settings,
              roles: getEffectiveRoles(settings),
              templates: DEBATE_TEMPLATES,
              guardrails: RESEARCH_GUARDRAILS,
              catalog,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
              sessionOrchestration,
              candidateMainSessions,
              pendingHandoffs,
              supervise: supervisorEngine.getSessionStatus(sessionId),
              activeContract,
              recentAudits,
              ledgerEntries,
            });
          }

          if (action === 'bindings-save') {
            const saved = await saveGlobalSettings({
              roleBindings: body.roleBindings,
              rolePromptOverrides: body.rolePromptOverrides,
              supervisorDefaults: body.supervisorDefaults,
            }, settingsOptions);
            return sendJson(res, 200, {
              ok: true,
              settings: saved,
              roles: getEffectiveRoles(saved),
            });
          }

          if (action === 'role-add') {
            const current = await readGlobalSettings(settingsOptions);
            const name = String(body.name ?? '').trim();
            if (!name) return sendJson(res, 400, { ok: false, error: 'missing-role-name' });
            const newRole = {
              id: sanitizeCustomRoleId(name),
              name,
              badge: String(body.badge || 'CUSTOM').slice(0, 10).toUpperCase(),
              isSkeptic: Boolean(body.isSkeptic),
              description: String(body.description || '自定义探讨席位').trim(),
              systemPrompt: String(body.systemPrompt || '').trim(),
            };
            const saved = await saveGlobalSettings({
              customRoles: [...current.customRoles, newRole],
            }, settingsOptions);
            return sendJson(res, 200, { ok: true, settings: saved, roles: getEffectiveRoles(saved) });
          }

          if (action === 'role-remove') {
            const roleId = String(body.roleId ?? '').trim();
            const current = await readGlobalSettings(settingsOptions);
            const nextBindings = { ...current.roleBindings };
            delete nextBindings[roleId];
            const saved = await saveGlobalSettings({
              customRoles: current.customRoles.filter(r => r.id !== roleId),
              roleBindings: nextBindings,
            }, settingsOptions);
            return sendJson(res, 200, { ok: true, settings: saved, roles: getEffectiveRoles(saved) });
          }

          if (action === 'automation-start') {
            const started = await startWorkbenchAutomation({
              sessionId, cwd, input: body, seat: body.seat,
              targetChannel: body.targetChannel, targetDebateId: body.targetDebateId,
            }, webScope);
            const recentDebates = await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts });
            return sendJson(res, 200, { ok: true, debateId: started.debateId, activeDebate: started.record,
              recentDebates: summarizeDebateList(recentDebates, debateEngine) });
          }

          if (action === 'debate-start') {
            if (!cfg.enableDebate) return sendJson(res, 400, { ok: false, error: 'debate-disabled' });
            const started = await debateEngine.startDebate({
              sessionId,
              cwd,
              mode: body.mode,
              topic: body.topic,
              templateId: body.templateId,
              participantIds: body.participantIds,
              agentTasks: body.agentTasks,
              maxTurns: body.maxTurns,
              patrol: body.patrol,
              runImmediately: body.runImmediately,
              enableEvidence: body.enableEvidence !== false,
            });
            const recentDebates = (cwd || sessionId)
              ? await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts })
              : [started.record];
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates,
              webScope,
            });
            const peerNotifyIds = debateEngine
              .collectParticipatingSessionIds(started.record)
              .filter(sid => sid && sid !== sessionId);
            if (peerNotifyIds.length > 0) {
              void publishOrchestrationCluster(sessionId, peerNotifyIds, webScope).catch(() => {});
            } else {
              void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            }
            return sendJson(res, 200, {
              ok: true,
              debateId: started.debateId,
              activeDebate: started.record,
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
              sessionOrchestration,
            });
          }

          if (action === 'debate-interject') {
            const out = await debateEngine.sendUserMessage({
              cwd,
              sessionId,
              debateId: body.debateId,
              text: body.text,
              mentions: body.mentions,
              extraTurns: body.extraTurns,
            });
            return sendJson(res, 200, {
              ok: true,
              message: out.message,
              activeDebate: out.activeDebate,
            });
          }

          if (action === 'debate-continue') {
            const out = await debateEngine.continueDebate({
              cwd,
              sessionId,
              debateId: body.debateId || '',
              extraTurns: body.extraTurns,
              isPatrolTick: Boolean(body.isPatrolTick),
            });
            const recentDebates = (cwd || sessionId)
              ? await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts })
              : [];
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            return sendJson(res, 200, {
              ok: true,
              debateId: out.debateId,
              activeDebate: out.activeDebate,
              extendedLive: out.extendedLive,
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
            });
          }

          if (action === 'debate-delete') {
            const out = await debateEngine.deleteDebate({
              cwd,
              sessionId,
              debateId: body.debateId,
            });
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates: out.recentDebates,
              webScope,
            });
            const otherAffected = (out.affectedSids || []).filter(sid => sid && sid !== sessionId);
            if (otherAffected.length > 0) {
              void publishOrchestrationCluster(sessionId, otherAffected, webScope).catch(() => {});
            }
            return sendJson(res, 200, {
              ok: true,
              deletedId: out.deletedId,
              activeDebate: out.activeDebate,
              recentDebates: summarizeDebateList(out.recentDebates, debateEngine),
              sessionOrchestration,
            });
          }

          if (action === 'debate-control') {
            const { debateId, op } = body;
            if (op === 'patrol') {
              const activeDebate = await debateEngine.updatePatrol({
                cwd,
                sessionId,
                debateId,
                patch: body.patrol || {},
              });
              const recentDebates = (cwd || sessionId)
                ? await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts })
                : [];
              void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
              return sendJson(res, 200, {
                ok: true,
                applied: true,
                activeDebate,
                recentDebates: summarizeDebateList(recentDebates, debateEngine),
              });
            }
            let applied = false;
            if (op === 'pause') applied = debateEngine.pause(debateId);
            else if (op === 'resume') applied = debateEngine.resume(debateId);
            else if (op === 'converge') applied = debateEngine.convergeNow(debateId);
            else if (op === 'abort') applied = debateEngine.abort(debateId);
            const [activeDebate, recentDebates] = await Promise.all([
              debateEngine.getSessionDebateSnapshot(cwd, sessionId, debateId),
              (cwd || sessionId) ? listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts }) : [],
            ]);
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            return sendJson(res, 200, {
              ok: true,
              applied,
              activeDebate,
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
            });
          }

          if (action === 'debate-handoff') {
            const out = await handoffDebateToSession({
              sessionId,
              cwd,
              debateId: body.debateId || '',
              targetSessionIds: body.targetSessionIds,
            });
            return sendJson(res, 200, out);
          }

          if (action === 'handoff-cancel-pending') {
            const out = await cancelPendingHandoff({
              sessionId,
              cwd,
              pendingId: body.pendingId || '',
              targetSessionId: body.targetSessionId || '',
              debateId: body.debateId || '',
            });
            return sendJson(res, 200, out);
          }

          if (action === 'debate-reopen-empirical') {
            const bundle = await supervisorEngine.collectEmpiricalFeedbackBundle(sessionId, cwd);
            const out = await debateEngine.reopenWithEmpiricalResult({
              cwd,
              sessionId,
              debateId: body.debateId || '',
              userNote: body.userNote || '',
              ...bundle,
            });
            return sendJson(res, 200, { ok: true, debateId: out.debateId, activeDebate: out.record });
          }

          if (action === 'supervise-toggle') {
            const cur = supervisorEngine.isSessionSupervised(sessionId);
            const desired = typeof body.active === 'boolean' ? body.active : !cur;
            const out = await supervisorEngine.setSupervisionActive(sessionId, desired, {
              cwd,
              contractPatch: body.contractPatch,
            });
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            return sendJson(res, 200, { ok: true, ...out });
          }

          if (action === 'contract-save') {
            if (!cwd) return sendJson(res, 400, { ok: false, error: 'missing-workspace-cwd' });
            const saved = await saveActiveContract(cwd, body.contract || {});
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            return sendJson(res, 200, { ok: true, activeContract: saved.contract });
          }

          if (action === 'supervise-audit-now') {
            if (!supervisorEngine.isSessionSupervised(sessionId)) {
              await supervisorEngine.setSupervisionActive(sessionId, true, { cwd });
            }
            const audit = await supervisorEngine.auditNow(sessionId, { cwd, trigger: 'sidebar-manual' });
            const [recentAudits, ledgerEntries] = await Promise.all([
              cwd ? readAuditRecords(cwd, sessionId, 25) : [],
              cwd ? readLedgerEntries(cwd, 30) : [],
            ]);
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            return sendJson(res, 200, {
              ok: true,
              audit,
              supervise: supervisorEngine.getSessionStatus(sessionId),
              recentAudits,
              ledgerEntries,
            });
          }

          return sendJson(res, 400, { ok: false, error: `unknown-action:${action}` });
        } catch (error) {
          return sendJson(res, 500, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });

    const disposeStream = webScope.webServer.register({
      kind: 'exact',
      path: STREAM_PATH,
      handler: (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

        let sessionId = '';
        try {
          const parsedUrl = new URL(req.url || STREAM_PATH, 'http://localhost');
          sessionId = parsedUrl.searchParams.get('sessionId') || '';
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
        if (sessionId && hasPendingColdDiscovery(sessionId)) {
          scheduleClusterRefresh(sessionId);
        }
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
        }, 15_000);
        timer.unref?.();

        req.on?.('close', cleanup);
        res.on?.('close', cleanup);
      },
    });

    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        disposeRpc?.();
        disposeStream?.();
      }, 'dsh-agents-debate: http rpc & sse routes');
    }
  });
}
