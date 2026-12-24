import assert from 'node:assert/strict'
import { test } from 'node:test'
import { done, received } from './fake-orca.js'
import { connectOrca, MEMBER, OWNER, startServer, STRANGER } from './harness.js'

test('a message wakes the bot, its answer comes back, and the next one continues the chat', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('Why does the deploy fail?')

  const [start] = await orca.deliveries()
  assert.equal(start?.kind, 'start')
  assert.equal(start.prompt, 'Why does the deploy fail?')
  assert.deepEqual(JSON.parse(Buffer.from(String(start.placeId), 'base64url').toString()), ['bot', 'bot-1'])
  assert.equal((start.asker as { role: string }).role, 'owner')
  await orca.accept(start)
  await orca.answer(start, 'A missing secret.')

  server.ask('Fix it', conversation)
  const [send] = await orca.deliveries()
  assert.equal(send?.kind, 'send')
  assert.equal(send.text, 'Fix it')
  await orca.accept(send)
  await orca.answer(send, 'Fixed.')

  assert.deepEqual(server.replies(conversation), ['A missing secret.', 'Fixed.'])
  assert.deepEqual(server.states(conversation), ['start done', 'send done'])
})

test('one conversation goes one delivery at a time, another does not wait for it', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const first = server.ask('one')
  server.ask('two', first.conversation)
  const other = server.ask('elsewhere')

  const batch = await orca.deliveries()
  assert.deepEqual(batch.map((d) => d.deliveryId), [first.deliveryId, other.deliveryId])
  assert.deepEqual(await orca.deliveries(), [])
  await orca.ack(received(batch[0]!))
  assert.deepEqual((await orca.deliveries()).map((d) => d.text), ['two'])
})

test('a delivery Orca never confirmed goes out again, the same one, once its lease ends', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  server.ask('hello')
  const [first] = await orca.deliveries()
  assert.deepEqual(await orca.deliveries(), [])
  server.clock.ahead += 30_000
  const [again] = await orca.deliveries()
  assert.deepEqual(again, first)
  await orca.ack(received(again!))
  server.clock.ahead += 60_000
  assert.deepEqual(await orca.deliveries(), [], 'never again once received')
})

test('a message no computer took for a day expires', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  server.clock.ahead += 24 * 60 * 60_000
  assert.deepEqual(await orca.deliveries(), [])
  assert.deepEqual(server.states(conversation), ['start expired'])
})

test('a crash in the middle of a delivery loses nothing and repeats nothing', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const taken = server.ask('received before the crash')
  const lost = server.ask('handed out, answer lost')
  const [first] = await orca.deliveries()
  await orca.ack(received(first!))

  await server.crash()
  orca.origin = server.origin
  // The hello still stands, so Orca can go on under it.
  server.clock.ahead += 30_000
  assert.deepEqual((await orca.deliveries()).map((d) => d.deliveryId), [lost.deliveryId])

  // A new hello lists what was received and never finished, once.
  const before = orca.helloRev
  await orca.hello()
  assert.ok(orca.helloRev > before)
  const polled = await orca.poll()
  assert.ok(polled.ok)
  assert.deepEqual(polled.value.unsettled, [
    { deliveryId: taken.deliveryId, conversation: first!.conversation }
  ])
  await orca.ack(done(first!, { outcome: 'unknown', reason: 'no_local_record' }))
  const next = await orca.poll()
  assert.ok(next.ok)
  assert.equal(next.value.unsettled, undefined)
  assert.deepEqual(server.states(taken.conversation), ['start done'])
})

test('repeated acks change nothing: the first done wins', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('hello')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  await orca.accept(start!)
  await orca.ack(done(start!, { outcome: 'refused', reason: 'bot_paused' }))
  const [shown] = server.store.show('bot-1', conversation)
  assert.deepEqual(shown!.deliveries[0]!.result, { outcome: 'accepted' })
  assert.deepEqual(server.states(conversation), ['start done'])
})

