import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as z from 'zod'
import { TokenFile } from '../src/slack/setup.js'
import { SlackStore } from '../src/store/slack-store.js'
import { Store } from '../src/store/store.js'
import { FakeOrca } from './fake-orca.js'
import { APP, BOT, FakeSlack, TEAM } from './fake-slack.js'
import { ConnectorBotSlackViaOrcaResponse } from './orca-client.generated.mjs'
import { TOKENS, until } from './slack-harness.js'

const MAIN = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))
const OPEN = 'apps.connections.open'
const app = { appId: APP, botUserId: BOT, teamId: TEAM, teamName: 'Example Workspace', onlyOwner: true, channels: [] }

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-metrics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'connector.db')
}

async function serve(t: TestContext, db: string, apiUrl: string, envPort?: string, ...args: string[]) {
  const child = spawn(process.execPath, [MAIN, 'serve', '--port', '0', '--db', db, ...args], {
    env: { ...process.env, ORCA_CONNECTOR_SLACK_API: apiUrl, ORCA_CONNECTOR_METRICS_PORT: envPort },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited
    }
  })
  const logs: { event: string; port?: number; method?: string }[] = []
  createInterface({ input: child.stdout }).on('line', (line) => logs.push(JSON.parse(line)))
  await until('server listening', () => logs.some(({ event }) => event === 'listening'))
  const address = (event: string) => {
    const port = logs.find((line) => line.event === event)?.port
    return port === undefined ? undefined : 'http://127.0.0.1:' + port
  }
  return { origin: address('listening'), metrics: address('metrics-listening'), logs, child, exited }
}

