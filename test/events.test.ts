import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConnectorReplyResponse } from './orca-client.generated.mjs'
import { connectOrca, OWNER, startServer } from './harness.js'

async function answered(t: Parameters<typeof startServer>[0]) {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  const pane = { conversation: start!.conversation, paneKey: 'chat:1' }
  const batch = (seq: number, events: object[], helloRev = orca.helloRev) =>
    orca.call('POST', '/v1/connector/events', { v: 1, helloRev, seq, events })
  return { server, orca, conversation, start: start!, pane, batch }
}
const TURN = 1_800_000_001_000

test('a repeated batch, or one under an old hello, changes nothing', async (t) => {
  const { server, orca, conversation, pane, batch } = await answered(t)
  const ended = (words: string, turnId: number) => ({
    ...pane,
    kind: 'turn-ended',
    turnId,
    at: turnId + 1,
    stopReason: 'success',
    origin: 'delivery',
    lastAssistantMessage: words
  })
  assert.deepEqual(await batch(5, [ended('one', TURN)]), { ok: true, value: undefined })
  assert.deepEqual(await batch(5, [ended('same number, other words', TURN + 9)]), {
    ok: true,
    value: undefined
  })
  const old = orca.helloRev
  await orca.hello()
  const stale = await batch(6, [ended('stale', TURN + 19)], old)
  assert.ok(!stale.ok)
  assert.deepEqual([stale.status, stale.error], [409, 'hello_required'])
  // Its 204 was lost, so Orca reports the same turn end again under the new hello.
  await batch(1, [ended('one', TURN)])
  assert.deepEqual(server.replies(conversation), ['one'])
})

test('an answer that comes two ways is kept once; a note posted before it is kept too', async (t) => {
  const { server, orca, conversation, start, pane } = await answered(t)
  const { deliveryId } = start
  const post = (replyId: string, text: string) =>
    orca.call(
      'POST',
      '/v1/connector/replies',
      { v: 1, replyId, conversation: pane.conversation, turnId: TURN, text, answerDeliveryId: deliveryId },
      ConnectorReplyResponse
    )
  const note = await post('r1', 'Looking at the logs.')
  assert.ok(note.ok)
  assert.equal(note.value.status, 'posted')
  assert.deepEqual(await post('r1', 'Looking at the logs.'), note, 'a retry gets the same answer')

  const reply = {
    kind: 'reply',
    conversation: pane.conversation,
    deliveryIds: [deliveryId],
    answerDeliveryId: deliveryId,
    outcome: 'answered',
    prose: 'Fixed.',
    turnId: TURN
  }
  await orca.events(reply)
  await orca.events(reply)
  await post('outcome-1', 'Fixed.')
  await orca.events({
    ...pane,
    kind: 'turn-ended',
    turnId: TURN,
    at: TURN + 1,
    stopReason: 'success',
    lastAssistantMessage: 'Fixed.'
  })
  assert.deepEqual(server.replies(conversation), ['Looking at the logs.', 'Fixed.'])
})

test('what the owner types in Orca stays there', async (t) => {
  const { server, orca, conversation, pane } = await answered(t)
  const ended = { ...pane, kind: 'turn-ended', turnId: TURN, at: TURN + 1, stopReason: 'success' }
  await orca.events({ ...ended, origin: 'local', lastAssistantMessage: 'private' })
  await orca.events({
    ...pane,
    kind: 'prompt',
    prompt: { kind: 'question', promptId: 'p', question: 'private?', options: [], raisedBy: 'orca' }
  })
  const [shown] = server.store.show('bot-1', conversation)
  assert.deepEqual([shown!.replies, shown!.openPrompts], [[], []])
})

test('an unreadable event is dropped alone, and so is an unreadable part of a snapshot', async (t) => {
  const { server, orca, conversation, pane } = await answered(t)
  await orca.events(
    { kind: 'from-a-newer-orca' },
    { ...pane, kind: 'turn-ended', turnId: 'not a time' },
    { ...pane, kind: 'turn-ended', turnId: TURN, at: TURN, stopReason: null, lastAssistantMessage: 'kept' }
  )
  assert.deepEqual(server.replies(conversation), ['kept'])

  const prompt = {
    kind: 'approval',
    promptId: 'item-1',
    tool: 'Bash',
    options: [{ id: 'deny', label: 'Deny' }]
  }
  const entry = { ...pane, agent: 'claude', working: true, turnId: TURN + 5, prompt }
  const openPrompts = () => server.store.show('bot-1', conversation)[0]!.openPrompts.length
  await orca.events({ kind: 'snapshot', conversations: [{ paneKey: 7 }, entry] })
  assert.equal(openPrompts(), 1, 'a prompt raised while Orca reconnected comes only in the snapshot')
  await orca.events({ kind: 'snapshot', conversations: [{ ...entry, prompt: { kind: 'odd' } }] })
  assert.equal(openPrompts(), 1, 'an unreadable prompt says nothing about the one shown')
  await orca.events({ kind: 'snapshot', conversations: [{ ...entry, prompt: null }] })
  assert.equal(openPrompts(), 0, 'answered in Orca meanwhile')
  assert.ok(server.store.cancel(conversation, OWNER, Date.now()), 'the snapshot named the running turn')
})