test('a chat deleted in Orca: the same message starts a new one, ahead of those behind it', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('one')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  server.ask('two', conversation)
  server.ask('three', conversation)
  const [send] = await orca.deliveries()
  await orca.ack(done(send!, { outcome: 'refused', reason: 'chat_gone' }))

  const [restart] = await orca.deliveries()
  assert.equal(restart?.kind, 'start')
  assert.equal(restart.prompt, 'two')
  assert.notEqual(restart.deliveryId, send!.deliveryId)
  await orca.accept(restart)
  assert.deepEqual((await orca.deliveries()).map((d) => [d.kind, d.text]), [['send', 'three']])
})

test('an unlinked chat frees its conversation, unless a newer chat already took it', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('one')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  const event = { conversation: start!.conversation, paneKey: 'chat:new' }
  await orca.events({ ...event, kind: 'linked', agent: 'claude' })
  await orca.events({ ...event, kind: 'unlinked', paneKey: 'chat:old' })
  server.ask('two', conversation)
  const [send] = await orca.deliveries()
  assert.equal(send?.kind, 'send')
  await orca.accept(send)
  await orca.events({ ...event, kind: 'unlinked' })
  server.ask('three', conversation)
  assert.equal((await orca.deliveries())[0]?.kind, 'start')
})

test('only the owner may ask, until Orca lists others', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('mine')
  assert.throws(() => server.ask('wake up', undefined, STRANGER), /may not ask/)
  assert.throws(() => server.ask('wake up', conversation, STRANGER), /may not ask/)
  assert.throws(() => server.ask('wake up', undefined, MEMBER), /may not ask/)

  orca.bots[0]!.members = [MEMBER]
  await orca.hello()
  const theirs = server.ask('may I?', undefined, MEMBER)
  assert.equal((await orca.deliveries()).length, 2)
  assert.deepEqual(server.states(theirs.conversation), ['start leased'])
})

test('losing access takes back what is still waiting', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server, [MEMBER])
  const { conversation } = server.ask('while I still may', undefined, MEMBER)
  orca.bots[0]!.members = []
  await orca.hello()
  assert.deepEqual(await orca.deliveries(), [])
  assert.deepEqual(server.states(conversation), ['start blocked'])
})

test('changing the owner takes back what is waiting, so no one is delivered as the owner they were', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server, [OWNER])
  const { conversation } = server.ask('one')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  server.store.addBot('bot-1', 'desk', OWNER)
  server.ask('taken by Orca', conversation)
  const [send] = await orca.deliveries()
  await orca.ack(received(send!))
  const waiting = server.ask('still waiting')

  server.store.addBot('bot-1', 'desk', 'U0NEWOWNER')
  assert.deepEqual(await orca.deliveries(), [])
  assert.deepEqual(server.states(waiting.conversation), ['start blocked'])
  // The chat turns out to be gone: the restart says who the author is now.
  await orca.ack(done(send!, { outcome: 'refused', reason: 'chat_gone' }))
  const [restart] = await orca.deliveries()
  assert.equal((restart!.asker as { role: string }).role, 'member')
})

test('a message taken back is not restarted when its chat turns out to be gone', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server, [OWNER])
  const { conversation } = server.ask('one')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  server.ask('two', conversation)
  const [send] = await orca.deliveries()
  server.store.addBot('bot-1', 'desk', 'U0NEWOWNER')
  await orca.ack(done(send!, { outcome: 'refused', reason: 'chat_gone' }))
  assert.deepEqual(await orca.deliveries(), [])
})

test('moving a bot to another computer runs nothing twice', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('once only')
  const waiting = server.ask('not taken yet')
  const [first] = await orca.deliveries()
  const token = server.store.issueToken('laptop')
  server.store.addBot('bot-1', 'laptop', OWNER)
  await orca.accept(first!)
  const other = await connectOrca({ origin: server.origin, token })
  server.clock.ahead += 30_000
  assert.deepEqual(await other.deliveries(), [])
  assert.deepEqual(
    [conversation, waiting.conversation].flatMap(server.states),
    ['start blocked', 'start blocked']
  )
})

