// `orca slack` and `orca bot connectors`: what an agent may do in Slack by itself, and what it may not.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { CONNECTOR_LIMITS } from '../src/contract/connector-limits.js'
import { SlackStore } from '../src/store/slack-store.js'
import { FakeOrca } from './fake-orca.js'
import { BOT, CHANNEL, TEAM } from './fake-slack.js'
import { ConnectorActionResponse, ConnectorBotSlackMembersResponse } from './orca-client.generated.mjs'
import { startSlack, TOKENS, until } from './slack-harness.js'

const AT = `<@${BOT}>`
const ROOM = `slack:${TEAM}:${CHANNEL}`
const SHARED = 'C0SHARED'
const SECRET = 'C0SECRET'
const DIRECT = { channel: 'D0OWNER', channel_type: 'im' }

/** By which a post is known in Slack and the database. */
const keyOf = (postId: string) => `post:bot-1:${createHash('sha256').update(postId).digest('hex')}`

type Extra = { conversation?: object; turnFor?: string; botId?: string }

async function start(t: TestContext, options: Parameters<typeof startSlack>[1] = {}) {
  const all = await startSlack(t, options)
  const { slack, orca } = all
  slack.channels.set(CHANNEL, { name: 'room' })
  let post = 0
  const send = (verb: string, ref?: string, args: object = {}, extra: Extra = {}, from: FakeOrca = orca) =>
    from.call(
      'POST',
      '/v1/connector/actions',
      { v: 1, botId: 'bot-1', verb, ...(ref ? { ref } : {}), args: verb === 'post' ? { postId: `post-${post++}`, ...args } : args, ...extra },
      ConnectorActionResponse
    )
  /** What a verb that works answers. */
  const did = async (...asked: Parameters<typeof send>) => {
    const answer = await send(...asked)
    assert.ok(answer.ok && answer.value.ok, JSON.stringify(answer))
    return answer.value.result
  }
  /** Why a verb was turned down. */
  const no = async (...asked: Parameters<typeof send>): Promise<{ refusal: string; message: string; scope?: string }> => {
    const answer = await send(...asked)
    assert.ok(answer.ok && !answer.value.ok, JSON.stringify(answer))
    return answer.value
  }
  const members = async (query: string) => {
    const path = `/v1/connector/bots/bot-1/slack/members?q=${encodeURIComponent(query)}&team=${TEAM}&includeBots=1`
    return orca.call('GET', path, undefined, ConnectorBotSlackMembersResponse)
  }
  return { ...all, send, did, no, members }
}

/** Every verb that touches a place, on a message in `channel`. */
const everyVerb = (channel: string, ts = '1.000100'): [string, string, object][] => [
  ['find', `slack:${TEAM}:${channel}`, {}],
  ['check', `slack:${TEAM}:${channel}`, {}],
  ['read', `slack:${TEAM}:${channel}`, {}],
  ['read', `slack:${TEAM}:${channel}:${ts}`, {}],
  ['read', `https://home.slack.com/archives/${channel}/p${ts.replace('.', '')}`, {}],
  ['post', `slack:${TEAM}:${channel}`, { text: 'hi' }],
  ['edit', `slack:${TEAM}:${channel}::${ts}`, { text: 'hi' }],
  ['delete', `slack:${TEAM}:${channel}::${ts}`, {}],
  ['react', `slack:${TEAM}:${channel}::${ts}`, { emoji: '👍' }]
]

test('connectors: where the bot is, what it can do there, and who may ask it', async (t) => {
  const { orca, did, slack, limits } = await start(t, { members: ['U0MEMBER', 'U0GUEST', 'U0FOREIGN'] })
  assert.deepEqual(orca.features.filter((name) => !['threads.owner', 'answers.long', 'replies.outbox'].includes(name)), ['actions', 'places'])
  slack.channels.set(SHARED, { name: 'shared', is_ext_shared: true })
  slack.channels.set(SECRET, { name: 'secret' })
  slack.channels.set('G0GROUP', { name: 'group', is_mpim: true })
  limits({ onlyOwner: false, channels: [CHANNEL, SHARED, 'G0GROUP'] })

  const { sources } = await did('capabilities')
  assert.equal(sources[0].source, 'slack')
  assert.deepEqual(sources[0].workspace, { ref: `slack:${TEAM}:workspace`, label: 'Home' })
  assert.deepEqual(Object.keys(sources[0].verbs), ['find', 'check', 'read', 'post', 'react', 'edit', 'delete'])

  const places = async () => (await did('places')).workspaces[0].places.map((place: { ref: string; label: string }) => `${place.ref} ${place.label}`)
  const mine = [`${ROOM} #room`, `slack:${TEAM}:user:U0OWNER @Name of U0OWNER: may ask, the owner`]
  assert.deepEqual(await places(), [...mine, `slack:${TEAM}:user:U0MEMBER @Name of U0MEMBER: may ask`])
  limits({ onlyOwner: true, channels: [CHANNEL] })
  assert.deepEqual(await places(), [mine[0], `${mine[1]}, and no one else, whoever Orca lists`])
})

