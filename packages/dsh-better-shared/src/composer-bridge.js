import { readClientService } from './client.js';

function leadFor(draft) {
  if (typeof draft !== 'string' || draft.trim() === '') return '';
  return /\s$/.test(draft) ? '' : ' ';
}

export function foldClipboardOffset(draft, occurrences, offset) {
  const target = Math.max(0, Math.min(offset, draft.length));
  let shrink = 0;
  for (const occurrence of occurrences ?? []) {
    const end = occurrence.offset + occurrence.length;
    if (target >= end) {
      shrink += occurrence.length - 1;
      continue;
    }
    if (target > occurrence.offset) {
      return occurrence.offset - shrink + 1;
    }
    break;
  }
  return target - shrink;
}

function appendOffset(snapshot) {
  const draft = snapshot?.draft ?? '';
  const occurrences = snapshot?.occurrences ?? [];
  const claim = snapshot?.claim;
  const token = snapshot?.phase === 'claimed' && claim && draft.startsWith(claim.token)
    ? claim.token
    : '';
  if (!token) return foldClipboardOffset(draft, occurrences, draft.length);
  const rest = draft.slice(token.length);
  const offsetInRest = occurrences
    .filter(occ => occ.offset >= token.length)
    .map(occ => ({ offset: occ.offset - token.length, length: occ.length }));
  return 1 + foldClipboardOffset(rest, offsetInRest, rest.length);
}

function normalizeContexts(ctxOrList) {
  if (Array.isArray(ctxOrList)) return ctxOrList.filter(Boolean);
  return ctxOrList ? [ctxOrList] : [];
}

function resolveServiceFromContexts(contexts, name) {
  for (const ctx of contexts) {
    const found = readClientService(ctx, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function resolveComposerBinding(ctxOrList, rawSessionId) {
  const contexts = normalizeContexts(ctxOrList);
  if (contexts.length === 0) return null;
  const uiSession = resolveServiceFromContexts(contexts, 'uiSession');
  const sessions = resolveServiceFromContexts(contexts, 'sessions') ?? uiSession?.sessions;
  const conversation = resolveServiceFromContexts(contexts, 'conversation');
  const fallbackSessionId = typeof uiSession?.activeSessionId === 'string'
    ? uiSession.activeSessionId
    : (typeof uiSession?.currentSessionId?.getSnapshot === 'function' ? uiSession.currentSessionId.getSnapshot() : undefined);
  const sessionId = rawSessionId || fallbackSessionId;
  if (!sessionId || !sessions?.scope || !conversation?.input?.for) return null;
  const actx = sessions.scope(sessionId);
  if (!actx) return null;
  const input = conversation.input.for(actx);
  return input?.state?.getSnapshot ? { actx, input } : null;
}

export function insertTextIntoComposer(ctxOrList, sessionId, text, { separator } = {}) {
  if (typeof text !== 'string' || !text.trim()) return false;
  try {
    const binding = resolveComposerBinding(ctxOrList, sessionId);
    if (!binding) return false;
    const { actx, input } = binding;
    const snapshot = input.state.getSnapshot();
    const draft = snapshot?.draft ?? '';
    const occurrences = snapshot?.occurrences ?? [];
    const hasChips = occurrences.length > 0 || snapshot?.phase === 'claimed';
    const lead = typeof separator === 'string'
      ? (draft.trim() === '' || /\s$/.test(draft) ? '' : separator)
      : leadFor(draft);

    if (hasChips) {
      const at = appendOffset(snapshot);
      if (snapshot.draftRev === undefined || at === undefined || typeof actx.emit !== 'function') {
        return false;
      }
      actx.emit('slash/input-insert-text', {
        text: `${lead}${text}`,
        span: { draftRev: snapshot.draftRev, start: at, end: at },
      });
      return input.state.getSnapshot().draftRev !== snapshot.draftRev;
    }

    if (typeof input.setDraft === 'function') {
      input.setDraft(`${draft}${lead}${text}`);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function formatQuoteReferencePayload({ relativePath, lineStart, lineEnd, quote }) {
  if (!relativePath) return { label: '', payload: '' };
  const lineLabel = lineStart && lineEnd
    ? (lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}-L${lineEnd}`)
    : '';
  const label = lineLabel ? `${relativePath}:${lineLabel}` : relativePath;
  const payload = quote
    ? `From \`${label}\`:\n\`\`\`\n${quote}\n\`\`\``
    : `@${/\s/.test(relativePath) ? `"${relativePath}"` : relativePath}`;
  return { label, payload };
}

export function insertQuoteReferenceIntoComposer(ctxOrList, sessionId, refSpec) {
  const { label, payload } = formatQuoteReferencePayload(refSpec ?? {});
  if (!payload) return false;

  try {
    const binding = resolveComposerBinding(ctxOrList, sessionId);
    if (binding) {
      const { actx, input } = binding;
      const snapshot = input.state.getSnapshot();
      if (
        typeof input.insertReference === 'function'
        && snapshot?.draftRev !== undefined
        && snapshot.phase !== 'adjudicating'
        && snapshot.phase !== 'submitting'
      ) {
        const at = appendOffset(snapshot);
        if (at !== undefined) {
          let rev = snapshot.draftRev;
          let start = at;
          if (leadFor(snapshot.draft) !== '' && typeof actx.emit === 'function') {
            actx.emit('slash/input-insert-text', {
              text: ' ',
              span: { draftRev: rev, start: at, end: at },
            });
            const after = input.state.getSnapshot();
            if (after.draftRev !== rev) {
              rev = after.draftRev ?? rev;
              start = at + 1;
            }
          }
          const applied = input.insertReference({
            source: 'reference',
            ref: payload,
            label,
            clipboardText: label,
            ...(!refSpec?.quote ? { appearance: 'file' } : {}),
          }, { draftRev: rev, start, end: start });
          if (applied) return true;
        }
      }
    }
  } catch {
    // Fall back to plain text append.
  }
  return insertTextIntoComposer(ctxOrList, sessionId, `${payload} `);
}

export async function copyTextFallback(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
