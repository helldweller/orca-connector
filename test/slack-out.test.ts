// What the bot shows in Slack, and that it survives whatever fails on the way.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { done, type Delivery, type FakeOrca } from './fake-orca.js'
import { BOT } from './fake-slack.js'
import { SlackStore } from '../src/store/slack-store.js'
import { startSlack, until } from './slack-harness.js'

const AT = `<@${BOT}>`

const ended = (orca: FakeOrca, delivery: Delivery, outcome: string, more: object = {}) =>
  orca.events({
    kind: 'reply',
    conversation: delivery.conversation,
    deliveryIds: [delivery.deliveryId],
    answerDeliveryId: delivery.deliveryId,
    outcome,
    ...more
  })

test('eyes on the message, one "Working on it", then the answer in the thread, a check, and no more', async (t) => {
  const { slack, orca, next, settle } = await startSlack(t)
  const asked = await slack.say('U0OWNER', `${AT} go`)
  await until('eyes', () => slack.reactionsOn(asked).includes('eyes'))
  assert.deepEqual(slack.posts(), [], 'nothing runs yet')
  const start = await next()
  await orca.accept(start)
  await until('working', () => slack.posts(asked.ts).length === 1)
  assert.match(slack.posts()[0]!, /Working on it/)
  await slack.say('U0OWNER', 'and more', { thread_ts: asked.ts })
  const more = await next()
  await orca.accept(more)
  await settle()
  assert.equal(slack.posts().length, 1)
  await orca.answer(start, '**Done**')
  await until('answered', () => slack.posts().includes('**Done**'))
  await settle()
  assert.equal(slack.posts().length, 2, 'the other message is still being worked on')
  await ended(orca, more, 'unattributed')
  await until('all over', () => slack.posts().length === 1)
  assert.deepEqual(slack.posts(asked.ts), ['**Done**'])
  assert.deepEqual(slack.reactionsOn(asked), ['white_check_mark'])
  const [post] = slack.callsTo('chat.postMessage').slice(-1)
  assert.deepEqual([post!.args.unfurl_links, post!.args.link_names], ['false', 'false'])
})

test('an answer to a direct message is not put in a thread', async (t) => {
  const { slack, orca, next } = await startSlack(t)
  await slack.say('U0OWNER', 'hi', { channel: 'D0OWNER', channel_type: 'im' })
  const start = await next()
  await orca.accept(start)
  await orca.answer(start, 'hello')
  await until('answered', () => slack.posts().includes('hello'))
  const post = slack.messages.find(({ text }) => text === 'hello')!
  assert.deepEqual([post.channel, post.thread_ts], ['D0OWNER', undefined])
})

test('an ending without words gets some, silence stays silent', async (t) => {
  const { slack, orca, next, settle } = await startSlack(t)
  const run = async (outcome: string, more: object = {}) => {
    const asked = await slack.say('U0OWNER', `${AT} ${outcome}`)
    const start = await next()
    await orca.accept(start)
    await ended(orca, start, outcome, more)
    await until(`${outcome} over`, () => slack.reactionsOn(asked).length === 0 || outcome === 'answered')
    await settle()
    return slack.posts(asked.ts).join()
  }
  assert.match(await run('interrupted'), /stopped before it answered/)
  assert.match(await run('cancelled'), /Stopped/)
  assert.match(await run('failed', { failure: { category: 'usage_limit' } }), /usage limit/)
  assert.match(await run('failed', { failure: { category: 'model_unavailable' } }), /Choose a different model in Orca/)
  assert.match(await run('no_answer', { toolsRan: true }), /may have run/)
  assert.equal(await run('unattributed'), '')
  assert.equal(await run('quiet'), '')
  assert.equal(await run('answered', { prose: '`NO_REPLY`' }), '')
})