test('a bot is woken only while its computer lists it and its Slack is connected', async (t) => {
  const server = await startServer(t)
  assert.throws(() => server.ask('too early'), /not connected yet/)
  const orca = await connectOrca(server)
  server.ask('waiting')
  await orca.call('DELETE', '/v1/connector/bots/bot-1/slack')
  assert.deepEqual(await orca.deliveries(), [])
  assert.throws(() => server.ask('gone'), /not connected yet/)
  await connectOrca(server)
  orca.bots.length = 0
  await orca.hello()
  assert.throws(() => server.ask('deleted in Orca'), /last hello/)
  assert.deepEqual(await orca.deliveries(), [])
})

test('a press answers its prompt, a stop names its turn, and both are for the owner alone', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server, [MEMBER])
  const { conversation } = server.ask('push it')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  const pane = { conversation: start!.conversation, paneKey: 'chat:1' }
  const prompt = (promptId: string) => ({
    kind: 'approval',
    promptId,
    tool: 'Bash',
    summary: 'git push',
    options: [
      { id: 'allow_once', label: 'Allow once' },
      { id: 'deny', label: 'Deny' }
    ]
  })
  await orca.events(
    { ...pane, kind: 'turn-started', at: 1_800_000_001_000 },
    { ...pane, kind: 'prompt', prompt: prompt('item-1') }
  )
  const now = Date.now()
  const press = { conversation, userId: OWNER, optionId: 'allow_once' }
  for (const userId of [STRANGER, MEMBER]) {
    assert.throws(() => server.store.answer({ ...press, userId }, now), /only the owner/)
    assert.throws(() => server.store.cancel(conversation, userId, now), /only the owner/)
  }
  assert.throws(() => server.store.answer({ ...press, optionId: 'allow_all' }, now), /no open prompt/)

  // Two prompts with the same options: a press has to say which.
  await orca.events({ ...pane, kind: 'prompt', prompt: prompt('item-2') })
  assert.throws(() => server.store.answer(press, now), /several open prompts/)
  await orca.events({ ...pane, kind: 'prompt', prompt: prompt('item-2'), answered: true })

  server.store.answer(press, now)
  const [answer] = await orca.deliveries()
  assert.deepEqual([answer?.kind, answer?.promptId, answer?.optionId], ['answer', 'item-1', 'allow_once'])
  await orca.accept(answer!)
  assert.throws(() => server.store.answer(press, now), /no open prompt/, 'closed by its own answer')

  server.store.cancel(conversation, OWNER, now)
  const [cancel] = await orca.deliveries()
  assert.deepEqual([cancel?.kind, cancel?.turnId], ['cancel', 1_800_000_001_000])

  // They aren't messages, of which one person can send 30 in a while.
  for (let sent = 1; sent < 30; sent++) {
    server.ask('more', conversation)
  }
  assert.throws(() => server.ask('one too many', conversation), /too many/)

  await orca.events({ ...pane, kind: 'prompt', prompt: prompt('item-3') })
  await orca.call('DELETE', '/v1/connector/bots/bot-1/slack')
  assert.throws(() => server.store.answer(press, now), /not connected/)
  assert.throws(() => server.store.cancel(conversation, OWNER, now), /not connected/)
})

test('one past its time is not handed out again, and its late result still counts', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation } = server.ask('push it')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  const prompt = { kind: 'approval', promptId: 'p', tool: 'Bash', options: [{ id: 'once', label: 'Allow once' }] }
  await orca.events(
    { conversation: start!.conversation, paneKey: 'chat:1', kind: 'turn-started', at: 1_800_000_001_000 },
    { conversation: start!.conversation, paneKey: 'chat:1', kind: 'prompt', prompt }
  )
  server.store.answer({ conversation, userId: OWNER, optionId: 'once' }, server.now())
  const [answer] = await orca.deliveries()
  server.clock.ahead += 5 * 60_000 + 1_000
  assert.deepEqual(await orca.deliveries(), [])
  await orca.accept(answer!)
  assert.deepEqual(server.states(conversation), ['start done', 'answer done'])
  assert.deepEqual(server.store.show('bot-1')[0]!.openPrompts, [])
})
