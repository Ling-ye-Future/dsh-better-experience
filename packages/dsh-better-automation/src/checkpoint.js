export const CHECKPOINT_KIND = 'better-automation-checkpoint';

function ownCheckpoint(message) {
  const source = message?.source;
  const info = source?.[CHECKPOINT_KIND];
  if (typeof message?.id !== 'string' || !info || typeof info.debateId !== 'string'
    || !Number.isSafeInteger(info.round) || info.round < 1 || !['bot', 'patrol'].includes(info.kind)
    || !['inject', 'steer', 'followup'].includes(info.mode)) return null;
  return { id: message.id, kind: info.kind, round: info.round, mode: info.mode,
    excerpt: info.mode === 'inject' && typeof info.excerpt === 'string' ? info.excerpt.slice(0, 120) : '' };
}

export function findCheckpointInsertion(events, id) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(message => message.id === id)) return event;
  }
  return undefined;
}

function readCheckpointEvent(event) {
  if (event.type === 'agent/inbox/spliced') {
    // Agent inject/steer/followup append exactly one message per splice.
    if (event.data?.inserted?.length !== 1) return null;
    const checkpoint = ownCheckpoint(event.data.inserted[0]);
    return checkpoint && { ...checkpoint, queued: event.data.target === 'next-turn' };
  }
  if (event.type !== 'user/message' || event.surfaceOp !== 'append') return null;
  const checkpoint = ownCheckpoint(event.data);
  return checkpoint && { ...checkpoint, queued: false };
}

// Durable inbox and admission share an ID. If the inbox event is outside the
// loaded window, admission can render the same checkpoint until history prepends.
export const checkpointDefinition = {
  kind: CHECKPOINT_KIND,
  target: 'chat',
  match(event) {
    const data = readCheckpointEvent(event);
    return data ? { id: data.id, role: 'start' } : null;
  },
  start(_context, { event, location }) {
    return { ...readCheckpointEvent(event), seq: event.seq, time: event.time, location };
  },
  update({ state }, { event }) {
    return event.type === 'user/message' && state?.queued ? { ...state, queued: false } : state;
  },
  buildViewNode({ key, id, state }) {
    return state ? { key, id, kind: CHECKPOINT_KIND, target: 'chat', anchorSeq: state.seq,
      location: state.location, visibility: 'visible', groupTree: 'input', data: state } : null;
  },
};
