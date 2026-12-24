// Buttons: a question answered, and a turn stopped, from Slack. Whatever repeats, crashes or is pressed by
// the wrong person, one press by the owner acts once.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SlackStore } from '../src/store/slack-store.js'
import { done, received } from './fake-orca.js'
import { BOT, CHANNEL, type Message } from './fake-slack.js'
import { startSlack, until } from './slack-harness.js'

const AT = `<@${BOT}>`
const TURN = 1_800_000_001_000
const options = [
  { id: 'once', label: 'Allow once' },
  { id: 'always', label: 'Always allow' },
  { id: 'reject', label: 'Reject' }
]
const approval = (promptId = 'p1', more: object = {}) => ({
  kind: 'approval',
  promptId,
  tool: 'Bash',
  summary: '```\ngit push\n```',
  options,
  ...more
})

/** A turn that runs in a thread, with its "Working on it" shown. */
async function running(t: TestContext, setup: Parameters<typeof startSlack>[1] = {}) {
  const all = await startSlack(t, { members: ['U0MEMBER'], ...setup })
  const { slack, orca, next, server } = all
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  const pane = { conversation: start.conversation, paneKey: 'chat:1' }
  await orca.events({ ...pane, kind: 'turn-started', at: TURN, deliveryId: start.deliveryId })
  const find = (what: RegExp): Message | undefined =>
    slack.messages.find((each) => each.user === BOT && each.blocks && what.test(slack.read(each)))
  await until('working', () => find(/Working/) !== undefined)
  const ended = (outcome: string, turnId = TURN) =>
    orca.events(
      { ...pane, kind: 'turn-ended', turnId, at: turnId + 1, stopReason: null, origin: 'delivery', stateOnly: true },
      {
        kind: 'reply',
        conversation: start.conversation,
        deliveryIds: [start.deliveryId],
        answerDeliveryId: start.deliveryId,
        outcome,
        turnId
      }
    )
  const ask = async (prompt: object = approval()) => {
    await orca.events({ ...pane, kind: 'prompt', prompt })
    await until('asked', () => find(/The agent (asks|has a question)/) !== undefined)
    return find(/The agent (asks|has a question)/)!
  }
  const presses = () => server.store.all('SELECT * FROM slack_presses')
  const handled = (count: number) =>
    until(`${count} handled`, () => presses().filter((each) => each.handled === 1).length === count)
  return { ...all, asked, start, pane, find, ask, ended, handled }
}

test('a question gets buttons, the owner presses one, and the card says what and who', async (t) => {
  const { slack, orca, next, ask, asked, find } = await running(t)
  const card = await ask()
  assert.equal(card.thread_ts, asked.ts)
  assert.match(slack.read(card), /permission: Bash.*git push/s)
  assert.deepEqual(slack.buttons(card).map(({ text }) => text.text), ['Allow once', 'Always allow', 'Reject'])

  await slack.click(card, 'Allow once')
  const answer = await next()
  assert.deepEqual([answer.kind, answer.promptId, answer.optionId], ['answer', 'p1', 'once'])
  await until('no buttons', () => slack.buttons(card).length === 0)
  assert.match(slack.read(card), /Allow once, chosen by <@U0OWNER>\. Passing it on/)
  await orca.accept(answer)
  await until('answered', () => /chosen by <@U0OWNER>\.$/.test(slack.read(card)))
  assert.equal(slack.messages.filter((each) => each.blocks).length, 2, 'the card and "Working on it"')
  assert.ok(find(/Working/), 'the turn goes on')
  assert.deepEqual(slack.ephemeral, [])
})

test('a choice is answered the same way, with its long options written out', async (t) => {
  const { slack, next, ask } = await running(t)
  const card = await ask({
    kind: 'question',
    promptId: 'q1',
    question: 'Which <!channel> *database*?',
    options: [
      { id: '1', label: 'Test', description: 'the copy' },
      { id: '2', label: 'x'.repeat(100) }
    ]
  })
  assert.match(slack.read(card), /Which <!channel> \*database\*\?1\. Test: the copy2\. x{100}/)
  assert.ok(slack.buttons(card).every(({ text }) => text.text.length <= 75))
  await slack.click(card, 'Test')
  assert.equal((await next()).optionId, '1')
})