test('find: channels and people, by name, id and link', async (t) => {
  const { did, no, slack } = await start(t, { app: { channels: [CHANNEL] } })
  slack.channels.set(SECRET, { name: 'room-secret' })
  const refs = async (query: string) => (await did('find', query)).matches.map(({ ref, exact }: { ref: string; exact?: true }) => `${ref}${exact ? ' exact' : ''}`)
  for (const query of ['#room', 'room', CHANNEL, ROOM, `<#${CHANNEL}|room>`, `https://home.slack.com/archives/${CHANNEL}`, `https://app.slack.com/client/${TEAM}/${CHANNEL}`]) {
    assert.deepEqual(await refs(query), [`${ROOM} exact`], query)
  }
  assert.deepEqual(await refs('oo'), [ROOM], 'a private channel outside its limits is not named')
  const owner = `slack:${TEAM}:user:U0OWNER`
  for (const query of ['@name of u0owner', 'U0OWNER', 'user:U0OWNER', '<@U0OWNER>', owner]) {
    assert.deepEqual(await refs(query), [`${owner} exact`], query)
  }
  assert.equal((await refs('@name of')).length, 3, 'guests, people gone and people of other companies are left out')
  assert.deepEqual([await refs('@nobody'), await refs('U0GUEST')], [[], []])
  assert.equal((await did('find', '@name of', { workspace: 'home' })).matches.length, 3)
  assert.equal((await no('find', '@name of', { workspace: 'Other' })).refusal, 'wrong_workspace')
  assert.equal((await no('find', SECRET)).refusal, 'not_allowed')
  assert.doesNotMatch(JSON.stringify(await no('check', SECRET)), /room-secret/)
  assert.equal((await no('read', '#room-secret')).refusal, 'not_found')
})

test('check: whether the bot is in a channel, and how it gets in', async (t) => {
  const { did, no, slack } = await start(t)
  slack.scopes += ',channels:read'
  assert.deepEqual((await did('check', '#room')).access, { member: true, canRead: true, canPost: true })
  slack.channels.set('C0OPEN', { name: 'open', is_private: false, is_member: false })
  const { target, access } = await did('check', 'C0OPEN')
  assert.equal(target.label, '#open')
  assert.deepEqual([access.member, access.canRead, access.canPost], [false, false, false])
  assert.match(access.howToJoin, /\/invite/)
  assert.equal((await no('check', 'C0OPEN', { join: true })).scope, 'channels:join')
  slack.channels.set(SHARED, { name: 'with-them', is_ext_shared: true })
  const shared = await did('check', SHARED)
  assert.deepEqual([shared.target.label, shared.access.canRead], [SHARED, false])
  assert.match(shared.access.howToJoin, /another company/)
})

test('read: a channel page by page, a thread, one message', async (t) => {
  const { did, no, slack } = await start(t)
  const root = slack.write('U0OWNER', 'one &lt;b&gt;', { files: [{ name: 'plan.pdf' }] })
  const replies = ['a', 'b', 'c'].map((text) => slack.write('U0STRANGER', text, { thread_ts: root.ts }))
  slack.write('U0APP', 'two', { bot_id: 'B1', bot_profile: { name: 'CI' } })
  const last = slack.write('U0MEMBER', 'three')
  const texts = (result: { messages: { text: string }[] }) => result.messages.map(({ text }) => text)

  const page = await did('read', '#room', { limit: 2 })
  assert.deepEqual(texts(page), ['two', 'three'])
  assert.deepEqual(page.messages.map(({ author, app }: { author: string; app?: true }) => [author, app]), [['CI', true], ['Name of U0MEMBER', undefined]])
  assert.equal(page.messages[1].ref, `${ROOM}::${last.ts}`)
  assert.equal(page.messages[1].at, Math.floor(Number(last.ts) * 1000))
  const older = await did('read', '#room', { limit: 2, before: page.before })
  assert.deepEqual(texts(older), ['one <b>\n[file: plan.pdf]'])
  assert.equal(older.before, undefined)
  assert.ok(older.note.includes(`${ROOM}:${root.ts} (3)`))

  const thread = await did('read', `${ROOM}:${root.ts}`, { limit: 2 })
  assert.deepEqual(texts(thread), ['b', 'c'])
  assert.deepEqual(texts(await did('read', `${ROOM}:${root.ts}`, { before: thread.before })), ['one <b>\n[file: plan.pdf]', 'a'])

  const reply = replies[1]!
  assert.equal(thread.messages[0].ref, `${ROOM}:${root.ts}:${reply.ts}`)
  const link = `https://home.slack.com/archives/${CHANNEL}/p${reply.ts.replace('.', '')}?thread_ts=${root.ts}&cid=${CHANNEL}`
  for (const ref of [thread.messages[0].ref, link]) {
    assert.deepEqual(texts(await did('read', ref)), ['b'])
  }
  assert.deepEqual(texts(await did('read', page.messages[1].ref)), ['three'])
  assert.equal((await no('read', `${ROOM}::${reply.ts}`)).refusal, 'message_not_found')
})

