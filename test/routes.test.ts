import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ConnectorAccessRequestList,
  ConnectorActionResponse,
  ConnectorBotSlackMembersResponse,
  ConnectorBotSlackStateResponse,
  ConnectorBotSlackViaOrcaResponse
} from './orca-client.generated.mjs'
import { FakeOrca } from './fake-orca.js'
import { connectOrca, OWNER, startServer } from './harness.js'

const SLACK = '/v1/connector/bots/bot-1/slack'

test('Connect Slack: an update is asked for until the owner sets the app up', async (t) => {
  const server = await startServer(t)
  const orca = new FakeOrca(server.origin, server.token)
  const state = async () => {
    const read = await orca.call('GET', SLACK, undefined, ConnectorBotSlackStateResponse)
    assert.ok(read.ok)
    return read.value
  }
  // Orca asks before its first hello.
  const { teamId, installerUserId, updateNeeded, state: installed } = await state()
  assert.deepEqual([installed, installerUserId, updateNeeded], ['installed', OWNER, true])
  await orca.hello()
  const setUp = { v: 1, teamId, viaOrca: true }
  const app = await orca.call('POST', `${SLACK}/apps`, setUp, ConnectorBotSlackViaOrcaResponse)
  assert.ok(app.ok)
  assert.equal(app.value.authorizeUrl, 'https://connector.example.net/connected')
  assert.equal(app.value.appId, (await state()).appId)
  assert.equal((await state()).updateNeeded, undefined)
  assert.equal((await fetch(`${server.origin}/connected`)).status, 200)

  const elsewhere = await orca.call('POST', `${SLACK}/apps`, { v: 1, teamId: 'T0OTHER' })
  assert.ok(!elsewhere.ok)
  assert.equal(elsewhere.error, 'wrong_workspace')
  assert.ok((await orca.call('DELETE', SLACK)).ok)
  assert.equal((await state()).updateNeeded, true)
})

test('an empty poll is held; a new message, hello, revoked token or shutdown ends it', async (t) => {
  const server = await startServer(t, { holdMs: 1_000 })
  const orca = await connectOrca(server)
  const timed = async () => {
    const from = performance.now()
    const polled = await orca.poll()
    return { polled, ms: performance.now() - from }
  }
  const soon = (run: () => unknown) => setTimeout(run, 100)

  const empty = await timed()
  assert.ok(empty.polled.ok && empty.ms >= 1_000, `held ${empty.ms} ms`)
  assert.deepEqual(empty.polled.value.deliveries, [])

  soon(() => server.ask('hello'))
  const woken = await timed()
  assert.ok(woken.polled.ok && woken.ms < 900)
  assert.equal(woken.polled.value.deliveries.length, 1)

  soon(() => orca.hello())
  const replaced = await timed()
  assert.ok(!replaced.polled.ok && replaced.ms < 900)
  assert.deepEqual([replaced.polled.status, replaced.polled.error], [409, 'hello_required'])

  soon(() => server.stop())
  const stopped = await timed()
  assert.ok(stopped.polled.ok && stopped.ms < 900)
  assert.deepEqual(stopped.polled.value.control, { reconnect: true })

  await server.crash()
  orca.origin = server.origin
  soon(() => server.store.revokeToken('desk'))
  const revoked = await timed()
  assert.ok(!revoked.polled.ok && revoked.ms < 900)
  const after = await orca.poll()
  assert.ok(!after.ok)
  assert.deepEqual([after.status, after.error], [401, 'invalid_token'])
})

test('only a live token gets in', async (t) => {
  const server = await startServer(t)
  const refused = async (token: string) => {
    const answer = await new FakeOrca(server.origin, token).poll()
    return !answer.ok && answer.status === 401
  }
  assert.ok(await refused('nonsense'))
  assert.ok(await refused(server.token.slice(0, -1) + (server.token.endsWith('A') ? 'B' : 'A')))
  assert.ok(await refused(server.token.replace('oc_1_', 'oc_2_')))
  assert.equal((await fetch(`${server.origin}/v1/connector/access-requests`)).status, 401)
  assert.throws(() => server.store.issueToken('desk'), /revoke it first/)
  server.store.revokeToken('desk')
  assert.ok(await refused(server.token))
  const next = server.store.issueToken('desk')
  await new FakeOrca(server.origin, next).hello()
  assert.ok(await refused(server.token))
})

