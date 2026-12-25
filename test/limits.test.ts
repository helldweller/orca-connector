// What one computer, or a stolen token, can cost the server; and that a real Orca never runs into it.
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { connect } from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { ConnectorOutbox, ConnectorOutboxSender } from './orca-client.generated.mjs'
import type { FakeOrca } from './fake-orca.js'
import { connectOrca, startServer } from './harness.js'

/** Sends the headers and the start of a body; the returned call sends the rest and gives the status. */
function unfinished(server: { origin: string; token: string }, method: string, path: string, body: object) {
  const text = JSON.stringify(body)
  const sent = request(`${server.origin}/v1/connector/${path}`, {
    method,
    headers: { authorization: `Bearer ${server.token}`, 'content-length': Buffer.byteLength(text) }
  })
  sent.write(text.slice(0, 5))
  return () =>
    new Promise<number>((resolve, reject) => {
      sent.on('response', (response) => resolve(response.resume().statusCode!)).on('error', reject)
      sent.end(text.slice(5))
    })
}

/** Sends items as Orca's own queue does: one request at a time, halving a batch that is refused. */
async function sendAsOrca(orca: FakeOrca, path: string, field: string, items: object[], headSize: number) {
  const statuses: number[] = []
  const outbox = new ConnectorOutbox({ headSize: () => headSize, initial: [...items] } as never)
  const send = async (batch: object[], helloRev: number, seq: number) => {
    const body = { v: 1, helloRev, seq: seq + 1, [field]: batch }
    const sent = await orca.call('POST', `/v1/connector/${path}`, body)
    statuses.push(sent.ok ? 204 : sent.status!)
    return sent.ok ? null : sent
  }
  const sender = new ConnectorOutboxSender(outbox, send as never, () => orca.helloRev, () => 0)
  sender.flush()
  while (outbox.size) {
    await sleep(10)
  }
  return statuses
}

const replyEvent = (conversation: string, id: string, prose: string, turnId?: number) => ({
  kind: 'reply',
  conversation: { source: 'slack', externalId: conversation },
  deliveryIds: [id],
  answerDeliveryId: id,
  outcome: 'answered',
  prose,
  ...(turnId ? { turnId } : {})
})

test('a request begun before its token was revoked does nothing after', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  // Revoking raises the revision by one, which is easy to guess.
  const helloRev = orca.helloRev + 1
  const requests = [
    unfinished(server, 'PUT', 'hello', {
      v: 1,
      orcaVersion: 'x',
      bots: [{ id: 'bot-1', agent: 'claude', members: ['U0INTRUDER'] }]
    }),
    unfinished(server, 'POST', 'poll', { v: 1, helloRev }),
    unfinished(server, 'POST', 'replies', {
      v: 1,
      replyId: 'r',
      conversation: { source: 'slack', externalId: conversation },
      turnId: 1,
      text: 'forged'
    })
  ]
  await sleep(100)
  server.store.revokeToken('desk')
  assert.deepEqual(await Promise.all(requests.map((finish) => finish())), [401, 401, 401])
  const refused = await fetch(`${server.origin}/v1/connector/access-requests`)
  // Orca shows its owner a refusal only with words for them.
  assert.match(((await refused.json()) as { message: string }).message, /may have been revoked/)
  assert.throws(() => server.ask('let me in', undefined, 'U0INTRUDER'), /may not ask/)
  assert.deepEqual(server.states(conversation), ['start queued'])
  assert.deepEqual(server.replies(conversation), [])
})

test('saving a reply does not slow down with the number already saved', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  const from = performance.now()
  // Worst case: every reply names the same turn.
  for (let batch = 0; batch < 4; batch++) {
    const ids = Array.from({ length: 4_000 }, (_, i) => `${batch}-${i}`)
    await orca.events(...ids.map((id) => replyEvent(conversation, id, `answer ${id}`, 7)))
  }
  const ms = performance.now() - from
  assert.equal(server.replies(conversation).length, 16_000)
  assert.ok(ms < 5_000, `took ${Math.round(ms)} ms`)
})

