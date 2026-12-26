// Where the bot must not speak or act, however it got there.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Delivery, type FakeOrca } from './fake-orca.js'
import { BOT, CHANNEL, type FakeSlack } from './fake-slack.js'
import { asker, startSlack, until } from './slack-harness.js'

const AT = `<@${BOT}>`
const only = { app: { onlyOwner: true, channels: [CHANNEL] } }
const accepts = { safeParse: () => ({ success: true, data: null }) }

/** A request that is being worked on, and said to be. */
async function working(slack: FakeSlack, orca: FakeOrca, next: () => Promise<Delivery>) {
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  await until('working', () => slack.posts(asked.ts).length === 1)
  return { asked, start }
}
const answers = (slack: FakeSlack) => slack.posts().filter((text) => !/Working on it/.test(text))

test('a channel shared with another company is no place for the bot', async (t) => {
  const { slack, orca, next, server, settle } = await startSlack(t, only)
  const shared = slack.write('U0OWNER', `${AT} secret report`)
  await slack.deliver(slack.event({ channel_type: 'group', ...shared }, 'message', { is_ext_shared_channel: true }))
  await settle()
  assert.deepEqual(await orca.deliveries(), [])

  for (const state of [{ is_ext_shared: true }, { is_pending_ext_shared: true }, { is_shared: true }]) {
    slack.channels.set(CHANNEL, {})
    server.clock.ahead += 10_000
    const { start } = await working(slack, orca, next)
    slack.messages = slack.messages.filter(({ user }) => user !== BOT)
    // Shared while the bot was working; Slack says nothing of it.
    slack.channels.set(CHANNEL, state)
    await orca.answer(start, 'internal')
    await settle()
    assert.deepEqual(slack.posts(), [])
    const said = slack.callsTo('chat.postMessage').length
    await slack.say('U0OWNER', `${AT} and now?`)
    await slack.say('U0STRANGER', `${AT} and me?`)
    await settle()
    assert.deepEqual(await orca.deliveries(), [])
    assert.equal(slack.callsTo('chat.postMessage').length, said)
    assert.deepEqual(slack.ephemeral, [])
  }
})

test('an answer waits while Slack will not say what the channel is', async (t) => {
  const { slack, orca, next, settle } = await startSlack(t, only)
  const { start } = await working(slack, orca, next)
  slack.failNext(
    'conversations.info',
    { status: 500, error: 'internal_error' },
    { error: 'missing_scope' },
    { hang: true }
  )
  await orca.answer(start, 'the answer')
  await until('asked', () => slack.failures.get('conversations.info')!.length < 3)
  assert.deepEqual(answers(slack), [])
  await until('posted', () => answers(slack).length === 1)
  assert.equal(slack.failures.get('conversations.info')!.length, 0)
  await settle()
  assert.deepEqual(answers(slack), ['the answer'])
})

test('a missing permission is named in the log, and nothing else Slack might say there', async (t) => {
  const { slack, server } = await startSlack(t, { app: { onlyOwner: true, channels: ['C0PUBLIC'] } })
  slack.channels.set('C0PUBLIC', { is_private: false })
  await slack.say('U0OWNER', `${AT} hello`, { channel: 'C0PUBLIC' })
  const failed = () => server.logs.filter((line) => line.includes('slack-error')).map((line) => JSON.parse(line))
  await until('logged', () => failed().length > 0)
  const { method, code, needed } = failed()[0]
  assert.deepEqual([method, code, needed], ['conversations.info', 'missing_scope', 'channels:read'])

  slack.failNext('conversations.info', { error: 'missing_scope', needed: 'groups:read,xoxb-1-secret,<b>' })
  await until('logged', () => failed().some((each) => each.needed === 'groups:read'))
  assert.doesNotMatch(server.logs.join(), /secret|<b>/)
})

test('what waits for a computer goes when its channel is shared, or the bot is put out of it', async (t) => {
  for (const state of [{ is_ext_shared: true }, null]) {
    const { slack, orca, server, stopBot, startBot, settle } = await startSlack(t, only)
    await slack.say('U0OWNER', `${AT} do it`)
    await until('queued', () => server.store.show('bot-1').length === 1)
    if (state) {
      slack.channels.set(CHANNEL, state)
    } else {
      slack.failNext('conversations.info', { error: 'channel_not_found' })
      slack.failNext('conversations.members', { error: 'channel_not_found' })
    }
    // The check runs when the bot starts, and every minute.
    await stopBot()
    await startBot()
    await settle()
    assert.deepEqual(await orca.deliveries(), [])
  }
})

