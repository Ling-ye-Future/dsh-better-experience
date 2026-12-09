import { resolveWorkspaceLink } from '@local/dsh-better-shared/workspace-path';
export { parsePlanAddress } from './plan-address.js';

function documentValue(value) {
  if (typeof value?.markdown !== 'string' || !value.markdown.trim()) return undefined;
  return { markdown: value.markdown, title: typeof value.title === 'string' ? value.title.trim() : '' };
}

export function selectPlan(target, resource, params) {
  if (!target) return { state: 'unavailable' };
  if (target.kind === 'review') {
    const document = documentValue(params?.planReview);
    return document ? { state: 'ready', document } : { state: 'expired' };
  }
  if (resource?.status === 'loading') return { state: 'loading' };
  if (resource?.status === 'failed') return { state: 'failed' };
  const document = resource?.status === 'live' ? documentValue(resource.value) : undefined;
  return document ? { state: 'ready', document } : { state: 'unavailable' };
}

export function fileSession(target, seatSessionId) {
  // A child/temporary preview can live in a parent's sidebar. Never guess its cwd.
  return target?.kind === 'plan' && typeof seatSessionId === 'string' && seatSessionId === target.sessionId
    ? seatSessionId
    : undefined;
}

export function planLink(href, options) {
  return resolveWorkspaceLink(href, options?.cwd ? { cwd: options.cwd } : undefined);
}
