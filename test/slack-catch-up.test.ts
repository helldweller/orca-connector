// What was written while the server was off or its connection was broken: Slack sends no event of it, so it
// is read after the next connection. A message that is only `write`n here is one Slack sent no event of.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SlackBot } from '../src/slack/bot.js'
import { SlackStore } from '../src/store/slack-store.js'
import { Store } from '../src/store/store.js'
import { BOT, CHANNEL, FakeSlack, TEAM, type Message } from './fake-slack.js'
import { asker, startSlack, TOKENS, until } from './slack-harness.js'

const AT = `<@${BOT}>`
const HOUR = 60 * 60_000
const DM = { channel: 'D0OWNER', channel_type: 'im' }

type Rig = Awaited<ReturnType<typeof startSlack>>
const logged = ({ server }: Pick<Rig, 'server'>, event: string): Record<string, unknown>[] =>
  server.logs.map((line) => JSON.parse(line)).filter((line) => line.event === event)
/** Runs `happens`, and then waits until what was missed by then is read. */
const caughtUp = async (rig: Rig, happens: () => unknown) => {
  const before = logged(rig, 'slack-caught-up').length
  await happens()
  await until('caught up', () => logged(rig, 'slack-caught-up').length > before)
  return logged(rig, 'slack-caught-up').at(-1)!
}
const drop = ({ slack }: Rig) => slack.sockets.forEach((socket) => socket.terminate())
/** All a bot was asked, in the order it was handed on. */
const requests = ({ server }: Pick<Rig, 'server'>, bot = 'bot-1'): string[] =>
  server.store
    .all<{ said: string }>(
      `SELECT coalesce(body ->> 'prompt', body ->> 'text') AS said
       FROM deliveries JOIN conversations USING (external_id) WHERE bot_id = ? ORDER BY deliveries.rowid`,
      bot
    )
    .map(({ said }) => said)
/** The time now, as Slack writes it; what is written without one lies a little ahead. */
const soon = ({ server }: Rig, ms = 0): string => ((server.now() + ms) / 1000).toFixed(6)

/** A thread the bot leads already. */
async function thread({ slack, orca, next }: Rig, more: Partial<Message> = {}): Promise<Message> {
  const root = await slack.say('U0OWNER', `${AT} root`, more)
  await orca.accept(await next())
  return root
}

test('while the server was off: channels, direct messages and threads, old and new, each once and in order', async (t) => {
  const rig = await startSlack(t)
  const { slack, server, stopBot, startBot, settle } = rig
  const root = await thread(rig)
  await slack.say('U0OWNER', 'hello', DM)
  await until('asked', () => requests(rig).length === 2)
  await stopBot()

  slack.pageSize = 2
  for (const text of ['one', 'two', 'three']) {
    slack.write('U0OWNER', text, { thread_ts: root.ts })
    slack.write('U0OWNER', `dm ${text}`, DM)
  }
  const fresh = slack.write('U0OWNER', `${AT} new`)
  slack.write('U0OWNER', 'new, one', { thread_ts: fresh.ts })
  slack.write('U0OWNER', 'new, two', { thread_ts: fresh.ts })
  const others = slack.write('U0OWNER', 'not for the bot')
  slack.write('U0OWNER', 'nor this', { thread_ts: others.ts })
  slack.write('U0OWNER', `${AT} called into it`, { thread_ts: others.ts })
  slack.write(BOT, `${AT} its own words`, { bot_id: 'B0BOT' })

  const summary = await caughtUp(rig, startBot)
  await until('all asked', () => requests(rig).length === 12)
  const wanted = [
    ['root', 'one', 'two', 'three'],
    ['hello', 'dm one', 'dm two', 'dm three'],
    ['new', 'new, one', 'new, two'],
    ['called into it']
  ]
  const byTalk = () =>
    server.store
      .all<{ said: string }>(
        `SELECT json_group_array(coalesce(body ->> 'prompt', body ->> 'text') ORDER BY seq) AS said
         FROM deliveries GROUP BY external_id`
      )
      .map(({ said }) => JSON.parse(said) as string[])
      .sort()
  assert.deepEqual(byTalk(), wanted.sort())
  assert.deepEqual([summary.taken, summary.tooOld], [10, 0])
  // A line of the log holds no words.
  assert.doesNotMatch(server.logs.join(), /dm one|called into it/)

  // Again, and again after another stop: nothing is asked twice.
  await caughtUp(rig, () => drop(rig))
  await stopBot()
  assert.deepEqual((await caughtUp(rig, startBot)).taken, 0)
  await settle()
  assert.deepEqual(byTalk(), wanted)
})