test('post, edit, delete and react, as the bot', async (t) => {
  const { did, no, slack, server } = await start(t)
  const asked = slack.write('U0OWNER', 'status?')
  const { target } = await did('post', '#room', { postId: 'long', text: '**done** <!channel> @here' })
  const posted = slack.messages.at(-1)!
  assert.deepEqual([posted.user, posted.channel, posted.thread_ts], [BOT, CHANNEL, undefined])
  assert.equal(target.ref, `${ROOM}::${posted.ts}`)
  assert.doesNotMatch(posted.text, /<!channel>|@here/)

  await did('post', `${ROOM}::${asked.ts}`, { text: 'in the thread' })
  assert.deepEqual(slack.posts(asked.ts), ['in the thread'])

  await did('edit', target.ref, { text: 'not done <!here>' })
  assert.match(posted.text, /^not done/)
  assert.doesNotMatch(posted.text, /<!here>/)
  assert.ok(slack.callsTo('chat.update').every(({ args }) => !args.blocks))

  for (const [emoji, name] of [['🎉', 'tada'], ['❤️', 'heart'], [':thumbsup:', 'thumbsup']] as const) {
    await did('react', `${ROOM}::${asked.ts}`, { emoji })
    await did('react', `${ROOM}::${asked.ts}`, { emoji })
    assert.ok(slack.reactionsOn(asked).includes(name))
  }
  await did('react', `${ROOM}::${asked.ts}`, { emoji: 'tada', remove: true })
  await did('react', `${ROOM}::${asked.ts}`, { emoji: 'tada', remove: true })
  assert.deepEqual(slack.reactionsOn(asked), ['heart', 'thumbsup'])
  assert.equal((await no('react', ROOM, { emoji: 'tada' })).refusal, 'not_a_message')
  assert.equal((await no('react', `${ROOM}::${asked.ts}`, { emoji: '🦖' })).refusal, 'unknown_emoji')

  // Slack makes several messages of a long post, and they go together.
  const rest = slack.write(BOT, 'its second part')
  new SlackStore(server.store).postLanded(keyOf('long'), `post:bot-1:${CHANNEL}`, posted.ts, [rest.ts], 0)
  await did('delete', target.ref)
  assert.ok(!slack.messages.includes(posted) && !slack.messages.includes(rest))
  assert.equal((await no('edit', target.ref, { text: 'back' })).refusal, 'not_own_post')
  assert.equal((await no('post', '#room', { text: 'x'.repeat(12_000) })).refusal, 'too_long')
})

test('outside its places the bot does nothing, and asks Slack nothing', async (t) => {
  const { no, slack, limits, orca, server } = await start(t, { app: { channels: [CHANNEL] } })
  await slack.say('U0OWNER', 'hello', DIRECT)
  slack.write('U0OWNER', 'secret words', { channel: SECRET, ts: '1.000100' })
  const before = slack.calls.length
  for (const channel of [SECRET, 'D0OWNER']) {
    for (const [verb, ref, args] of everyVerb(channel)) {
      const { refusal, message } = await no(verb, ref, args, { turnFor: 'owner' })
      assert.equal(refusal, 'not_allowed', `${verb} ${ref}`)
      assert.doesNotMatch(message, /secret/)
    }
  }
  assert.equal(slack.calls.length, before)

  // Narrowed while the server runs.
  limits({ onlyOwner: false, channels: ['dm'] })
  assert.equal((await no('post', ROOM, { text: 'hi' })).refusal, 'not_allowed')
  // Disconnected in Orca.
  limits({ onlyOwner: false, channels: [] })
  await orca.call('DELETE', '/v1/connector/bots/bot-1/slack')
  assert.equal((await no('read', ROOM)).refusal, 'not_connected')
  assert.equal(server.store.bot('bot-1')!.connected, false)
  assert.deepEqual(slack.posts(), [])
})

test('channels shared with another company, group messages and those it is not in stay closed', async (t) => {
  const { no, slack } = await start(t)
  slack.channels.set(SHARED, { name: 'shared', is_ext_shared: true })
  slack.channels.set('G0GROUP', { name: 'group', is_mpim: true })
  slack.left.add(SECRET)
  for (const channel of [SHARED, 'G0GROUP', SECRET]) {
    for (const [verb, ref, args] of everyVerb(channel)) {
      if (verb !== 'check') {
        assert.equal((await no(verb, ref, args)).refusal, 'not_allowed', `${verb} ${channel}`)
      }
    }
  }
  assert.equal((await no('read', '#shared')).refusal, 'not_found')
  assert.deepEqual([...slack.callsTo('conversations.history'), ...slack.callsTo('conversations.replies'), ...slack.callsTo('reactions.add')].filter(({ args }) => args.channel !== CHANNEL), [])
  assert.deepEqual(slack.posts(), [])
})