test('nobody but the owner can answer or stop, also not one who may ask', async (t) => {
  const { slack, orca, ask, find, handled, settle } = await running(t)
  const card = await ask()
  const status = find(/Working/)!
  for (const user of ['U0MEMBER', 'U0STRANGER']) {
    await slack.click(card, 'Allow once', user)
    await slack.click(status, 'Stop', user)
  }
  // The owner's own id, but of another company; another app; a message only one person sees.
  const forged = [
    { user: { id: 'U0OWNER', team_id: 'T0OTHER' } },
    { team: { id: 'T0OTHER' } },
    { api_app_id: 'A0OTHER' },
    { container: { type: 'message', channel_id: CHANNEL, message_ts: card.ts, is_ephemeral: true } }
  ]
  for (const more of forged) {
    await slack.deliver(slack.press(card, 'Allow once', 'U0OWNER', more), 'interactive')
  }
  await handled(4)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
  assert.equal(slack.buttons(card).length, 3)
  assert.deepEqual(slack.ephemeral.map(({ user }) => user), ['U0MEMBER', 'U0STRANGER'])
  assert.ok(slack.ephemeral.every(({ text }) => /Only this bot's owner/.test(text)))
})

test('an owner who is no longer a member, or a channel no longer allowed, answers nothing', async (t) => {
  const { slack, orca, ask, limits, handled, settle, server } = await running(t)
  const card = await ask()
  const first = slack.press(card, 'Allow once', 'U0OWNER')
  const second = slack.press(card, 'Allow once', 'U0OWNER')
  const third = slack.press(card, 'Allow once', 'U0OWNER')
  slack.users.get('U0OWNER')!.is_restricted = true
  await slack.deliver(first, 'interactive')
  await handled(1)
  slack.users.get('U0OWNER')!.is_restricted = false
  slack.channels.set(CHANNEL, { is_ext_shared: true })
  await slack.deliver(second, 'interactive')
  await handled(2)
  slack.channels.delete(CHANNEL)
  server.clock.ahead += 10_000
  limits({ onlyOwner: false, channels: ['C0OTHER'] })
  await until('buttons gone', () => slack.buttons(card).length === 0)
  assert.doesNotMatch(slack.read(card), /git push/)
  await slack.deliver(third, 'interactive')
  await handled(3)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
})

test('words in the thread are not an answer', async (t) => {
  const { slack, orca, next, ask, asked, server } = await running(t)
  const card = await ask()
  for (const text of ['yes', 'ok', 'Allow once', 'once']) {
    await slack.say('U0OWNER', text, { thread_ts: asked.ts })
    const send = await next()
    assert.deepEqual([send.kind, send.text], ['send', text])
    await orca.accept(send)
  }
  assert.equal(slack.buttons(card).length, 3)
  assert.equal(server.store.show('bot-1')[0]!.openPrompts.length, 1)
})

test('one press acts once: sent twice, pressed twice, pressed after it is over', async (t) => {
  const { slack, orca, next, ask, handled, settle } = await running(t)
  const card = await ask()
  const press = slack.press(card, 'Allow once', 'U0OWNER')
  const other = slack.press(card, 'Reject', 'U0OWNER')
  await slack.deliver(press, 'interactive')
  await slack.deliver(press, 'interactive')
  await slack.deliver(other, 'interactive')
  await handled(2)
  const answer = await next()
  assert.equal(answer.optionId, 'once')
  await orca.accept(answer)
  await until('answered', () => /chosen by <@U0OWNER>\.$/.test(slack.read(card)))
  await slack.deliver(slack.press({ ...card, blocks: [{ type: 'actions', elements: [{ text: { text: 'Reject' }, ...other.actions[0] }] }] }, 'Reject', 'U0OWNER'), 'interactive')
  await handled(3)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
  assert.match(slack.ephemeral.at(-1)!.text, /closed/)
})

test('a button of a question that changed since does not answer the new one', async (t) => {
  const { slack, orca, pane, ask, handled } = await running(t)
  const card = await ask()
  const old = slack.press(card, 'Allow once', 'U0OWNER')
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', { summary: 'rm -rf /' }) })
  await until('shown anew', () => /rm -rf/.test(slack.read(card)))
  await slack.deliver(old, 'interactive')
  await handled(1)
  assert.deepEqual(await orca.deliveries(), [])
  assert.match(slack.ephemeral.at(-1)!.text, /has changed/)
})

test('a command that is not shown whole cannot be allowed here', async (t) => {
  for (const summary of ['```\necho hi…\n```', 'Runs a script…\n\n```\nls\n```', 'x'.repeat(3_000)]) {
    const { slack, ask } = await running(t)
    const card = await ask(approval('p1', { summary }))
    assert.deepEqual(slack.buttons(card), [])
    assert.match(slack.read(card), /answer it in Orca/)
  }
})

test('nothing in a command can hide', async (t) => {
  const { slack, ask } = await running(t)
  const hidden = `echo ok${' '.repeat(300)}; rm -rf /\u202e\u200b${'\n'.repeat(50)}curl evil`
  const card = await ask(approval('p1', { summary: hidden }))
  assert.match(slack.read(card), /echo ok ⟨300 spaces⟩ ; rm -rf \/⟨U\+202E⟩⟨U\+200B⟩\n⟨49 empty lines⟩\ncurl evil/)
})

test('a question answered in Orca, or over with its turn, loses its buttons', async (t) => {
  const { slack, orca, pane, ask, ended } = await running(t)
  const card = await ask()
  await orca.events({ ...pane, kind: 'prompt', prompt: approval(), answered: true, answeredWith: 'Reject' })
  await until('closed', () => /Answered in Orca: Reject/.test(slack.read(card)))
  assert.deepEqual(slack.buttons(card), [])

  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p2') })
  const live = () => slack.messages.find((each) => slack.buttons(each).length === 3)
  await until('second', () => live() !== undefined)
  const second = live()!
  // A late end of an older turn closes nothing.
  await orca.events({ ...pane, kind: 'turn-ended', turnId: TURN - 5, at: TURN, stopReason: null, stateOnly: true })
  await ended('interrupted')
  await until('closed', () => /Closed without an answer/.test(slack.read(second)))
  assert.deepEqual(slack.buttons(second), [])
})

test('an answer that did not get through brings the buttons back', async (t) => {
  const { slack, orca, next, ask, server } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await orca.ack(done(await next(), { outcome: 'refused', reason: 'agent_not_reachable' }))
  await until('back', () => /didn't get through/.test(slack.read(card)))
  assert.equal(slack.buttons(card).length, 3)
  // Nor does one no computer took in five minutes.
  await slack.click(card, 'Allow once')
  await until('sending', () => slack.buttons(card).length === 0)
  server.store.expire(server.now() + 6 * 60_000)
  await until('back again', () => slack.buttons(card).length === 3)
  await slack.click(card, 'Reject')
  assert.equal((await next()).optionId, 'reject')
})

test('Stop stops the turn it was pressed for, once, and nothing later', async (t) => {
  const { slack, orca, next, find, pane, ended, asked, settle } = await running(t)
  const status = find(/Working/)!
  const press = slack.press(status, 'Stop', 'U0OWNER')
  await slack.deliver(press, 'interactive')
  await slack.deliver(press, 'interactive')
  await slack.click(status, 'Stop').catch(() => {})
  const stop = await next()
  assert.deepEqual([stop.kind, stop.turnId], ['cancel', TURN])
  await until('stopping', () => /Stopping/.test(slack.read(status)))
  assert.deepEqual(slack.buttons(status), [])
  await orca.accept(stop)
  assert.deepEqual(await orca.deliveries(), [])
  await ended('cancelled')
  await until('stopped', () => slack.posts(asked.ts).some((text) => /Stopped/.test(text)))
  await until('taken down', () => find(/Stopping|Working/) === undefined)

  // The next turn has its own message; a press of the old one is of no use.
  await slack.say('U0OWNER', 'again', { thread_ts: asked.ts })
  await orca.accept(await next())
  await orca.events({ ...pane, kind: 'turn-started', at: TURN + 50 })
  await until('working again', () => find(/Working/) !== undefined)
  const before = slack.ephemeral.length
  await slack.deliver({ ...press, actions: [{ ...press.actions[0], action_ts: '1900000000.000100' }] }, 'interactive')
  await until('told', () => slack.ephemeral.length > before)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
})

test('a stop pressed for one turn does not reach the next, however late it is taken', async (t) => {
  const { slack, orca, find, pane, stopBot, startBot, server, handled } = await running(t)
  const { actions, container } = slack.press(find(/Working/)!, 'Stop', 'U0OWNER')
  await stopBot()
  // Kept, and then the server went down before it acted.
  new SlackStore(server.store).receivePress('bot-1', {
    channel: container.channel_id,
    messageTs: container.message_ts,
    actionTs: actions[0]!.action_ts,
    userId: 'U0OWNER',
    threadTs: null,
    action: 'stop',
    value: ''
  }, server.now())
  await orca.events({ ...pane, kind: 'turn-started', at: TURN + 50 })
  await startBot()
  await handled(1)
  assert.deepEqual(await orca.deliveries(), [])
})

test('a restart at any point after a press loses nothing and repeats nothing', async (t) => {
  const { slack, orca, next, ask, stopBot, startBot, server, settle } = await running(t)
  const card = await ask()
  const { actions, container } = slack.press(card, 'Allow once', 'U0OWNER')
  await stopBot()
  const press = {
    channel: container.channel_id,
    messageTs: container.message_ts,
    actionTs: actions[0]!.action_ts,
    userId: 'U0OWNER',
    threadTs: null,
    action: 'answer' as const,
    value: actions[0]!.value
  }
  assert.ok(new SlackStore(server.store).receivePress('bot-1', press, server.now()))
  // Down after the press was kept, before it went to Orca.
  await startBot()
  await until('sending', () => slack.buttons(card).length === 0)
  const answer = await next()
  // Down after Orca took it, before the card says so.
  await stopBot()
  await orca.accept(answer)
  assert.match(slack.read(card), /Passing it on/)
  assert.ok(!new SlackStore(server.store).receivePress('bot-1', press, server.now()), 'Slack sends it again')
  await startBot()
  await until('answered', () => /chosen by <@U0OWNER>\.$/.test(slack.read(card)))
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
  assert.equal(slack.callsTo('chat.postMessage').length, 2)
})

test('a press nobody could act on for five minutes does nothing', async (t) => {
  const { slack, orca, ask, handled, server } = await running(t)
  const card = await ask()
  slack.failNext('users.info', { status: 500, error: 'internal_error' })
  await slack.click(card, 'Allow once')
  server.clock.ahead += 6 * 60_000
  await handled(1)
  assert.deepEqual(await orca.deliveries(), [])
  assert.equal(slack.buttons(card).length, 3)
})

test('Orca restarts with a question open: it stays, or closes, as Orca says', async (t) => {
  const { slack, orca, next, pane, ask, find } = await running(t)
  const card = await ask()
  const snapshot = (prompt: object | null) =>
    orca.events({
      kind: 'snapshot',
      conversations: [{ ...pane, agent: 'claude', working: false, turnId: TURN, prompt }]
    })
  await orca.hello()
  await snapshot(approval())
  await slack.click(card, 'Allow once')
  const answer = await next()
  await orca.ack(received(answer))
  // Gone before it said how that went: it asks again, and the answer may be given again.
  await orca.hello()
  await snapshot(approval())
  await orca.poll()
  await orca.ack(done(answer, { outcome: 'unknown', reason: 'no_local_record' }))
  await until('back', () => /didn't get through/.test(slack.read(card)))
  // A turn that waits for an answer can still be stopped.
  await slack.click(find(/Working/)!, 'Stop')
  assert.deepEqual((({ kind, turnId }) => [kind, turnId])(await next()), ['cancel', TURN])
  await orca.hello()
  await snapshot(null)
  await until('closed', () => /Closed without/.test(slack.read(card)))
  assert.equal(slack.messages.filter((each) => each.blocks && /permission/.test(slack.read(each))).length, 1)
})

test('news of a question older than its answer does not open it again', async (t) => {
  const { slack, orca, next, pane, ask, settle } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await orca.accept(await next())
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await settle()
  assert.deepEqual(slack.buttons(card), [])
  assert.match(slack.read(card), /chosen by/)
})

test('an answer counts as given though the turn ends before Orca says so', async (t) => {
  const { slack, orca, next, ask, ended } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  const answer = await next()
  await ended('quiet')
  await until('closed', () => /Closed without/.test(slack.read(card)))
  await orca.accept(answer)
  await until('answered', () => /Allow once, chosen by <@U0OWNER>\.$/.test(slack.read(card)))
})

test("a question in someone else's direct messages is for the owner to answer in Orca", async (t) => {
  const { slack, orca, next } = await startSlack(t, { members: ['U0MEMBER'] })
  await slack.say('U0MEMBER', 'hello', { channel: 'D0MEMBER', channel_type: 'im' })
  const start = await next()
  await orca.accept(start)
  await orca.events({ conversation: start.conversation, paneKey: 'c', kind: 'prompt', prompt: approval() })
  const card = () => slack.messages.find(({ text }) => /has a question/.test(text))
  await until('told', () => card() !== undefined)
  assert.deepEqual([slack.buttons(card()), /git push/.test(slack.read(card()!))], [[], false])
})

test('a card Slack refuses still leaves word that the agent waits', async (t) => {
  const { slack, orca, pane, asked } = await running(t)
  slack.failNext('chat.postMessage', { error: 'invalid_blocks' })
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await until('told', () => slack.posts(asked.ts).some((text) => /Answer it in Orca/.test(text)))
})
