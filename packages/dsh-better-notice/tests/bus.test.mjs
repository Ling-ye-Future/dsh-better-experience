/**
 * Bus tests: SSE framing, replay, bounded retention, client release, and the
 * guarantee that no sensitive field can reach the wire.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { NoticeHub, formatEvent, readLastEventId, NOTICE_PATH } from '../lib/bus.js'

/** A response stub that records what the hub wrote. */
class FakeResponse extends EventEmitter {
  chunks = []
  status = undefined
  headers = undefined
  ended = false
  writeHead(status, headers) { this.status = status; this.headers = headers; return this }
  write(chunk) { this.chunks.push(String(chunk)); return true }
  end() { this.ended = true; this.emit('close'); return this }
  /** The full body written so far. */
  get text() { return this.chunks.join('') }
}

/** Parse the `data:` payloads out of an SSE body. */
function dataFrames(text) {
  return text
    .split('\n\n')
    .map(block => block.split('\n').find(line => line.startsWith('data: ')))
    .filter(Boolean)
    .map(line => JSON.parse(line.slice(6)))
}

test('the endpoint path is a stable literal', () => {
  assert.equal(NOTICE_PATH, '/dsh-notice/events')
})

test('formatEvent produces one well-formed SSE frame', () => {
  const frame = formatEvent({ id: '7', kind: 'turn', title: '标题', body: '回合已完成', timestamp: 123 })
  assert.match(frame, /^id: 7\nevent: notice\ndata: /)
  assert.ok(frame.endsWith('\n\n'))
  const payload = JSON.parse(frame.split('data: ')[1])
  assert.deepEqual(payload, { id: '7', kind: 'turn', title: '标题', body: '回合已完成', timestamp: 123 })
})

test('publish assigns ids and notifies attached clients', () => {
  const hub = new NoticeHub()
  const res = new FakeResponse()
  hub.attach(res, undefined)
  const stored = hub.publish({ kind: 'turn', title: 'T', body: 'B' })
  assert.equal(stored.id, '1')
  assert.equal(hub.clientCount, 1)
  const frames = dataFrames(res.text)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].id, '1')
  assert.equal(frames[0].kind, 'turn')
  hub.dispose()
})

test('Last-Event-ID replays only the missed events', () => {
  const hub = new NoticeHub()
  for (let i = 1; i <= 5; i++) hub.publish({ kind: 'turn', title: `T${i}`, body: 'B' })
  const res = new FakeResponse()
  hub.attach(res, '3')
  const ids = dataFrames(res.text).map(f => f.id)
  assert.deepEqual(ids, ['4', '5'], 'only events after the acknowledged id are replayed')
  hub.dispose()
})

test('replay is skipped entirely when the client is up to date', () => {
  const hub = new NoticeHub()
  hub.publish({ kind: 'turn', title: 'T', body: 'B' })
  const res = new FakeResponse()
  hub.attach(res, '1')
  assert.deepEqual(dataFrames(res.text), [])
  hub.dispose()
})

test('a fresh client does not replay retained notifications', () => {
  const hub = new NoticeHub()
  for (let i = 1; i <= 3; i++) hub.publish({ kind: 'turn', title: `T${i}`, body: 'B' })
  const res = new FakeResponse()
  hub.attach(res, undefined)
  assert.deepEqual(dataFrames(res.text), [], 'a new renderer receives no historical notifications')
  hub.publish({ kind: 'turn', title: 'future', body: 'B' })
  assert.deepEqual(dataFrames(res.text).map(f => f.id), ['4'], 'future events remain live')
  hub.dispose()
})

test('empty and invalid Last-Event-ID values never replay history', () => {
  for (const value of ['', 'not-a-number', '-1', '1.5', 'Infinity']) {
    const hub = new NoticeHub()
    hub.publish({ kind: 'turn', title: 'old', body: 'B' })
    const res = new FakeResponse()
    hub.attach(res, value)
    assert.deepEqual(dataFrames(res.text), [], `invalid id ${JSON.stringify(value)} is a fresh connection`)
    hub.dispose()
  }
})

test('the buffer is bounded by count', () => {
  const hub = new NoticeHub({ bufferSize: 4 })
  for (let i = 1; i <= 20; i++) hub.publish({ kind: 'turn', title: `T${i}`, body: 'B' })
  assert.equal(hub.buffered.length, 4)
  assert.deepEqual(hub.buffered.map(e => e.id), ['17', '18', '19', '20'])
  hub.dispose()
})