test('direct messages: only with people who may ask, and read only by their own chat', async (t) => {
  const { did, no, slack, orca, next, limits } = await start(t, { members: ['U0MEMBER', 'U0GUEST'] })
  await slack.say('U0OWNER', 'owner words', DIRECT)
  const owners = await next()
  await orca.accept(owners)
  await slack.say('U0MEMBER', 'member words', { channel: 'D0MEMBER', channel_type: 'im' })
  const members = await next()
  await orca.accept(members)
  const [inOwners, inMembers] = [owners, members].map(({ conversation }) => ({ conversation }))
  const texts = async (ref: string, extra: Extra) => (await did('read', ref, {}, extra)).messages.map(({ text }: { text: string }) => text)

  assert.ok((await texts('D0MEMBER', inMembers!)).includes('member words'))
  assert.ok((await texts('@Name of U0OWNER', { turnFor: 'owner' })).includes('owner words'))
  for (const [ref, extra] of [
    ['D0OWNER', inMembers!],
    ['D0OWNER', {}],
    ['user:U0OWNER', { ...inMembers, turnFor: 'someone_else' }],
    ['D0MEMBER', { ...inOwners, turnFor: 'owner' }]
  ] as const) {
    assert.equal((await no('read', ref, {}, extra)).refusal, 'not_allowed', `${ref} ${JSON.stringify(extra)}`)
  }
  assert.deepEqual((await did('check', 'D0MEMBER')).access, { member: true, canRead: false, canPost: true })

  await did('post', 'user:U0MEMBER', { text: 'for you' })
  assert.equal(slack.messages.at(-1)!.channel, 'D0MEMBER')
  for (const user of ['U0STRANGER', 'U0GUEST']) {
    assert.equal((await no('post', `user:${user}`, { text: 'hi' })).refusal, 'not_allowed', user)
  }
  limits({ onlyOwner: true, channels: [] })
  for (const ref of ['user:U0MEMBER', 'D0MEMBER']) {
    assert.equal((await no('post', ref, { text: 'hi' })).refusal, 'not_allowed')
    assert.equal((await no('read', ref, {}, inMembers)).refusal, 'not_allowed')
  }
})

test('with someone who never wrote to the bot, it says which permission a first message takes', async (t) => {
  const { no, slack } = await start(t)
  const { refusal, message, scope } = await no('post', '@Name of U0OWNER', { text: 'hi' })
  assert.deepEqual([refusal, scope], ['no_direct_messages', 'im:write'])
  assert.match(message, /im:write/)
  assert.deepEqual(slack.posts(), [])
})

test('questions, status, answers and what others wrote are not the agent’s to change', async (t) => {
  const { no, slack, orca, next } = await start(t)
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const work = await next()
  await orca.accept(work)
  await until('working', () => slack.posts(asked.ts).length === 1)
  const { conversation } = work
  const pane = { conversation, paneKey: 'chat:1' }
  const prompt = { kind: 'approval', promptId: 'p1', tool: 'Bash', summary: 'rm -r build', command: 'rm -r build', options: [{ id: 'yes', label: 'Yes' }] }
  await orca.events({ ...pane, kind: 'linked', agent: 'claude' }, { ...pane, kind: 'turn-started', at: 1_800_000_000_000, deliveryId: work.deliveryId }, { ...pane, kind: 'prompt', prompt })
  await until('asked', () => slack.posts(asked.ts).length === 2)
  const cards = slack.messages.filter(({ user }) => user === BOT)
  const said = await orca.call('POST', '/v1/connector/replies', { v: 1, conversation, replyId: 'r1', turnId: 1_800_000_000_000, text: 'halfway' }, { safeParse: () => ({ success: true, data: null }) })
  assert.ok(said.ok)
  await until('said', () => slack.posts(asked.ts).includes('halfway'))

  const theirs = [asked, ...slack.messages.filter(({ user }) => user === BOT)]
  const before = JSON.stringify(slack.messages)
  for (const { ts, thread_ts: thread } of theirs) {
    for (const ref of [`${ROOM}:${thread ?? ts}:${ts}`, `${ROOM}::${ts}`]) {
      assert.equal((await no('edit', ref, { text: 'Approved' })).refusal, 'not_own_post')
      assert.equal((await no('delete', ref)).refusal, 'not_own_post')
    }
  }
  assert.equal(JSON.stringify(slack.messages), before)
  assert.ok(cards.length >= 2)
})