test('a group direct message is not a channel', async (t) => {
  const { slack, orca, settle } = await startSlack(t, { app: { onlyOwner: true, channels: [] } })
  slack.channels.set('C0GROUP', { is_mpim: true })
  const message = slack.write('U0OWNER', `${AT} in a group`, { channel: 'C0GROUP' })
  await slack.deliver(slack.event(message, 'app_mention'))
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
})

test('disconnected while it works: nothing more is said, "Working on it" goes', async (t) => {
  const { slack, orca, next, settle } = await startSlack(t, only)
  const { asked, start } = await working(slack, orca, next)
  await orca.call('DELETE', '/v1/connector/bots/bot-1/slack')
  await until('taken down', () => slack.posts().length === 0)
  await orca.answer(start, 'too late')
  await slack.say('U0OWNER', `${AT} hello?`)
  await slack.say('U0STRANGER', `${AT} hello?`)
  await settle()
  assert.deepEqual([slack.posts(), slack.ephemeral, await orca.deliveries()], [[], [], []])
  assert.ok(!slack.reactionsOn(asked).includes('white_check_mark'))
})

test('a channel taken off the list between two posts, or while a limit is waited out, gets no more', async (t) => {
  const { slack, orca, next, limits, settle } = await startSlack(t, { ...only, bot: { paceMs: 100 } })
  const { start } = await working(slack, orca, next)
  await orca.answer(start, 'word '.repeat(6_000))
  await until('first part', () => answers(slack).length === 1)
  limits({ onlyOwner: true, channels: ['C0NEW'] })
  await sleep(400)
  assert.equal(answers(slack).length, 1)

  limits({ onlyOwner: true, channels: [CHANNEL] })
  const second = await working(slack, orca, next)
  slack.failNext('chat.postMessage', { status: 429, error: 'ratelimited', retryAfter: 1 })
  await orca.answer(second.start, 'late')
  await until('limited', () => slack.failures.get('chat.postMessage')!.length === 0)
  limits({ onlyOwner: true, channels: ['C0NEW'] })
  await sleep(1_200)
  await settle()
  assert.ok(!slack.posts().includes('late'))
})

test('a direct message is not answered to someone who lost access meanwhile', async (t) => {
  const { slack, orca, next, settle } = await startSlack(t, { members: ['U0MEMBER'] })
  const direct = { channel: 'D0MEMBER', channel_type: 'im' }
  const ask = async () => {
    await slack.say('U0MEMBER', 'hello', direct)
    const delivery = await next()
    await orca.accept(delivery)
    return delivery
  }
  await orca.answer(await ask(), 'while a member')
  await until('answered', () => slack.posts().includes('while a member'))
  const start = await ask()
  await until('working', () => slack.posts().some((text) => /Working/.test(text)))
  orca.bots[0]!.members = []
  await orca.hello()
  await orca.answer(start, 'too late')
  await settle()
  assert.ok(!slack.posts().includes('too late'))
})

test("an app's words in the owner's name are not the owner's", async (t) => {
  const { slack, orca, next, settle } = await startSlack(t, only)
  await slack.say('U0OWNER', `${AT} from an app`, { app_id: 'A0OTHER' })
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
  const root = slack.write('U0OWNER', 'also from an app', { app_id: 'A0OTHER' })
  await slack.say('U0OWNER', `${AT} what is that?`, { thread_ts: root.ts })
  assert.deepEqual(asker(await next()).context, [{ kind: 'bot', text: 'also from an app' }])
})

for (const [name, failures] of [
  ['both landed', [{ after: true, hang: true }, { after: true, hang: true }]],
  ['only the first landed', [{ after: true, status: 500, error: 'internal_error' }, { status: 500, error: 'internal_error' }]]
] as const) {
  test(`two posts whose results were lost are told apart: ${name}`, async (t) => {
    const { slack, orca, next, settle } = await startSlack(t, only)
    slack.failNext('chat.postMessage', ...failures)
    const asked = await slack.say('U0OWNER', `${AT} go`)
    const start = await next()
    await orca.accept(start)
    await until('working landed', () => slack.posts().length === 1)
    await orca.answer(start, 'THE ANSWER')
    await until('checked', () => slack.reactionsOn(asked).includes('white_check_mark'))
    // Not just one post: that is "Working on it" while the answer waits for its second try.
    await until('only the answer', () => slack.posts().join() === 'THE ANSWER')
    await settle()
    assert.deepEqual(slack.posts(), ['THE ANSWER'])
  })
}

