const ROOT = '[data-slot="main.conversation"]';
let activeFlash;
let flashTimer;
let activeJump;

export function clearLocatedCheckpointFlash() {
  clearTimeout(flashTimer);
  activeFlash?.removeAttribute('data-dad-checkpoint-located');
  activeFlash = undefined;
}

function findTarget(root, sessionId, messageId, legacy) {
  const markers = [...(root?.querySelectorAll('[data-dad-checkpoint-id]') ?? [])].filter(el =>
    el.getAttribute('data-dad-checkpoint-session') === sessionId && el.getAttribute('data-dad-checkpoint-id') === messageId);
  if (markers.length === 1) return markers[0];
  if (markers.length || !legacy) return undefined;
  const boxes = [...(root?.querySelectorAll('[data-message-id], [data-chat-node-key]') ?? [])].filter(el =>
    (el.getAttribute('data-message-id') === messageId || el.getAttribute('data-chat-node-key') === '13:input-message' + messageId)
    && (!el.getClientRects || el.getClientRects().length > 0));
  return boxes.length === 1 ? boxes[0] : undefined;
}

function scrollToCheckpoint(target, win) {
  clearLocatedCheckpointFlash();
  activeFlash = target;
  target.setAttribute('data-dad-checkpoint-located', 'true');
  target.focus?.({ preventScroll: true });
  target.scrollIntoView?.({ block: 'center', behavior: win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'instant' : 'smooth' });
  flashTimer = setTimeout(clearLocatedCheckpointFlash, 2200);
}

export async function locateConversationCheckpoint(checkpoint, {
  doc = globalThis.document, win = globalThis.window, sessions, workspace, viewedSessionId, chatLabel,
  waitFrame = () => new Promise(resolve => setTimeout(resolve, 35)),
} = {}) {
  activeJump?.abort();
  const jump = new AbortController();
  activeJump = jump;
  clearLocatedCheckpointFlash();
  const { sessionId, messageId, eventSeq } = checkpoint ?? {};
  if (!doc || !sessionId || !messageId) return 'missing';
  const root = () => doc.querySelector(ROOT);
  const legacy = !Number.isSafeInteger(eventSeq);
  const different = viewedSessionId !== sessionId;
  if (!workspace?.openSession && different) return 'unavailable';
  try {
    // This also returns the primary workspace surface to its Conversation.
    workspace?.openSession(sessionId);
    let binding;
    for (let i = 0; i <= 24 && !jump.signal.aborted && activeJump === jump; i++) {
      const main = root();
      const target = findTarget(main, sessionId, messageId, legacy && !different);
      if (target) {
        scrollToCheckpoint(target, win);
        return 'located';
      }
      if (chatLabel && !main?.querySelector('[data-slot="conversation.chat.flow"]')) {
        const tabs = [...(main?.querySelectorAll('button[role="tab"]') ?? [])]
          .filter(tab => tab.getAttribute('aria-selected') === 'false' && tab.textContent?.trim() === chatLabel);
        if (tabs.length === 1) tabs[0].click();
      }
      const session = sessions?.binding?.(sessionId)?.session;
      if (!legacy && session && session !== binding) {
        if (typeof session.loadThrough !== 'function') return 'unavailable';
        binding = session;
        await session.loadThrough(eventSeq);
      }
      if (i < 24) await waitFrame();
    }
    return jump.signal.aborted ? 'superseded' : 'missing';
  } catch {
    return jump.signal.aborted ? 'superseded' : 'unavailable';
  }
}