test('the buffer is bounded by age', () => {
  let now = 0
  const hub = new NoticeHub({ now: () => now, ttlMs: 1000 })
  hub.publish({ kind: 'turn', title: 'old', body: 'B' })
  now = 5000
  hub.publish({ kind: 'turn', title: 'new', body: 'B' })
  assert.equal(hub.buffered.length, 1)
  assert.equal(hub.buffered[0].title, 'new')
  hub.dispose()
})

test('a dropped client is released and stops receiving frames', () => {
  const hub = new NoticeHub()
  const res = new FakeResponse()
  const release = hub.attach(res, undefined)
  assert.equal(hub.clientCount, 1)
  res.emit('close')
  assert.equal(hub.clientCount, 0)
  const before = res.chunks.length
  hub.publish({ kind: 'turn', title: 'T', body: 'B' })
  assert.equal(res.chunks.length, before, 'a released client receives nothing')
  assert.equal(release(), true)
  hub.dispose()
})

test('dispose ends every stream, clears the buffer, and is idempotent', () => {
  const hub = new NoticeHub()
  const a = new FakeResponse()
  const b = new FakeResponse()
  hub.attach(a, undefined)
  hub.attach(b, undefined)
  hub.publish({ kind: 'turn', title: 'T', body: 'B' })
  hub.dispose()
  assert.equal(a.ended, true)
  assert.equal(b.ended, true)
  assert.equal(hub.clientCount, 0)
  assert.equal(hub.buffered.length, 0)
  assert.doesNotThrow(() => hub.dispose())
})

test('publishing after dispose is a no-op', () => {
  const hub = new NoticeHub()
  hub.dispose()
  assert.equal(hub.publish({ kind: 'turn', title: 'T', body: 'B' }), undefined)
})

test('a refused attach after dispose reports 503', () => {
  const hub = new NoticeHub()
  hub.dispose()
  const res = new FakeResponse()
  hub.attach(res, undefined)
  assert.equal(res.status, 503)
  assert.equal(hub.clientCount, 0)
})

test('readLastEventId prefers the header and falls back to the query', () => {
  assert.equal(readLastEventId({ headers: { 'last-event-id': '9' }, url: '/x' }), '9')
  assert.equal(readLastEventId({ headers: {}, url: '/x?lastEventId=4' }), '4')
  assert.equal(readLastEventId({ headers: {}, url: '/x' }), undefined)
  assert.equal(readLastEventId({ headers: {}, url: '::not a url::' }), undefined)
})

test('no sensitive field can reach the wire', () => {
  const hub = new NoticeHub()
  const res = new FakeResponse()
  hub.attach(res, undefined)
  // A caller that carelessly forwards raw event fields must not leak them: the
  // hub copies only the known notification keys.
  hub.publish({
    kind: 'ask',
    title: '会话标题',
    body: '模型正在等待你的回答',
    sessionId: 's1',
    // Everything below must be dropped.
    question: 'SECRET-QUESTION',
    answer: 'SECRET-ANSWER',
    error: 'SECRET-ERROR-DETAIL',
    reason: { kind: 'error', error: { message: 'SECRET-REASON' } },
  })
  const wire = res.text
  for (const secret of ['SECRET-QUESTION', 'SECRET-ANSWER', 'SECRET-ERROR-DETAIL', 'SECRET-REASON']) {
    assert.ok(!wire.includes(secret), `${secret} must never be serialized`)
  }
  const payload = dataFrames(wire)[0]
  assert.deepEqual(Object.keys(payload).sort(), ['body', 'id', 'kind', 'sessionId', 'timestamp', 'title'])
  hub.dispose()
})

test('release removes the close listener and periodic heartbeat comments fire only while attached', async () => {
  const hub = new NoticeHub({ heartbeatMs: 20 })
  const res = new FakeResponse()
  const release = hub.attach(res, undefined)
  assert.equal(res.listenerCount('close'), 1)

  await new Promise(resolve => setTimeout(resolve, 55))
  assert.match(res.text, /: heartbeat\n\n/)

  release()
  assert.equal(res.listenerCount('close'), 0)
  const snapshotAfterRelease = res.text
  await new Promise(resolve => setTimeout(resolve, 45))
  assert.equal(res.text, snapshotAfterRelease, 'heartbeat stops once the last client detaches')
  hub.dispose()
})