test('an answer whose result was lost is not taken for a "Working on it" that never landed', async (t) => {
  const { slack, orca, next, server, stopBot, startBot, settle } = await startSlack(t, only)
  slack.failNext('chat.postMessage', { hang: true })
  await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  await until('tried', () => server.logs.some((line) => line.includes('chat.postMessage')))
  await stopBot()
  slack.failNext('chat.postMessage', { after: true, hang: true })
  await orca.answer(start, 'THE ANSWER')
  await startBot()
  await until('tried', () => slack.failures.get('chat.postMessage')!.length === 0)
  await settle()
  await settle()
  assert.deepEqual(answers(slack), ['THE ANSWER'])
  // Not deleted as the other one and then posted again, either.
  assert.deepEqual([slack.posts().length, slack.callsTo('chat.delete').length], [1, 0])
})


test('a thread Slack will not read holds up only itself, and not for ever', async (t) => {
  const { slack, orca, next, server } = await startSlack(t, only)
  const root = slack.write('U0MEMBER', 'before')
  slack.failNext(
    'conversations.replies',
    ...Array.from({ length: 200 }, () => ({ status: 500, error: 'internal_error' }))
  )
  await slack.say('U0OWNER', `${AT} in a thread`, { thread_ts: root.ts })
  await slack.say('U0OWNER', `${AT} urgent`)
  const urgent = await next()
  assert.equal(urgent.prompt, 'urgent')
  await orca.accept(urgent)
  server.clock.ahead += 3 * 60_000
  const late = await next()
  assert.deepEqual([late.prompt, asker(late).context], ['in a thread', [{ kind: 'unreadable' }]])
})

test('the agent gets what was typed', async (t) => {
  const { slack, next } = await startSlack(t, only)
  const root = slack.write('U0MEMBER', 'x &lt; y')
  await slack.say('U0OWNER', `${AT} run a &amp;&amp; b &gt; c &amp;lt; d`, { thread_ts: root.ts })
  const start = await next()
  assert.equal(start.prompt, 'run a && b > c &lt; d')
  assert.equal(asker(start).context[0]!.text, 'x < y')
})

test('one turn can post only so much; its answer still comes', async (t) => {
  const { slack, orca, next, settle } = await startSlack(t, only)
  const { start } = await working(slack, orca, next)
  const post = (replyId: string, turnId: number, text: string) =>
    orca.call(
      'POST',
      '/v1/connector/replies',
      { v: 1, replyId, conversation: start.conversation, turnId, text },
      accepts
    )
  for (let i = 0; i < 60; i++) {
    await post(`r${i}`, 1, `note ${i}`)
  }
  await orca.answer(start, `${'long answer '.repeat(2_700)}end`)
  await until('answered', () => slack.posts().some((text) => text.endsWith('end')))
  await settle()
  const notes = slack.posts().filter((text) => text.startsWith('note'))
  assert.equal(notes.length, 10)
  assert.equal(slack.posts().filter((text) => /more than it may/.test(text)).length, 1)
  // Turns of its own making are no way round it.
  for (let turn = 2; turn < 90; turn++) {
    await post(`t${turn}`, turn, `again ${turn}`)
  }
  await settle()
  await settle()
  assert.ok(slack.posts().length < 60, `${slack.posts().length} posts`)
})

test('one answer calls on five people at most', async (t) => {
  const { slack, orca, next } = await startSlack(t, only)
  const { start } = await working(slack, orca, next)
  const crowd = Array.from({ length: 12 }, (_, i) => `${i % 2 ? '<' : '&lt;'}@U0P${i}>`).join(' ')
  await orca.answer(start, `Hi ${crowd}`)
  await until('answered', () => slack.posts().some((text) => text.startsWith('Hi')))
  const post = slack.posts().find((text) => text.startsWith('Hi'))!
  assert.equal(post.match(/(<|&lt;)@/g)!.length, 5)
  assert.equal(post.replaceAll('\u200b', ''), `Hi ${crowd}`)
})