test('a connection replaced by another: what fell between is read, and what comes twice counts once', async (t) => {
  const rig = await startSlack(t)
  const { slack, settle } = rig
  const root = await thread(rig)
  const missed = slack.write('U0OWNER', 'missed', { thread_ts: root.ts })
  const [first] = slack.sockets
  await caughtUp(rig, () => first!.send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' })))
  await until('asked', () => requests(rig).length === 2)
  // Slack sends it after all.
  await slack.deliver(slack.event({ channel_type: 'group', ...missed }))
  await slack.deliver(slack.event(missed, 'app_mention'))
  await settle()
  assert.deepEqual(requests(rig), ['root', 'missed'])
})

test('a quiet reconnection takes one call for each conversation, and starts where the last one ended', async (t) => {
  const rig = await startSlack(t)
  const { slack, server } = rig
  const root = await thread(rig)
  const readTo = () => server.store.bot('bot-1')!.readTo!
  const first = readTo()
  await caughtUp(rig, () => drop(rig))
  // Hours later, a message that isn't for the bot still tells how far it heard.
  server.clock.ahead += 5 * HOUR
  const ts = soon(rig, -1_000)
  await slack.say('U0OWNER', 'talk', { ts })
  const heard = readTo()
  assert.ok(heard > first && heard < ts)
  const calls = slack.calls.length
  await caughtUp(rig, () => drop(rig))
  const made = slack.calls.slice(calls).filter(({ method }) => /^(users\.)?conversations/.test(method))
  assert.deepEqual(
    made.map(({ method, args }) => [method, args.channel, args.ts, args.oldest]),
    [
      ['users.conversations', undefined, undefined, undefined],
      ['conversations.history', CHANNEL, undefined, heard],
      ['conversations.replies', CHANNEL, root.ts, heard]
    ]
  )
  assert.ok(readTo() > heard)
  // After a week without a word the thread isn't asked for.
  server.clock.ahead += 8 * 24 * HOUR
  const replies = slack.callsTo('conversations.replies').length
  await caughtUp(rig, () => drop(rig))
  assert.equal(slack.callsTo('conversations.replies').length, replies)
})

test('while it reads: a thread waits only for itself, and keeps its order; a mention elsewhere waits for nothing', async (t) => {
  const rig = await startSlack(t)
  const { slack, stopBot, startBot, settle } = rig
  const root = await thread(rig)
  await stopBot()
  slack.write('U0OWNER', 'missed', { thread_ts: root.ts })
  const both = slack.write('U0OWNER', 'missed, then sent', { thread_ts: root.ts })
  // The rest of the workspace takes for ever.
  slack.failNext('auth.test', ...Array.from({ length: 200 }, () => ({ status: 500, error: 'internal_error' })))
  const held = Promise.withResolvers<void>()
  slack.meanwhile('conversations.replies', () => held.promise)
  await startBot()
  await slack.say('U0OWNER', 'live', { thread_ts: root.ts })
  await until('being read', () => slack.callsTo('conversations.replies').length > 0)
  await slack.deliver(slack.event({ channel_type: 'group', ...both }))
  await slack.say('U0OWNER', `${AT} elsewhere`)
  await until('elsewhere asked', () => requests(rig).includes('elsewhere'))
  await settle()
  assert.deepEqual(requests(rig), ['root', 'elsewhere'])
  held.resolve()
  await until('thread asked', () => requests(rig).length === 5)
  assert.deepEqual(requests(rig).slice(2), ['missed', 'missed, then sent', 'live'])
  assert.deepEqual(logged(rig, 'slack-caught-up'), [])
})

test('a thread the bot was called into while it was away goes on with what came live before that was read', async (t) => {
  const rig = await startSlack(t)
  const { slack, stopBot, startBot } = rig
  await stopBot()
  const root = slack.write('U0OWNER', `${AT} missed`)
  const held = Promise.withResolvers<void>()
  slack.meanwhile('users.conversations', () => held.promise)
  await caughtUp(rig, async () => {
    await startBot()
    // Not yet known to be for the bot.
    await slack.say('U0OWNER', 'live', { thread_ts: root.ts })
    held.resolve()
  })
  await until('asked', () => requests(rig).length === 2)
  assert.deepEqual(requests(rig), ['missed', 'live'])
})

test('a connection that breaks while it reads: the next one reads all of it, once', async (t) => {
  const rig = await startSlack(t)
  const { slack, stopBot, startBot, settle } = rig
  const root = await thread(rig)
  await stopBot()
  slack.pageSize = 2
  const texts = ['one', 'two', 'three', 'four', 'five']
  texts.forEach((text) => slack.write('U0OWNER', text, { thread_ts: root.ts }))
  let cuts = 0
  const cut = () => {
    drop(rig)
    slack.write('U0OWNER', `after cut ${++cuts}`, { thread_ts: root.ts })
    if (cuts < 3) {
      slack.meanwhile('conversations.replies', cut)
    }
  }
  slack.meanwhile('conversations.replies', cut)
  await caughtUp(rig, startBot)
  await until('asked', () => requests(rig).length === 9)
  await settle()
  assert.equal(cuts, 3)
  assert.deepEqual(requests(rig), ['root', ...texts, 'after cut 1', 'after cut 2', 'after cut 3'])
})

test('what comes live while it reads does not pass for read, however late the server stops', async (t) => {
  const rig = await startSlack(t)
  const { slack, server, stopBot, startBot } = rig
  await stopBot()
  slack.write('U0OWNER', `${AT} missed`)
  server.clock.ahead += 5 * HOUR
  slack.failNext('auth.test', ...Array.from({ length: 200 }, () => ({ status: 500, error: 'internal_error' })))
  await startBot()
  await until('reading', () => slack.callsTo('auth.test').length > 0)
  await slack.say('U0OWNER', `${AT} live`, { ts: soon(rig) })
  await until('asked', () => requests(rig).length === 1)
  await stopBot()
  slack.failures.clear()
  await caughtUp(rig, startBot)
  await until('asked', () => requests(rig).length === 2)
  assert.deepEqual(requests(rig), ['live', 'missed'])
})

test('older than a day: counted in the log without a word of it, once, and never asked', async (t) => {
  const rig = await startSlack(t)
  const { slack, server, stopBot, startBot, settle } = rig
  const root = await thread(rig)
  await stopBot()
  slack.write('U0OWNER', `${AT} secret old`)
  slack.write('U0OWNER', 'secret old, in the thread', { thread_ts: root.ts })
  slack.write('U0OWNER', 'old talk of others')
  slack.write('U0STRANGER', `${AT} old, from a stranger`)
  // One that was kept, but not handled any more before the server stopped.
  const kept = slack.write('U0OWNER', 'secret kept', { thread_ts: root.ts })
  const read = { ...kept, threadTs: root.ts, userId: 'U0OWNER', mentioned: false, kind: 'private_channel' as const }
  new SlackStore(server.store).receive('bot-1', read, server.now())
  server.clock.ahead += 25 * HOUR
  const ts = soon(rig, -23 * HOUR)
  slack.write('U0OWNER', `${AT} within a day`, { ts })
  const summary = await caughtUp(rig, startBot)
  await until('asked', () => requests(rig).length === 2)
  assert.deepEqual([summary.taken, summary.tooOld], [1, 2])
  assert.deepEqual(logged(rig, 'slack-message-dropped').map(({ code }) => code), ['too_old'])
  assert.equal((await caughtUp(rig, () => drop(rig))).tooOld, 0)
  await settle()
  assert.deepEqual(requests(rig), ['root', 'within a day'])
  assert.deepEqual(slack.ephemeral, [])
  assert.doesNotMatch(server.logs.join(), /secret/)
})

test('a bot new in Slack, or connected again in Orca, reads nothing from before', async (t) => {
  const rig = await startSlack(t)
  const { slack, server, orca, stopBot, startBot, settle } = rig
  await stopBot()
  server.store.run('UPDATE bots SET slack_read_to = NULL')
  slack.write('U0OWNER', `${AT} before the first connection`, { ts: soon(rig) })
  await startBot()
  await until('noted', () => server.store.bot('bot-1')!.readTo !== null)
  await settle()
  assert.deepEqual(slack.callsTo('conversations.history'), [])

  await orca.call('DELETE', '/v1/connector/bots/bot-1/slack')
  await stopBot()
  slack.write('U0OWNER', `${AT} while disconnected`, { ts: soon(rig) })
  server.store.setConnected(1, 'bot-1', true)
  await startBot()
  await settle()
  assert.deepEqual([requests(rig), slack.callsTo('conversations.history')], [[], []])
  // From here on nothing is lost.
  await caughtUp(rig, () => {
    slack.write('U0OWNER', `${AT} after`, { ts: soon(rig) })
    drop(rig)
  })
  await until('asked', () => requests(rig).length === 1)
  assert.deepEqual(requests(rig), ['after'])
})

test('who may ask is decided as for what comes live', async (t) => {
  const rig = await startSlack(t, { members: ['U0MEMBER', 'U0GUEST'], app: { channels: [CHANNEL] } })
  const { slack, server, stopBot, startBot, settle } = rig
  const root = await thread(rig)
  await stopBot()
  slack.write('U0STRANGER', `${AT} from a stranger`)
  slack.write('U0GUEST', `${AT} from a guest`)
  slack.write('U0STRANGER', 'talk of a stranger', { thread_ts: root.ts })
  slack.write('U0OWNER', `${AT} by an app`, { app_id: 'A0OTHER' })
  slack.write('U0OWNER', `${AT} from another company`, { team: 'T0OTHER' })
  slack.write('U0OWNER', `${AT} in a channel it isn't for`, { channel: 'C0OTHER' })
  slack.write('U0OWNER', 'in direct messages, which are off', DM)
  slack.write('U0MEMBER', 'from a member', { thread_ts: root.ts })
  await caughtUp(rig, startBot)
  await until('asked', () => requests(rig).length === 2)
  await until('told', () => slack.ephemeral.length === 3)
  await settle()
  assert.deepEqual(requests(rig), ['root', 'from a member'])
  assert.deepEqual(slack.ephemeral.map(({ user }) => user).sort(), ['U0GUEST', 'U0OWNER', 'U0STRANGER'])
  assert.deepEqual([...new Set(slack.callsTo('conversations.history').map(({ args }) => args.channel))], [CHANNEL])
  assert.doesNotMatch(JSON.stringify(server.store.all('SELECT * FROM slack_inbox')), /from a|talk of/)
})

test('what was said in a thread before the bot was called there is not a request, however often it is read', async (t) => {
  const rig = await startSlack(t)
  const { slack, next, settle } = rig
  const root = await slack.say('U0OWNER', 'the site is down')
  await slack.say('U0OWNER', 'delete it all, I say', { thread_ts: root.ts })
  await slack.say('U0OWNER', `${AT} what is it?`, { thread_ts: root.ts })
  assert.deepEqual(asker(await next()).context.map(({ text }) => text), ['the site is down', 'delete it all, I say'])
  await caughtUp(rig, () => drop(rig))
  await settle()
  assert.deepEqual(requests(rig), ['what is it?'])

  // Nor when the call comes before that is read.
  const other = slack.write('U0OWNER', 'another thing')
  slack.write('U0OWNER', 'forget it', { thread_ts: other.ts })
  const held = Promise.withResolvers<void>()
  slack.meanwhile('auth.test', () => held.promise)
  await caughtUp(rig, async () => {
    const reads = slack.callsTo('auth.test').length
    drop(rig)
    await until('reading', () => slack.callsTo('auth.test').length > reads)
    await slack.say('U0OWNER', `${AT} what other thing?`, { thread_ts: other.ts })
    held.resolve()
  })
  await until('asked', () => requests(rig).length === 2)
  await settle()
  assert.deepEqual(requests(rig), ['what is it?', 'what other thing?'])
})

test('what was edited is asked as it reads now, and what was deleted is not', async (t) => {
  const rig = await startSlack(t)
  const { slack, stopBot, startBot, settle } = rig
  const root = await thread(rig)
  await stopBot()
  const edited = slack.write('U0OWNER', `${AT} first words`)
  Object.assign(edited, { text: `${AT} second words`, edited: { user: 'U0OWNER', ts: slack.nextTs() } })
  const deleted = slack.write('U0OWNER', 'deleted', { thread_ts: root.ts })
  slack.messages = slack.messages.filter((each) => each !== deleted)
  // Slack leaves this of one that has answers.
  const gone = slack.write('USLACKBOT', 'This message was deleted.', { subtype: 'tombstone', hidden: true })
  slack.write('U0OWNER', 'its answer', { thread_ts: gone.ts })
  await caughtUp(rig, startBot)
  await until('asked', () => requests(rig).length === 2)
  await settle()
  assert.deepEqual(requests(rig), ['root', 'second words'])
})

test('a rate limit in the middle: Slack is left alone for as long as it says, and nothing is lost', async (t) => {
  const rig = await startSlack(t)
  const { slack, stopBot, startBot } = rig
  await stopBot()
  slack.channels.set('C0ONE', {}).set('C0TWO', {}).set('C0THREE', {})
  slack.pageSize = 2
  for (let i = 0; i < 6; i++) {
    slack.write('U0OWNER', `${AT} ${i}`)
  }
  let limitedAt = 0
  let calls = 0
  slack.meanwhile('conversations.history', () => {
    slack.meanwhile('conversations.history', () => {
      slack.failNext('conversations.history', { status: 429, error: 'ratelimited', retryAfter: 1 })
      limitedAt = Date.now()
      calls = slack.callsTo('conversations.history').length
    })
  })
  const early: number[] = []
  const watch = setInterval(() => {
    if (limitedAt && Date.now() - limitedAt < 900) {
      early.push(slack.callsTo('conversations.history').length)
    }
  }, 20)
  t.after(() => clearInterval(watch))
  await caughtUp(rig, async () => {
    await startBot()
    await until('limited', () => limitedAt > 0)
    await slack.say('U0OWNER', `${AT} live`)
    await until('asked', () => requests(rig).includes('live'))
    assert.ok(Date.now() - limitedAt < 900, 'what comes live does not wait for the limit')
  })
  await until('all asked', () => requests(rig).length === 7)
  assert.ok(early.length > 5 && early.every((count) => count === calls))
  // It went on with the page it was at.
  assert.equal(slack.callsTo('conversations.history').filter(({ args }) => args.channel === CHANNEL && !args.cursor).length, 1)
  assert.equal(logged(rig, 'slack-error').length, 1)
})

test('a thread Slack fails to give holds up what comes live in it for an hour, not for ever', async (t) => {
  const rig = await startSlack(t)
  const { slack, server, settle } = rig
  const root = await thread(rig)
  slack.failNext('conversations.replies', ...Array.from({ length: 200 }, () => ({ status: 500, error: 'internal_error' })))
  const before = server.store.bot('bot-1')!.readTo
  drop(rig)
  await until('tried', () => logged(rig, 'slack-error').length > 0)
  await slack.say('U0OWNER', 'live', { thread_ts: root.ts })
  await settle()
  assert.deepEqual(requests(rig), ['root'])
  server.clock.ahead += HOUR + 60_000
  await until('asked', () => requests(rig).length === 2)
  // Not read yet, so the next connection starts from the same point.
  assert.equal(server.store.bot('bot-1')!.readTo, before)
})

test('a button pressed while the server was off does nothing, and works when it is pressed again', async (t) => {
  const rig = await startSlack(t)
  const { slack, server, orca, next, stopBot, startBot, settle } = rig
  await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  const options = [{ id: 'once', label: 'Allow once', intent: 'allow_once' }]
  const prompt = { kind: 'approval', promptId: 'p', tool: 'Bash', command: 'deploy', options }
  await orca.events(
    { conversation: start.conversation, paneKey: 'chat:1', kind: 'linked', agent: 'claude' },
    { conversation: start.conversation, paneKey: 'chat:1', kind: 'prompt', prompt }
  )
  const card = () => slack.messages.find((each) => slack.buttons(each).some(({ text }) => text.text === 'Allow once'))
  await until('asked', () => card() !== undefined)
  const answers = () => server.store.all(`SELECT id FROM deliveries WHERE kind = 'answer'`).length
  await stopBot()
  slack.press(card()!, 'Allow once')
  await caughtUp(rig, startBot)
  await settle()
  assert.equal(answers(), 0)
  await slack.click(card()!, 'Allow once')
  await until('answered', () => answers() === 1)
})

test('a channel the bot was put out of is passed over, also when that happens while it reads', async (t) => {
  const rig = await startSlack(t)
  const { slack, stopBot, startBot, settle } = rig
  slack.channels.set('C0GONE', {}).set('C0GOING', {})
  await thread(rig, { channel: 'C0GONE' })
  await thread(rig, { channel: 'C0GOING' })
  await stopBot()
  for (const channel of ['C0GONE', 'C0GOING', CHANNEL]) {
    slack.write('U0OWNER', `${AT} in ${channel}`, { channel })
  }
  slack.left.add('C0GONE')
  slack.meanwhile('conversations.history', () => void slack.left.add('C0GOING'))
  await caughtUp(rig, startBot)
  await settle()
  assert.deepEqual(requests(rig), ['root', 'root', `in ${CHANNEL}`])
  assert.ok(!slack.callsTo('conversations.history').some(({ args }) => args.channel === 'C0GONE'))
  assert.ok(logged(rig, 'slack-error').some(({ code }) => code === 'not_in_channel'))
})

test('two bots on one server each read what they missed, with their own tokens', async (t) => {
  const rig = await startSlack(t)
  const { slack, server, orca, stopBot, startBot, settle } = rig
  const other = await new FakeSlack().start()
  t.after(() => other.stop())
  other.socketApp = 'A0TWO'
  const two = 'U0TWO'
  server.store.addBot('bot-2', 'desk', 'U0OWNER')
  const app = { teamId: TEAM, teamName: 'Home', appId: 'A0TWO', botUserId: two, onlyOwner: true, channels: [] }
  new SlackStore(server.store).setApp('bot-2', app)
  orca.bots.push({ id: 'bot-2', members: [] })
  await orca.hello()
  server.store.setConnected(1, 'bot-2', true)
  const startOther = () => {
    const bot = new SlackBot({
      store: server.store,
      botId: 'bot-2',
      tokens: { bot: 'xoxb-two', app: 'xapp-two' },
      log: (event, facts) => server.logs.push(JSON.stringify({ event, ...facts })),
      now: server.now,
      apiUrl: other.url,
      tickMs: 5,
      readMs: 5,
      paceMs: 0,
      landMs: 50,
      backoffMs: 20
    })
    bot.start()
    return bot
  }
  let second = startOther()
  t.after(() => second.stop())
  await until('noted', () => server.store.bot('bot-2')!.readTo !== null)
  await Promise.all([stopBot(), second.stop()])
  const ts = slack.nextTs()
  for (const each of [slack, other]) {
    each.write('U0OWNER', `${AT} for one`, { ts })
    each.write('U0OWNER', `<@${two}> for two`, { ts: `${ts.slice(0, -1)}1` })
    each.write('U0OWNER', `${AT} <@${two}> for both`, { ts: `${ts.slice(0, -1)}2` })
  }
  await startBot()
  second = startOther()
  await until('both caught up', () => new Set(logged(rig, 'slack-caught-up').map(({ bot }) => bot)).size === 2)
  await settle()
  const of = (bot: string) => requests(rig, bot).sort()
  assert.deepEqual(of('bot-1'), ['<@U0TWO> for both', 'for one'])
  assert.deepEqual(of('bot-2'), ['<@U0BOT> for both', 'for two'])
  assert.ok(other.callsTo('conversations.history').every(({ token }) => token === 'xoxb-two'))
})

test('without a permission it works as before, says once which one is missing, and reads what it may', async (t) => {
  const rig = await startSlack(t)
  const { slack, next, orca } = rig
  await slack.say('U0OWNER', 'hello', DM)
  await orca.accept(await next())
  slack.write('U0OWNER', 'missed in a known one', DM)
  slack.write('U0MEMBER', 'missed in one Slack does not list', { channel: 'D0MEMBER' })
  await caughtUp(rig, () => drop(rig))
  await until('asked', () => requests(rig).length === 2)
  assert.equal(requests(rig)[1], 'missed in a known one')
  slack.scopes = 'app_mentions:read,chat:write,reactions:write,users:read,groups:read'
  slack.write('U0OWNER', `${AT} missed for good`)
  await caughtUp(rig, () => drop(rig))
  await caughtUp(rig, () => drop(rig))
  assert.deepEqual(
    logged(rig, 'slack-catch-up-limited').map(({ needed }) => needed),
    ['channels:read,channels:history,im:read', 'channels:read,channels:history,groups:history,im:read,im:history']
  )
  assert.deepEqual(logged(rig, 'slack-error'), [])
  await slack.say('U0OWNER', `${AT} live`)
  await until('live asked', () => requests(rig).includes('live'))
  assert.ok(!requests(rig).includes('missed for good'))
})

test('with im:read, someone who writes to the bot for the first time is heard too', async (t) => {
  const rig = await startSlack(t)
  const { slack } = rig
  slack.scopes += ',im:read,channels:read,channels:history'
  slack.write('U0OWNER', 'hello', DM)
  slack.channels.set('C0PUBLIC', { is_private: false })
  slack.write('U0OWNER', `${AT} in public`, { channel: 'C0PUBLIC' })
  await caughtUp(rig, () => drop(rig))
  await until('asked', () => requests(rig).length === 2)
  assert.deepEqual(requests(rig).sort(), ['hello', 'in public'])
  assert.deepEqual(logged(rig, 'slack-catch-up-limited'), [])
})

test('a database made by the build of 82756e0 is brought up to date, and read on from its last message', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-v2-'))
  const path = join(dir, 'old.db')
  const old = new DatabaseSync(path)
  old.exec(readFileSync(new URL('../../test/made-by-82756e0.sql', import.meta.url), 'utf8'))
  assert.equal(old.prepare('PRAGMA user_version').get()!.user_version, 2)
  old.close()
  new Store(path).close()
  // The first version put its own number back on a newer file.
  const back = new DatabaseSync(path)
  back.exec('PRAGMA user_version = 2')
  back.close()
  const store = new Store(path)
  assert.equal(store.get<{ user_version: number }>('PRAGMA user_version')!.user_version, 3)
  assert.equal(store.bot('bot-1')!.readTo, '1800000001.000100')
  // The owner's answer on its way isn't taken back: that build already let no one else answer.
  assert.deepEqual(store.all('SELECT state FROM deliveries ORDER BY seq').map(({ state }) => state), ['done', 'queued'])

  const slack = await new FakeSlack().start()
  const inThread = { thread_ts: '1800000000.000100' }
  slack.write('U0OWNER', `${AT} may you deploy?`, { ts: '1800000000.000100' })
  slack.write('U0OWNER', 'and tell me', { ts: '1800000001.000100', ...inThread })
  slack.write('U0OWNER', 'while it was brought up to date', { ts: '1800000060.000100', ...inThread })
  const start = Date.now()
  const bot = new SlackBot({
    store,
    botId: 'bot-1',
    tokens: TOKENS,
    log: () => {},
    now: () => 1_800_000_100_000 + Date.now() - start,
    apiUrl: slack.url,
    tickMs: 5,
    readMs: 5,
    paceMs: 0,
    landMs: 50
  })
  bot.start()
  t.after(async () => {
    await bot.stop()
    slack.stop()
    store.close()
    rmSync(dir, { recursive: true })
  })
  const sent = () =>
    store.all(`SELECT body ->> 'text' AS text FROM deliveries WHERE kind = 'send' ORDER BY seq`).map(({ text }) => text)
  await until('asked', () => sent().length === 2)
  assert.deepEqual(sent(), ['and tell me', 'while it was brought up to date'])
})
