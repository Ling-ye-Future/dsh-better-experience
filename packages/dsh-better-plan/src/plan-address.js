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