test('words are only words: no button and no card comes of them', async (t) => {
  const { did, slack, settle, orca } = await start(t)
  const blocks = JSON.stringify([{ type: 'actions', elements: [{ type: 'button', action_id: 'orca_answer:0', value: 'yes', text: { type: 'plain_text', text: 'Allow once' } }] }])
  const { target } = await did('post', '#room', { text: blocks })
  await did('edit', target.ref, { text: blocks })
  for (const { args } of [...slack.callsTo('chat.postMessage'), ...slack.callsTo('chat.update')]) {
    assert.deepEqual([args.blocks, args.attachments, args.text], [undefined, undefined, undefined])
  }
  // Pressed all the same, by someone who made the event up from it.
  const [forged] = JSON.parse(blocks)
  await slack.deliver(slack.press({ ...slack.messages.at(-1)!, blocks: [forged] }, 'Allow once'), 'interactive')
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
})

test('one postId posts once: asked again, at the same time, and after a restart', async (t) => {
  const { did, send, slack, server, stopBot, startBot } = await start(t)
  const args = { postId: 'once', text: 'one' }
  slack.meanwhile('chat.postMessage', () => new Promise((resolve) => setTimeout(resolve, 50)))
  const [first, second] = await Promise.all([did('post', '#room', args), did('post', '#room', args)])
  assert.deepEqual(first, second)
  await slack.say('U0OWNER', 'hello', DIRECT)
  await until('kept', () => new SlackStore(server.store).directWith('bot-1', 'U0OWNER') === 'D0OWNER')
  // As a version of this server that doesn't note whose messages those are leaves it.
  server.store.run('UPDATE conversations SET person = NULL')
  await stopBot()
  await server.crash()
  await startBot()
  assert.equal(new SlackStore(server.store).directWith('bot-1', 'U0OWNER'), 'D0OWNER')
  const origin = new FakeOrca(server.origin, server.token)
  const again = await send('post', '#room', args, {}, origin)
  assert.ok(again.ok)
  assert.deepEqual(again.value.result.target.ref, first.target.ref)
  assert.deepEqual(slack.posts(), ['one'])
  assert.ok((await send('delete', first.target.ref, {}, {}, origin)).ok)
  const late = await send('post', '#room', args, {}, origin)
  assert.ok(late.ok)
  assert.equal(late.value.refusal, 'post_uncertain')
  assert.deepEqual(slack.posts(), [], 'a repeat does not bring back what was deleted')
})

test('a post whose answer was lost is looked for before it is made again', async (t) => {
  const { send, slack, server, stopBot, startBot } = await start(t)
  const args = { postId: 'lost', text: 'one' }
  slack.failNext('chat.postMessage', { after: true, hang: true })
  const lost = await send('post', '#room', args)
  assert.deepEqual([lost.ok, !lost.ok && lost.status], [false, 503], 'Orca asks again with the same postId')
  await stopBot()
  await server.crash()
  await startBot()
  const origin = new FakeOrca(server.origin, server.token)
  const found = await send('post', '#room', args, {}, origin)
  assert.ok(found.ok && found.value.ok)
  assert.equal(found.value.result.target.ref, `${ROOM}::${slack.messages.at(-1)!.ts}`)
  assert.deepEqual(slack.posts(), ['one'])

  // Not there yet: Slack may still take it, so making it again could show it twice.
  const slow = { postId: 'slow', text: 'two' }
  slack.failNext('chat.postMessage', { hang: true })
  assert.equal((await send('post', '#room', slow, {}, origin)).ok, false)
  const unclear = await send('post', '#room', slow, {}, origin)
  assert.ok(unclear.ok)
  assert.equal(unclear.value.refusal, 'post_uncertain')
  assert.deepEqual(slack.posts(), ['one'])
  const { ts } = slack.write(BOT, 'two', { ts: `${(server.now() / 1000).toFixed(6)}`, metadata: { event_type: 'orca_connector_post', event_payload: { key: keyOf('slow') } } })
  const taken = await send('post', '#room', slow, {}, origin)
  assert.ok(taken.ok)
  assert.equal(taken.value.result.target.ref, `${ROOM}::${ts}`)
  assert.deepEqual(slack.posts(), ['one', 'two'])
})

test('while it can’t be told whether a post arrived, it is not made again', async (t) => {
  const { send, no, slack } = await start(t)
  const args = { postId: 'unclear', text: 'one' }
  slack.failNext('chat.postMessage', { after: true, hang: true })
  assert.equal((await send('post', '#room', args)).ok, false)
  delete slack.messages.at(-1)!.metadata
  assert.equal((await no('post', '#room', args)).refusal, 'post_uncertain')
  assert.equal((await no('post', '#room', args)).refusal, 'post_uncertain')
  assert.deepEqual(slack.posts(), ['one'])
})

test('a computer acts only as its own bots, in their own workspace', async (t) => {
  const { server, slack, send, no } = await start(t)
  server.store.addBot('bot-2', server.store.issueToken('laptop') && 'laptop', 'U0MEMBER')
  const laptop = new FakeOrca(server.origin, 'oc_9_nothing')
  assert.equal((await send('post', '#room', { text: 'hi' }, {}, laptop)).ok, false)
  for (const verb of ['capabilities', 'places', 'read', 'post']) {
    const answer = await send(verb, '#room', { text: 'hi' }, { botId: 'bot-2' })
    assert.deepEqual([answer.ok, !answer.ok && answer.status, !answer.ok && answer.error], [false, 404, 'unknown_bot'])
  }
  for (const [verb, , args] of everyVerb(CHANNEL).slice(0, 4)) {
    assert.equal((await no(verb, `slack:T0OTHER:${CHANNEL}`, args)).refusal, 'wrong_workspace')
  }
  assert.deepEqual(slack.posts(), [])
})