test('a message Orca never took is told of', async (t) => {
  const { slack, orca, server, next } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} paused`)
  await orca.ack(done(await next(), { outcome: 'refused', reason: 'bot_paused' }))
  await until('told', () => slack.posts().some((text) => /paused in Orca/.test(text)))
  const late = await slack.say('U0OWNER', `${AT} late`)
  await until('queued', () => server.store.show('bot-1').length === 2)
  server.store.expire(server.now() + 25 * 60 * 60_000)
  await until('told', () => slack.posts(late.ts).some((text) => /didn't come online/.test(text)))
})

test('no words of a bot call a whole channel or a group', async (t) => {
  const { slack, orca, next } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  await orca.answer(
    start,
    'Hi <!channel> <!here|here> <!subteam^S0123> &lt;!everyone&gt; <\\!channel> <&#33;here> @channel @here, <@U0OWNER>: a <!-- comment -->'
  )
  await until('answered', () => slack.posts().some((text) => text.startsWith('Hi')))
  const post = slack.posts().find((text) => text.startsWith('Hi'))!
  assert.doesNotMatch(post, /(<|&lt;)(\\*!|&#33;)|@(channel|here|everyone)/)
  assert.match(post, /<@U0OWNER>/)
  assert.equal(post.replaceAll('\u200b', '').includes('<!subteam^S0123>'), true)
})

test('a long answer goes in parts, in order, with its code blocks whole', async (t) => {
  const { slack, orca, next } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  const code = Array.from({ length: 1_500 }, (_, i) => `line ${i}`).join('\n')
  await orca.answer(start, `Here:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nThe end.`)
  await until('answered', () => slack.posts().some((text) => text.endsWith('The end.')))
  const parts = slack.posts().filter((text) => !text.includes('Working'))
  assert.ok(parts.length > 1 && parts.every((part) => part.length <= 12_000))
  for (const part of parts) {
    assert.equal(part.match(/^```/gm)!.length % 2, 0)
  }
  const lines = parts.join('\n').match(/^line \d+$/gm)
  assert.deepEqual(lines, code.split('\n'))
})

test('a question only Orca can answer is pointed there, once', async (t) => {
  const { slack, orca, next, settle } = await startSlack(t)
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  const prompt = {
    kind: 'prompt',
    conversation: start.conversation,
    paneKey: 'chat:1',
    prompt: { kind: 'unsupported', promptId: 'p1', text: 'a form' }
  }
  await orca.events(prompt)
  await orca.events(prompt)
  const cards = () => slack.messages.filter(({ text }) => text === 'The agent has a question.')
  await until('told', () => cards().length === 1)
  await settle()
  assert.equal(cards().length, 1)
  assert.equal(cards()[0]!.thread_ts, asked.ts)
  assert.match(slack.read(cards()[0]!), /only be answered in Orca/)
})

test('questions of a chat deleted in Orca are closed, and nothing is left as working', async (t) => {
  const { slack, orca, next, server } = await startSlack(t)
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  const pane = { conversation: start.conversation, paneKey: 'chat:1' }
  await orca.events(
    { ...pane, kind: 'linked', agent: 'claude' },
    { ...pane, kind: 'prompt', prompt: { kind: 'question', promptId: 'p', question: '?', options: [] } }
  )
  await until('working', () => slack.posts().some((text) => /Working/.test(text)))
  await orca.events({ ...pane, kind: 'unlinked' })
  await until('taken down', () => !slack.posts().some((text) => /Working/.test(text)))
  assert.deepEqual(server.store.show('bot-1')[0]!.openPrompts, [])
  assert.deepEqual(slack.reactionsOn(asked), [])
})

test('"Working on it" goes when the computer does, and when Orca loses the request', async (t) => {
  const { slack, orca, next, server } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  const working = () => slack.posts().some((text) => /Working/.test(text))
  await until('working', working)
  server.clock.ahead += 4 * 60_000
  await until('gone', () => !working())
  await orca.poll()
  await until('back', working)
  new SlackStore(server.store).endLost(server.now() + 16 * 60_000)
  await until('gone for good', () => !working())
})

for (const [name, failure] of [
  ['Slack posted but its answer was lost', { after: true, hang: true }],
  ['Slack posted but said it failed', { after: true, status: 500, error: 'internal_error' }],
  ['the post never arrived', { hang: true }]
] as const) {
  test(`an answer is posted once when ${name}`, async (t) => {
    const { slack, orca, next, settle } = await startSlack(t)
    await slack.say('U0OWNER', `${AT} go`)
    const start = await next()
    await orca.accept(start)
    await until('working', () => slack.posts().length === 1)
    slack.failNext('chat.postMessage', failure)
    await orca.answer(start, 'the answer')
    await until('settled', () => !slack.posts().some((text) => /Working/.test(text)))
    await until('answered', () => slack.posts().length > 0)
    await settle()
    assert.deepEqual(slack.posts(), ['the answer'])
  })
}

test('a stop between taking a message and answering it loses and repeats nothing', async (t) => {
  const { slack, orca, next, stopBot, startBot, settle } = await startSlack(t)
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  await until('working', () => slack.posts().length === 1)
  // Slack takes the answer while this side goes down, so nobody hears that it did.
  slack.failNext('chat.postMessage', { after: true, hang: true })
  await orca.answer(start, 'the answer')
  await until('posted', () => slack.posts().includes('the answer'))
  await stopBot()
  await startBot()
  await until('settled', () => slack.reactionsOn(asked).includes('white_check_mark'))
  await until('working taken down', () => slack.posts().length === 1)
  await settle()
  assert.deepEqual(slack.posts(), ['the answer'])
})

