import { resolveWorkspaceLink } from '@local/dsh-better-shared/workspace-path';

const modeNames = new Set(['one-shot', 'continuable', 'unknown']);

function decodeAddressSegments(rawTail) {
  let parts;
  try {
    parts = rawTail.split('/').map(decodeURIComponent);
  } catch {
    return null;
  }
  return parts.some(part => !part) ? null : parts;
}

// Match only the two resource shapes already supplied by the native plan plugin.
export function parsePlanAddress(address) {
  if (typeof address !== 'string') return undefined;
  const match = /^dsh-resource:\/\/(plan|plan-review)\/([^?#]+)$/.exec(address);
  if (!match) return undefined;
  const parts = decodeAddressSegments(match[2]);
  if (!parts) return undefined;
  const [first, second, third, fourth, fifth] = parts;
  if (match[1] === 'plan-review') {
    return parts.length === 2 ? { kind: 'review', sessionId: first, requestKey: second } : undefined;
  }
  if (parts.length === 2) return { kind: 'plan', sessionId: first, callId: second };
  if (parts.length === 5 && first === 'subagent' && modeNames.has(fourth)) {
    return { kind: 'plan', parentSessionId: second, childSessionId: third, mode: fourth, callId: fifth };
  }
  return undefined;
}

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