test('what Slack refuses reaches the agent in words, with the permission it takes', async (t) => {
  const { no, send, slack } = await start(t)
  slack.scopes = slack.scopes.replace('groups:history,', '')
  assert.match((await no('read', '#room')).message, /not listed: .* lacks .*groups:history/)
  const read = await no('read', ROOM)
  assert.deepEqual([read.refusal, read.scope], ['missing_scope', 'groups:history'])
  assert.match(read.message, /lacks groups:history/)
  slack.failNext('reactions.add', { error: 'missing_scope', needed: 'reactions:write' })
  assert.match((await no('react', `${ROOM}::1.000100`, { emoji: 'tada' })).message, /reactions:write/)
  slack.failNext('chat.postMessage', { error: 'missing_scope', needed: 'chat:write' })
  assert.equal((await no('post', ROOM, { text: 'hi' })).scope, 'chat:write')
  slack.failNext('chat.postMessage', { status: 429, retryAfter: 7 })
  assert.match((await no('post', ROOM, { text: 'hi' })).message, /Nothing was done. Try again in 7 s/)
  slack.failNext('reactions.add', { error: 'token_revoked' })
  assert.equal((await no('react', `${ROOM}::1.000100`, { emoji: 'tada' })).refusal, 'slack_token')
  slack.failNext('reactions.add', { status: 500, error: 'internal_error' })
  const down = await send('react', `${ROOM}::1.000100`, { emoji: 'tada' })
  assert.deepEqual([down.ok, !down.ok && down.status], [false, 503])
})

test('what this server lacks is refused by name, and nothing is done', async (t) => {
  const { no, slack } = await start(t)
  const before = slack.calls.length
  for (const [verb, args, named] of [
    ['attach', { files: ['f1'] }, 'attach'],
    ['pin', {}, 'pin'],
    ['canvas', { title: 'x', text: 'y' }, 'canvas'],
    ['set', {}, 'set'],
    ['find', { search: { text: 'words' } }, 'search'],
    ['read', { download: 'F1', stream: true }, 'download'],
    ['post', { text: 'later', postAt: 1_900_000_000 }, 'postAt'],
    ['later-verb', {}, '']
  ] as const) {
    const { refusal, message } = await no(verb, '#room', args)
    assert.equal(refusal, 'unsupported')
    assert.ok(message.includes(named) && !message.includes('Orca Cloud') && message.length < CONNECTOR_LIMITS.maxDisplayTextLength * 4, message)
  }
  assert.equal(slack.calls.length, before)
})

test('an agent can’t flood a channel, and its posts outlive the clean-up of answers', async (t) => {
  const { did, no, slack, server } = await start(t)
  await slack.say('U0OWNER', 'hello', DIRECT)
  await until('kept', () => server.store.show('bot-1').length === 1)
  const { target } = await did('post', '#room', { text: '0' })
  for (let left = 39; left > 0; left--) {
    await did('post', '#room', { text: 'more' })
  }
  assert.equal((await no('post', '#room', { text: 'one too many' })).refusal, 'rate_limited')
  const month = 30 * 24 * 60 * 60_000
  server.clock.ahead += month
  server.store.expire(server.now())
  new SlackStore(server.store).clean(server.now(), month / 4, 1e9)
  assert.equal(server.store.show('bot-1')[0]!.deliveries.length, 0)
  await did('post', '#room', { text: 'a month later' })
  await did('edit', target.ref, { text: 'changed' })
  await did('post', 'user:U0OWNER', { text: 'still known' })
  assert.equal(slack.messages.at(-1)!.channel, 'D0OWNER')
})

test('the log says what was done and where it failed, but not the words', async (t) => {
  const { did, no, server, slack } = await start(t)
  await did('post', '#room', { text: 'private words' })
  await did('read', '#room')
  await did('find', '@name of')
  await no('read', '#private-name')
  slack.failNext('chat.postMessage', { error: 'msg_too_long' })
  await no('post', '#room', { text: 'private words' })
  const log = server.logs.join('\n')
  assert.match(log, /"event":"action","computer":1,"bot":"bot-1","verb":"post"/)
  assert.match(log, /"verb":"read","refused":"not_found"/)
  assert.doesNotMatch(log, /private|Name of/)
  assert.ok(!Object.values(TOKENS).some((token) => log.includes(token)))
})

