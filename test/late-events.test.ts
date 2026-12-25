// Every kind of event Orca sends, come too late: from the chat before, from the turn before, or about a
// question that says something else by now. None may touch what goes on, and no words may be lost.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { FakeOrca } from './fake-orca.js'
import { connectOrca, OWNER, startServer } from './harness.js'

const T1 = 1_800_000_001_000
const T2 = T1 + 50
const question = (command: string) => ({
  kind: 'approval',
  promptId: 'p',
  tool: 'Bash',
  command,
  options: [{ id: 'once', label: 'Allow once', intent: 'allow_once' }]
})

/** A thread whose first turn, in chat:1, asked A. */
async function thread(t: TestContext) {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation: externalId, deliveryId } = server.ask('go')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  const conversation = { source: 'slack', externalId }
  const from = (paneKey: string, event: object) => ({ conversation, paneKey, ...event })
  await orca.events(
    from('chat:1', { kind: 'linked', agent: 'claude' }),
    from('chat:1', { kind: 'turn-started', at: T1 }),
    from('chat:1', { kind: 'prompt', prompt: question('A') })
  )
  const { store } = server
  const state = () => ({
    chat: store.get('SELECT pane_key, turn_id, has_chat FROM conversations'),
    open: store.all('SELECT id, body FROM prompts WHERE open = 1'),
    asked: store.get('SELECT count(*) AS n FROM prompts'),
    answers: store.all(`SELECT id, state FROM deliveries WHERE kind = 'answer'`)
  })
  /** The question open now is answered, and the answer waits. */
  const press = () => store.answer({ conversation: externalId, userId: OWNER, optionId: 'once' }, server.now())
  return { server, orca, conversation, deliveryId, from, state, press }
}
type Thread = Awaited<ReturnType<typeof thread>>

const snapshot = ({ from }: Thread, more: object, paneKey = 'chat:2') => ({
  kind: 'snapshot',
  conversations: [from(paneKey, { agent: 'claude', working: false, prompt: question('B'), ...more })]
})
/** What the thread has come to by the time the late event arrives. */
const by: Record<string, (thread: Thread, orca: FakeOrca) => Promise<void>> = {
  'another chat': async (thread, orca) => {
    await orca.hello()
    await orca.events(snapshot(thread, { turnId: T2 }))
  },
  'another chat, its turn unknown': async (thread, orca) => {
    await orca.hello()
    await orca.events(snapshot(thread, {}))
  },
  'another chat with the very same question': async (thread, orca) => {
    await orca.hello()
    await orca.events(snapshot(thread, { prompt: question('A') }))
  },
  'the next turn': ({ from }, orca) =>
    orca.events(
      from('chat:1', { kind: 'turn-started', at: T2 }),
      from('chat:1', { kind: 'prompt', prompt: question('B') })
    ),
  'the next turn, as a snapshot tells': async (thread, orca) => {
    await orca.hello()
    await orca.events(snapshot(thread, { turnId: T2 }, 'chat:1'))
  },
  'the next turn, over but for a question': ({ from }, orca) =>
    orca.events(
      from('chat:1', { kind: 'turn-started', at: T2 }),
      from('chat:1', { kind: 'prompt', prompt: { ...question('B'), kind: 'question', question: '?', outlivesTurn: true } }),
      from('chat:1', { kind: 'turn-ended', turnId: T2, at: T2 + 9, stopReason: 'success' })
    ),
  'other words of the question': ({ from }, orca) =>
    orca.events(from('chat:1', { kind: 'prompt', prompt: question('B') }))
}
const OTHER_CHAT = ['another chat', 'another chat, its turn unknown', 'another chat with the very same question']
const NEXT_TURN = ['the next turn', 'the next turn, as a snapshot tells', 'the next turn, over but for a question']
const late: { kind: string; event: object; by: string[]; words?: string }[] = [
  { kind: 'linked', event: { kind: 'linked', agent: 'claude' }, by: OTHER_CHAT },
  { kind: 'unlinked', event: { kind: 'unlinked' }, by: OTHER_CHAT },
  { kind: 'turn-started', event: { kind: 'turn-started', at: T1 }, by: [...OTHER_CHAT, ...NEXT_TURN] },
  { kind: 'prompt', event: { kind: 'prompt', prompt: question('A') }, by: OTHER_CHAT },
  {
    kind: 'answered',
    event: { kind: 'prompt', prompt: question('A'), answered: true, answeredWith: 'Allow once' },
    by: [...OTHER_CHAT, ...NEXT_TURN, 'other words of the question']
  },
  {
    kind: 'turn-ended',
    event: { kind: 'turn-ended', turnId: T1, at: T1 + 9, stopReason: 'success', lastAssistantMessage: 'last words' },
    by: [...OTHER_CHAT, ...NEXT_TURN],
    words: 'last words'
  },
  {
    kind: 'reply',
    event: { kind: 'reply', outcome: 'answered', prose: 'the answer', turnId: T1 },
    by: [...OTHER_CHAT, ...NEXT_TURN],
    words: 'the answer'
  }
]

for (const { kind, event, by: moves, words } of late) {
  for (const move of moves) {
    test(`late ${kind}, the thread being at ${move}: nothing changes${words ? ', and its words are kept' : ''}`, async (t) => {
      const all = await thread(t)
      const { server, orca, conversation, deliveryId, from, state, press } = all
      await by[move]!(all, orca)
      press()
      const before = state()
      assert.equal(before.open.length, 1)
      const ids = kind === 'reply' ? { deliveryIds: [deliveryId], answerDeliveryId: deliveryId } : {}
      await orca.events({ ...from('chat:1', event), ...ids })
      assert.deepEqual(state(), before)
      assert.deepEqual(server.replies(conversation.externalId), words ? [words] : [])
      assert.equal((await orca.deliveries()).length, 1, 'the answer still goes out')
    })
  }
}

test('what cannot be told from the present closes the question: it is answered in Orca then', async (t) => {
  // The same words in the next turn, and news that they were answered in one of the two.
  const one = await thread(t)
  await one.orca.events(
    one.from('chat:1', { kind: 'turn-started', at: T2 }),
    one.from('chat:1', { kind: 'prompt', prompt: question('A') }),
    one.from('chat:1', { kind: 'prompt', prompt: question('A'), answered: true })
  )
  assert.deepEqual(one.state().open, [])
  // Words that were replaced already come again: late, or changed back.
  const two = await thread(t)
  await two.orca.events(
    two.from('chat:1', { kind: 'prompt', prompt: question('B') }),
    two.from('chat:1', { kind: 'prompt', prompt: question('A') })
  )
  assert.deepEqual([two.state().open, two.state().asked!.n], [[], 2])
})

test('a new chat has the thread once its first turn starts', async (t) => {
  const { orca, from, state, press } = await thread(t)
  press()
  await orca.events(from('chat:2', { kind: 'linked', agent: 'claude' }), from('chat:2', { kind: 'turn-started', at: T2 }))
  const { chat, open, answers } = state()
  assert.deepEqual([chat!.pane_key, chat!.turn_id, open, answers[0]!.state], ['chat:2', T2, [], 'blocked'])
})
