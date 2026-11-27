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

export function insertTextIntoComposer(ctx, sessionId, text) {
  if (!ctx || !sessionId || typeof text !== 'string' || !text.trim()) return false;
  try {
    const actx = ctx.sessions?.scope?.(sessionId);
    const conversation = ctx.get?.('conversation');
    if (!actx || !conversation?.input?.for) return false;
    const input = conversation.input.for(actx);
    const snapshot = input.state.getSnapshot();
    const draft = snapshot?.draft ?? '';
    const occurrences = snapshot?.occurrences ?? [];
    const hasChips = occurrences.length > 0 || snapshot?.phase === 'claimed';

    if (hasChips) {
      const at = appendOffset(snapshot);
      if (snapshot.draftRev === undefined || at === undefined || typeof actx.emit !== 'function') {
        return false;
      }
      actx.emit('slash/input-insert-text', {
        text: `${leadFor(draft)}${text}`,
        span: { draftRev: snapshot.draftRev, start: at, end: at },
      });
      return input.state.getSnapshot().draftRev !== snapshot.draftRev;
    }

    if (typeof input.setDraft === 'function') {
      input.setDraft(`${draft}${leadFor(draft)}${text}`);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function insertQuoteReferenceIntoComposer(ctx, sessionId, { relativePath, lineStart, lineEnd, quote }) {
  if (!ctx || !sessionId || !relativePath) return false;
  const lineLabel = lineStart && lineEnd
    ? (lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}-L${lineEnd}`)
    : '';
  const label = lineLabel ? `${relativePath}:${lineLabel}` : relativePath;
  const payload = quote
    ? `From \`${label}\`:\n\`\`\`\n${quote}\n\`\`\``
    : `@${/\s/.test(relativePath) ? `"${relativePath}"` : relativePath}`;

  try {
    const actx = ctx.sessions?.scope?.(sessionId);
    const conversation = ctx.get?.('conversation');
    if (actx && conversation?.input?.for) {
      const input = conversation.input.for(actx);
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
            ...(!quote ? { appearance: 'file' } : {}),
          }, { draftRev: rev, start, end: start });
          if (applied) return true;
        }
      }
    }
  } catch {
    // Fall back to plain text append.
  }
  return insertTextIntoComposer(ctx, sessionId, `${payload} `);
}