test('a batch of too many events is refused, and Orca gets all of it through in halves', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  const events = Array.from({ length: 5_001 }, (_, i) => replyEvent(conversation, `d${i}`, `a${i}`))
  const statuses = await sendAsOrca(orca, 'events', 'events', events, 5_001)
  assert.deepEqual(statuses, [413, 204, 204])
  assert.equal(server.replies(conversation).length, 5_001)
})

test('too many acks are refused, and unknown or repeated ones leave no trace in the log', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  server.ask('hello')
  const [start] = await orca.deliveries()
  const { deliveryId } = start!
  const acks = [
    ...Array.from({ length: 500 }, () => ({ deliveryId, step: 'received' })),
    ...Array.from({ length: 501 }, (_, i) => ({ deliveryId: `unknown-${i}`, step: 'received' }))
  ]
  const logged = () => server.logs.filter((line) => line.includes('"event":"ack"')).length
  assert.deepEqual((await sendAsOrca(orca, 'acks', 'acks', acks, 1_001))[0], 413)
  assert.equal(logged(), 1)
  // A real Orca sends 100 at a time.
  assert.deepEqual(await sendAsOrca(orca, 'acks', 'acks', acks.slice(0, 200), 100), [204, 204])
  assert.equal(logged(), 1)
})

test('the log line of a batch stays short whatever the batch holds', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  await orca.events(...Array.from({ length: 2_000 }, (_, i) => replyEvent(conversation, `d${i}`, 'x')))
  assert.ok(Math.max(...server.logs.map((line) => line.length)) < 300)
})

test('a computer holds one poll: a newer one ends it, and one under an old hello does not', async (t) => {
  const server = await startServer(t, { holdMs: 20_000 })
  const orca = await connectOrca(server)
  const from = performance.now()
  const first = orca.poll()
  await sleep(100)
  const stale = await orca.call('POST', '/v1/connector/poll', { v: 1, helloRev: orca.helloRev - 1 })
  assert.ok(!stale.ok && stale.status === 409)
  const second = orca.poll().then((polled) => ({ polled, ms: performance.now() - from }))
  const ended = await first
  assert.ok(ended.ok && performance.now() - from < 15_000)
  // Were two Orcas to share a token, each waits before it asks again, so they never race.
  assert.deepEqual(ended.value.control, { reconnect: true })
  server.ask('hello')
  const { polled } = await second
  assert.ok(polled.ok)
  assert.equal(polled.value.deliveries.length, 1, 'the newer poll is the one that gets work')
})

test('a posted reply may be as long as Orca makes one, and no longer than 128 KB', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  const post = async (replyId: string, text: string) => {
    const at = { source: 'slack', externalId: conversation }
    const body = { v: 1, replyId, conversation: at, turnId: 1, text }
    const sent = await orca.call('POST', '/v1/connector/replies', body, {
      safeParse: () => ({ success: true, data: null })
    })
    return sent.ok ? 200 : sent.status
  }
  // An answer at its cap with thirty review notes at theirs, which Orca folds into the text.
  assert.equal(await post('long', 'я'.repeat(16 * 1024 + 30 * 1_256)), 200)
  assert.equal(await post('huge', 'я'.repeat(64 * 1024 + 1)), 413)
  assert.equal(server.replies(conversation).length, 1)
})

test('stopping waits three seconds for a client that never finishes its request', async (t) => {
  const server = await startServer(t)
  const { port, hostname } = new URL(server.origin)
  const socket = connect(Number(port), hostname)
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  socket.write('GET / HTTP/1.1\r\nHost: x\r\n')
  await sleep(100)
  const from = performance.now()
  await Promise.race([server.stop(), sleep(6_000)])
  const ms = performance.now() - from
  assert.ok(ms > 2_500 && ms < 5_000, `took ${Math.round(ms)} ms`)
})