test('who can ask: a search finds members by name and id, and no one the server would refuse', async (t) => {
  const { members, slack } = await start(t)
  slack.users.set('U0BOTTY', { ...slack.users.get('U0OWNER')!, id: 'U0BOTTY', is_bot: true })
  const ids = async (query: string) => {
    const found = await members(query)
    assert.ok(found.ok)
    return found.value.members.map(({ id }: { id: string }) => id)
  }
  assert.deepEqual(await ids(''), ['U0MEMBER', 'U0OWNER', 'U0STRANGER'])
  assert.deepEqual(await ids('name of u0m'), ['U0MEMBER'])
  assert.deepEqual(await ids('@U0STRANGER'), ['U0STRANGER'])
  assert.deepEqual([await ids('guest'), await ids('U0GUEST'), await ids('botty'), await ids('foreign')], [[], [], [], []])
  assert.equal(slack.callsTo('users.list').length, 1, 'read once for all of them')
})

test('who can ask: a large workspace is read in parts, and says so until all of it is', async (t) => {
  const { members, no, slack } = await start(t)
  for (let i = 0; i < 60; i++) {
    const id = `U1P${String(i).padStart(2, '0')}`
    slack.users.set(id, { ...slack.users.get('U0OWNER')!, id, name: id, profile: { display_name: `Person ${i}` } })
  }
  slack.peoplePage = 2
  slack.failNext('users.list', { status: 429, retryAfter: 1 })
  assert.deepEqual(await members('person'), { ok: false, status: 429, error: 'rate_limited', retryAfterMs: null })
  await new Promise((resolve) => setTimeout(resolve, 1_050))
  const found = await members('person')
  assert.ok(found.ok)
  assert.deepEqual([slack.callsTo('users.list').length, found.value.complete], [11, false])
  const known = found.value.members.length
  assert.equal((await no('post', '@Name of U0OWNER', { text: 'hi' })).refusal, 'ambiguous', 'another of that name may be unread')
  slack.users.set('U1LAST', { ...slack.users.get('U0OWNER')!, id: 'U1LAST', name: 'last', profile: { display_name: 'Last' } })
  slack.failNext('users.list', { status: 429, retryAfter: 1 })
  const byId = await members('U1LAST')
  assert.ok(byId.ok)
  assert.deepEqual([byId.value.members[0].id, byId.value.complete], ['U1LAST', false])
  await new Promise((resolve) => setTimeout(resolve, 1_050))
  await members('person')
  const all = await members('person')
  assert.ok(all.ok)
  assert.deepEqual([known < 60, all.value.members.length, all.value.complete], [true, 60, true])
})