test("another computer's token reaches none of this one's bots, messages or replies", async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const { conversation, deliveryId } = server.ask('for desk only')
  const other = new FakeOrca(server.origin, server.store.issueToken('laptop'))
  // It even claims to host the bot, and to let itself ask.
  other.bots[0]!.members = ['U0INTRUDER']
  await other.hello()
  assert.deepEqual(await other.deliveries(), [])
  assert.throws(() => server.ask('let me in', undefined, 'U0INTRUDER'), /may not ask/)
  await other.ack({ deliveryId, step: 'done', result: { outcome: 'accepted' } })
  const at = { conversation: { source: 'slack', externalId: conversation } }
  await other.events({
    ...at,
    kind: 'turn-ended',
    paneKey: 'x',
    turnId: 1,
    at: 2,
    stopReason: null,
    lastAssistantMessage: 'forged'
  })
  const posted = await other.call('POST', '/v1/connector/replies', {
    ...at,
    v: 1,
    replyId: 'r',
    turnId: 1,
    text: 'forged'
  })
  assert.ok(!posted.ok)
  assert.equal(posted.error, 'not_this_hosts_thread')
  const state = await other.call('GET', SLACK)
  assert.ok(!state.ok)
  assert.deepEqual([state.status, state.error], [404, 'unknown_bot'])

  assert.deepEqual(server.replies(conversation), [])
  assert.deepEqual((await orca.deliveries()).map((d) => d.deliveryId), [deliveryId])
})

test('the calls Orca makes on the side get answers it can live with', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const requests = await orca.call(
    'GET',
    '/v1/connector/access-requests',
    undefined,
    ConnectorAccessRequestList
  )
  assert.deepEqual(requests, { ok: true, value: { requests: [] } })
  const members = await orca.call(
    'GET',
    `${SLACK}/members?q=a`,
    undefined,
    ConnectorBotSlackMembersResponse
  )
  assert.deepEqual(members, { ok: true, value: { members: [], complete: true } })
  // Larger than any other body may be.
  const picture = { v: 1, kind: 'upload', version: '0', png: 'A'.repeat(2_000_000) }
  assert.ok((await orca.call('PUT', '/v1/connector/bots/bot-1/avatar', picture)).ok)
  const act = (verb: string) =>
    orca.call(
      'POST',
      '/v1/connector/actions',
      { v: 1, botId: 'bot-1', verb, args: {} },
      ConnectorActionResponse
    )
  assert.deepEqual(await act('capabilities'), { ok: true, value: { ok: true, result: { sources: [] } } })
  const post = await act('post')
  assert.ok(post.ok)
  assert.equal(post.value.refusal, 'not_connected')

  // No JSON at all, which Orca reads as "this server has no such feature".
  for (const path of ['/v1/shares/mine', '/v1/connector/linear/state', '/v1/connector/links']) {
    const answer = await fetch(server.origin + path, {
      headers: { authorization: `Bearer ${server.token}` }
    })
    assert.deepEqual([answer.status, await answer.text()], [404, ''])
  }
})

test('an unreadable or oversized request is refused without touching anything', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const status = async (path: string, body: string) =>
    (
      await fetch(`${server.origin}/v1/connector/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${server.token}` },
        body
      })
    ).status
  assert.equal(await status('poll', '{'), 400)
  assert.equal(await status('events', '{"v":1}'), 400)
  assert.equal(await status('replies', '[]'), 400)
  assert.equal(await status('events', JSON.stringify('x'.repeat(1024 * 1024))), 413)
  assert.deepEqual(await orca.deliveries(), [])
})

test('the log holds neither tokens nor what people and bots wrote', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  server.ask('secret question')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  await orca.answer(start!, 'secret answer')
  const log = server.logs.join('\n')
  assert.match(log, /"event":"delivery"/)
  assert.doesNotMatch(log, /secret/)
  assert.ok(!log.includes(server.token))
})