test('an answer that comes while the bot is not running is posted once it is', async (t) => {
  const { slack, orca, next, stopBot, startBot } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await stopBot()
  await orca.accept(start)
  await orca.answer(start, 'the answer')
  await startBot()
  await until('posted', () => slack.posts().length > 0)
  assert.deepEqual(slack.posts(), ['the answer'])
})

test('a rate limit is waited out, and only by what it is for', async (t) => {
  const { slack, orca, next, server } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  await until('working', () => slack.posts().length === 1)
  slack.failNext('chat.postMessage', { status: 429, error: 'ratelimited', retryAfter: 1 })
  await orca.answer(start, 'the answer')
  await until('limited', () => server.logs.some((line) => line.includes('slack-limited')))
  const from = performance.now()
  await slack.say('U0OWNER', `${AT} meanwhile`)
  assert.equal((await next()).prompt, 'meanwhile')
  await until('answered', () => slack.posts().includes('the answer'))
  assert.ok(performance.now() - from > 700)
  assert.equal(slack.posts().filter((text) => text === 'the answer').length, 1)
})

test('an answer Slack will not take is given up, and the next one goes', async (t) => {
  const { slack, orca, next } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} one`)
  const one = await next()
  await orca.accept(one)
  await until('working', () => slack.posts().length === 1)
  slack.failNext('chat.postMessage', { error: 'is_archived' })
  await orca.answer(one, 'first')
  await slack.say('U0OWNER', `${AT} two`)
  const two = await next()
  await orca.accept(two)
  await orca.answer(two, 'second')
  await until('second', () => slack.posts().includes('second'))
  assert.ok(!slack.posts().includes('first'))
})

test('a channel taken off the list hears nothing more, but "Working on it" still goes', async (t) => {
  const { slack, orca, next, limits, settle } = await startSlack(t)
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  await until('working', () => slack.posts().length === 1)
  limits({ onlyOwner: false, channels: ['C0OTHER'] })
  await orca.answer(start, 'the answer')
  await until('taken down', () => slack.posts().length === 0)
  await slack.say('U0OWNER', 'and?', { thread_ts: asked.ts })
  await settle()
  assert.deepEqual([slack.posts(), await orca.deliveries()], [[], []])
})

test('a Slack app removed and given back goes on in its threads, without what was left over', async (t) => {
  const { slack, orca, next, server, stopBot, startBot, settle } = await startSlack(t)
  const store = new SlackStore(server.store)
  const { slack: app } = server.store.bot('bot-1')!
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  await stopBot()
  await orca.answer(start, 'left over')
  store.removeApp('bot-1')
  assert.throws(() => server.ask('hi'), /not connected/)
  store.setApp('bot-1', app!)
  server.store.setConnected(1, 'bot-1', true)
  await startBot()
  await settle()
  assert.ok(!slack.posts().includes('left over'))
  await slack.say('U0OWNER', 'still here?', { thread_ts: asked.ts })
  const more = await next()
  await orca.accept(more)
  await orca.answer(more, 'yes')
  await until('answered', () => slack.posts(asked.ts).includes('yes'))
})

test('answers Orca kept while this server was away are posted in the order they were asked', async (t) => {
  const { slack, orca, next } = await startSlack(t)
  const asked = await slack.say('U0OWNER', `${AT} 0`)
  const taken = [await next()]
  await orca.accept(taken[0]!)
  for (let index = 1; index < 7; index++) {
    await slack.say('U0OWNER', String(index), { thread_ts: asked.ts })
    taken.push(await next())
    await orca.accept(taken[index]!)
  }
  // Orca hands over what it kept in the order of the deliveries' ids.
  const replies = taken.map(({ conversation, deliveryId }, index) => ({
    kind: 'reply',
    conversation,
    deliveryIds: [deliveryId],
    answerDeliveryId: deliveryId,
    outcome: 'answered',
    prose: `answer ${index}`,
    turnId: 1_800_000_000_000 + index
  }))
  await orca.events(...replies.sort((a, b) => (a.answerDeliveryId < b.answerDeliveryId ? -1 : 1)))
  const answers = () => slack.posts(asked.ts).filter((text) => /answer/.test(text))
  await until('posted', () => answers().length === 7)
  assert.deepEqual(answers(), taken.map((_, index) => `answer ${index}`))
})