test('who can ask: someone added may ask, someone removed may not, and --only-owner outdoes the list', async (t) => {
  const { members, slack, orca, next, settle, limits } = await start(t)
  const found = await members('U0MEMBER')
  assert.ok(found.ok)
  orca.bots[0]!.members = found.value.members.map(({ id }: { id: string }) => id)
  await orca.hello()
  const asked = await slack.say('U0MEMBER', `${AT} hello`)
  const work = await next()
  await orca.accept(work)
  await orca.answer(work, 'hi there')
  await until('answered', () => slack.posts(asked.ts).includes('hi there'))
  assert.deepEqual(slack.ephemeral, [])

  limits({ onlyOwner: true, channels: [] })
  await slack.say('U0MEMBER', `${AT} and now?`)
  await until('told', () => slack.ephemeral.some(({ text }) => /can't ask this bot/.test(text)))
  limits({ onlyOwner: false, channels: [] })
  orca.bots[0]!.members = []
  await orca.hello()
  await slack.say('U0MEMBER', `${AT} still?`)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
})

test('a postId used again for another place or other words is refused, also after a restart', async (t) => {
  const { did, no, send, slack, server, stopBot, startBot } = await start(t)
  slack.channels.set('C0SECOND', { name: 'second' })
  const root = slack.write('U0OWNER', 'a thread')
  const others: [string, object][] = [
    ['#second', { postId: 'same', text: 'first' }],
    [`${ROOM}:${root.ts}`, { postId: 'same', text: 'first' }],
    ['#room', { postId: 'same', text: 'revised' }]
  ]
  const { target } = await did('post', '#room', { postId: 'same', text: 'first' })
  const calls = slack.callsTo('chat.postMessage').length
  for (const [ref, args] of others) {
    assert.equal((await no('post', ref, args)).refusal, 'post_id_used', ref)
  }
  assert.equal((await did('post', ROOM, { postId: 'same', text: 'first' })).target.ref, target.ref)
  await stopBot()
  await server.crash()
  await startBot()
  const origin = new FakeOrca(server.origin, server.token)
  for (const [ref, args] of others) {
    assert.equal((await no('post', ref, args, {}, origin)).refusal, 'post_id_used', ref)
  }
  assert.equal((await did('post', '#room', { postId: 'same', text: 'first' }, {}, origin)).target.ref, target.ref)
  assert.equal(slack.callsTo('chat.postMessage').length, calls)

  // At the same time: one of them is posted, the other refused.
  slack.meanwhile('chat.postMessage', () => new Promise((resolve) => setTimeout(resolve, 50)))
  const both = await Promise.all(['one', 'two'].map((text) => send('post', '#room', { postId: 'both', text }, {}, origin)))
  assert.deepEqual(both.map((each) => each.ok && (each.value.ok || each.value.refusal)).sort(), ['post_id_used', true])
  assert.equal(slack.posts().length, 2)
})

test('posts whose postIds begin alike are changed, deleted and found each on its own', async (t) => {
  const { did, no, send, slack } = await start(t)
  const post = async (postId: string) => (await did('post', '#room', { postId, text: postId })).target.ref
  const [draft] = [await post('draft'), await post('draft:second'), await post('draft:1.000100')]
  await did('edit', draft!, { text: 'revised' })
  assert.deepEqual(slack.posts(), ['revised', 'draft:second', 'draft:1.000100'])
  await did('delete', draft!)
  assert.deepEqual(slack.posts(), ['draft:second', 'draft:1.000100'])

  // The one whose answer is lost is not taken for the other, whichever of them is there.
  for (const [lost, there] of [['lost', 'lost:more'], ['late:more', 'late']] as const) {
    slack.failNext('chat.postMessage', { hang: true })
    assert.equal((await send('post', '#room', { postId: lost, text: lost })).ok, false)
    await post(there)
    assert.equal((await no('post', '#room', { postId: lost, text: lost })).refusal, 'post_uncertain')
  }
})

test('direct messages stay closed to a run with no, another’s or a former chat there', async (t) => {
  const { did, no, slack, orca, next, limits } = await start(t, { members: ['U0MEMBER', 'U0STRANGER'] })
  const chat = async (user: string, channel: string) => {
    await slack.say(user, `private to ${user}`, { channel, channel_type: 'im' })
    const work = await next()
    await orca.accept(work)
    return { conversation: work.conversation }
  }
  const member = await chat('U0MEMBER', 'D0MEMBER')
  const stranger = await chat('U0STRANGER', 'D0STRANGER')
  const room = await (async () => {
    await slack.say('U0MEMBER', `${AT} go`)
    const work = await next()
    await orca.accept(work)
    return { conversation: work.conversation }
  })()
  const closed = async (extra: Extra, why: string) => {
    const reads = () => slack.calls.filter(({ method, args }) => /history|replies/.test(method) && args.channel === 'D0MEMBER').length
    const before = reads()
    for (const ref of ['D0MEMBER', 'user:U0MEMBER', `slack:${TEAM}:D0MEMBER`, `slack:${TEAM}:D0MEMBER::1.000100`]) {
      const { refusal, message } = await no('read', ref, {}, extra)
      assert.equal(refusal, 'not_allowed', `${why}: ${ref}`)
      assert.doesNotMatch(message, /private/)
    }
    assert.equal(reads(), before, why)
  }
  assert.ok(JSON.stringify(await did('read', 'D0MEMBER', {}, member)).includes('private to U0MEMBER'))
  await closed({}, 'no chat')
  await closed({ turnFor: 'owner' }, 'the owner, elsewhere')
  await closed(stranger, 'another person’s direct messages')
  await closed(room, 'their own chat in a channel')
  await closed({ conversation: { source: 'slack', externalId: `${TEAM}:D0MEMBER:D0MEMBER:U0OTHER` } }, 'a chat the bot never had')

  // Taken off the list, or gone from the workspace, with their chat still there.
  limits({ onlyOwner: true, channels: [] })
  await closed(member, 'off the list')
  limits({ onlyOwner: false, channels: [] })
  await did('read', 'D0MEMBER', {}, member)
  for (const more of [{ deleted: true }, { is_restricted: true }]) {
    slack.users.set('U0MEMBER', { ...slack.users.get('U0STRANGER')!, id: 'U0MEMBER', ...more })
    await closed(member, JSON.stringify(more))
    assert.equal((await no('post', 'D0MEMBER', { text: 'hi' })).refusal, 'not_allowed')
  }
  slack.users.set('U0MEMBER', { ...slack.users.get('U0STRANGER')!, id: 'U0MEMBER' })
  await did('read', 'D0MEMBER', {}, member)

  await orca.events({ kind: 'unlinked', paneKey: 'chat:1', ...member })
  await closed(member, 'a chat deleted in Orca')
})

test('neither a postId nor an odd error of Slack’s gets into the log', async (t) => {
  const { did, no, slack, server } = await start(t)
  await did('post', '#room', { postId: 'private id', text: 'hi' })
  slack.failNext('chat.postMessage', { error: 'private words, not a code' })
  await no('post', '#room', { postId: 'private other', text: 'hi' })
  slack.failNext('reactions.add', { status: 500, error: 'private words, not a code' })
  await slack.say('U0OWNER', `${AT} go`)
  await until('failed', () => server.logs.some((line) => /reactions.add/.test(line)))
  assert.match(server.logs.join('\n'), /"event":"slack-posted"/)
  assert.doesNotMatch(server.logs.join('\n'), /private/)
})
