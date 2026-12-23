import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BOT } from './fake-slack.js'
import { startSlack, TOKENS, until } from './slack-harness.js'

const AT = `<@${BOT}>`

test('Slack hears that a message arrived only once it is kept', async (t) => {
  const { slack, server, next } = await startSlack(t)
  const { store } = server
  const run = store.run.bind(store)
  let failing = true
  store.run = (sql, ...args) => {
    if (failing && sql.includes('INSERT INTO slack_inbox')) {
      throw Object.assign(new Error('disk full: secret words'), { code: 'ERR_SQLITE_ERROR' })
    }
    return run(sql, ...args)
  }
  const said = slack.say('U0OWNER', `${AT} secret words`)
  await until('failed', () => server.logs.some((line) => line.includes('slack-event-not-kept')))
  assert.equal(slack.acked.size, 0)
  failing = false
  await said
  assert.equal((await next()).prompt, 'secret words')
  assert.doesNotMatch(server.logs.join(), /secret/)
})

test('a new connection is opened before the old one goes, when Slack asks', async (t) => {
  const { slack, orca, next } = await startSlack(t)
  const [first] = slack.sockets
  let most = 0
  const watch = setInterval(() => (most = Math.max(most, slack.sockets.size)), 1)
  t.after(() => clearInterval(watch))
  first!.send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }))
  await until('replaced', () => slack.sockets.size === 1 && !slack.sockets.has(first!))
  assert.equal(most, 2)
  await slack.say('U0OWNER', `${AT} still there?`)
  await orca.accept(await next())
})

test('a dropped connection comes back, through failures and a rate limit', async (t) => {
  const { slack, server, next } = await startSlack(t)
  slack.failNext(
    'apps.connections.open',
    { hang: true },
    { status: 500, error: 'internal_error' },
    { status: 429, error: 'ratelimited', retryAfter: 1 }
  )
  slack.sockets.forEach((socket) => socket.terminate())
  await until('gone', () => slack.sockets.size === 0)
  await slack.say('U0OWNER', `${AT} back?`)
  assert.equal((await next()).prompt, 'back?')
  assert.ok(server.logs.some((line) => line.includes('slack-limited')))
})

test('a connection that died without a word is replaced; one Slack only pings is not', async (t) => {
  const { slack } = await startSlack(t, { bot: { silentForMs: 200 } })
  const [first] = slack.sockets
  const pings = setInterval(() => first!.ping(), 50)
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.ok(slack.sockets.has(first!))
  clearInterval(pings)
  await until('replaced', () => slack.callsTo('apps.connections.open').length > 1)
})

test('a connection of another app is not used', async (t) => {
  const { slack, server, stopBot, startBot, settle } = await startSlack(t)
  await stopBot()
  slack.socketApp = 'A0OTHER'
  await startBot()
  await until('refused', () => server.logs.some((line) => line.includes('wrong_app')))
  await settle()
  assert.equal(slack.sockets.size, 0)
})

test('neither tokens nor words reach the log', async (t) => {
  const { slack, orca, next, server } = await startSlack(t)
  await slack.say('U0OWNER', `${AT} secret question`)
  const start = await next()
  await orca.accept(start)
  slack.failNext('chat.postMessage', { error: 'invalid_blocks' })
  await orca.answer(start, 'secret answer')
  await until('failed', () => server.logs.some((line) => line.includes('invalid_blocks')))
  assert.doesNotMatch(server.logs.join(), /secret/)
  assert.ok(slack.calls.every(({ args }) => !JSON.stringify(args).includes(TOKENS.bot)))
})