async function samples(origin: string): Promise<string[]> {
  const response = await fetch(origin + '/metrics')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/plain; version=0.0.4')
  const body = await response.text()
  assert.match(body, /^# HELP orca_connector_slack_connected /)
  assert.match(body, /^# TYPE orca_connector_slack_connected gauge$/m)
  assert.ok(body.endsWith('\n'))
  return body.trimEnd().split('\n').filter((line) => !line.startsWith('#')).sort()
}

test('serve leaves metrics off by default and the main port has no metrics route', async (t) => {
  const { origin, metrics } = await serve(t, database(t), 'http://127.0.0.1:1/')
  assert.equal(metrics, undefined)
  const response = await fetch(origin + '/metrics')
  assert.equal(response.status, 401)
})

test('the metrics port serves only metrics and works when enabled through the environment', async (t) => {
  const { origin, metrics, child, exited } = await serve(t, database(t), 'http://127.0.0.1:1/', '0')
  assert.ok(metrics)
  assert.deepEqual(await samples(metrics), [])
  assert.equal((await fetch(metrics + '/connected')).status, 404)
  assert.equal((await fetch(metrics + '/metrics', { method: 'POST' })).status, 404)
  assert.equal((await fetch(origin + '/metrics')).status, 401)
  child.kill('SIGTERM')
  assert.deepEqual(await exited, [0, null])
})

test('only an approved Slack app has a metrics series, even with a test workspace bot present', async (t) => {
  const slack = await new FakeSlack().start()
  t.after(() => slack.stop())
  const db = database(t)
  const store = new Store(db)
  const token = store.issueToken('desk')
  store.addBot('test-bot', 'desk', 'U0OWNER', true)
  store.close()
  const { origin, metrics, logs } = await serve(t, db, slack.url, '0')
  assert.ok(origin && metrics)
  const orca = new FakeOrca(origin, token, [
    { id: 'new-bot', members: [] },
    { id: 'test-bot', members: [] }
  ])
  await orca.hello()
  const grant = await orca.call(
    'POST', '/v1/connector/slack/grants', { v: 1, refreshToken: 'xoxe-1-secret-refresh' },
    z.object({ teamId: z.string() })
  )
  assert.ok(grant.ok)
  const made = await orca.call(
    'POST', '/v1/connector/bots/new-bot/slack/apps', { v: 1, teamId: TEAM, viaOrca: true, adminRequest: 'offer' },
    ConnectorBotSlackViaOrcaResponse
  )
  assert.ok(made.ok)
  assert.equal(slack.made.length, 1)
  assert.deepEqual(await samples(metrics), [])

  const { pathname, search } = new URL(slack.approve(made.value.authorizeUrl))
  const approved = await fetch(origin + pathname + search)
  assert.equal(approved.status, 200)
  await approved.text()
  await until('approved bot connected', () => logs.some(({ event }) => event === 'slack-connected'))
  assert.deepEqual(await samples(metrics), ['orca_connector_slack_connected{bot="new-bot"} 1'])
})

test('Slack metrics follow the socket and include app records without tokens', async (t) => {
  const slack = await new FakeSlack().start()
  t.after(() => slack.stop())
  const db = database(t)
  const store = new Store(db)
  const token = store.issueToken('desk')
  const slackStore = new SlackStore(store)
  const oddId = 'odd"\\\nbot'
  for (const id of ['bot-1', oddId, 'no-app']) {
    store.addBot(id, 'desk', 'U0OWNER')
  }
  slackStore.setApp('bot-1', app)
  slackStore.setApp(oddId, { ...app, appId: 'A0OTHER' })
  const tokenFile = new TokenFile(db + '.slack.json')
  tokenFile.set('bot-1', TOKENS)
  // The installed app for this bot has no tokens, and a different app awaits approval.
  tokenFile.set(oddId, {
    pending: {
      computer: store.authenticate(token)!,
      teamId: TEAM,
      userId: 'U0OWNER',
      name: 'Pending App',
      redirectUri: 'https://connector.example.com/slack/oauth/callback',
      app: { id: 'A0PENDING', clientId: 'client', clientSecret: 'secret', token: TOKENS.app }
    }
  })
  store.close()

  const firstOpen = Promise.withResolvers<void>()
  slack.meanwhile(OPEN, () => firstOpen.promise)
  const { origin, metrics, logs } = await serve(t, db, slack.url, undefined, '--metrics-port', '0')
  assert.ok(metrics)
  const headers = { authorization: 'Bearer ' + token }
  assert.equal((await fetch(origin + '/metrics', { headers })).status, 404)
  const expect = async (value?: 0 | 1) => {
    const expected = ['orca_connector_slack_connected{bot="odd\\"\\\\\\nbot"} 0']
    if (value !== undefined) {
      expected.unshift('orca_connector_slack_connected{bot="bot-1"} ' + value)
    }
    assert.deepEqual(await samples(metrics), expected)
  }
  await until('opening first socket', () => slack.callsTo(OPEN).length === 1)
  await expect(0)
  firstOpen.resolve()
  const connections = () => logs.filter(({ event }) => event === 'slack-connected').length
  await until('connected', () => connections() === 1)
  await expect(1)

  const replacement = Promise.withResolvers<void>()
  slack.meanwhile(OPEN, () => replacement.promise)
  const [first] = slack.sockets
  first!.send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }))
  await until('refreshing', () => slack.callsTo(OPEN).length === 2)
  await expect(1)
  replacement.resolve()
  await until('replaced', () => connections() === 2 && !slack.sockets.has(first!))
  await expect(1)

  const retry = Promise.withResolvers<void>()
  slack.meanwhile(OPEN, () => retry.promise)
  slack.failNext(OPEN, { status: 429, error: 'ratelimited', retryAfter: 30 })
  slack.sockets.forEach((socket) => socket.terminate())
  await until('opening after loss', () => slack.callsTo(OPEN).length === 3)
  await expect(0)
  retry.resolve()
  await until('rate limited', () => logs.some(({ event, method }) => event === 'slack-limited' && method === OPEN))
  await expect(0)

  const removed = await fetch(origin + '/v1/connector/bots/bot-1/slack', {
    method: 'DELETE',
    headers
  })
  assert.equal(removed.status, 204)
  await expect()
})
