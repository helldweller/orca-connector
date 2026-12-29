// Connect Slack in Orca, from the configuration token to the bot that answers.
import assert from 'node:assert/strict'
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import * as z from 'zod'
import { GitHubStore, GitHubTokens } from '../src/github/store.js'
import { SlackBot } from '../src/slack/bot.js'
import { SlackConnect } from '../src/slack/connect.js'
import { appDescription, readManifest, shortName } from '../src/slack/manifest.js'
import { TokenFile } from '../src/slack/setup.js'
import { SlackStore } from '../src/store/slack-store.js'
import { FakeOrca } from './fake-orca.js'
import { APP, BOT, CHANNEL, FakeSlack, TEAM } from './fake-slack.js'
import { startServer } from './harness.js'
import { ConnectorBotSlackStateResponse, ConnectorBotSlackViaOrcaResponse } from './orca-client.generated.mjs'
import { TOKENS, until } from './slack-harness.js'

const REFRESH = 'xoxe-1-secret-refresh'
const SECRETS = /xox[a-z]|xapp|secret/
const Grant = z.object({ teamId: z.string() })
const exec = promisify(execFile)
const AVATAR = '/v1/connector/bots/new-bot/avatar'
const SET_ICON = 'apps.icon.set'

/** A bot as Orca's window sees it. */
function windowOf(orca: FakeOrca, botId: string) {
  const slack = `/v1/connector/bots/${botId}/slack`
  const refusal = (answer: Awaited<ReturnType<FakeOrca['call']>>) => (answer.ok ? answer.value : answer.error)
  const setUp = (teamId = TEAM, more: object = { viaOrca: true, adminRequest: 'offer' }) =>
    orca.call('POST', `${slack}/apps`, { v: 1, teamId, ...more }, ConnectorBotSlackViaOrcaResponse)
  return {
    grant: async (refreshToken = REFRESH) =>
      refusal(await orca.call('POST', '/v1/connector/slack/grants', { v: 1, refreshToken }, Grant)),
    setUp,
    link: async (teamId?: string): Promise<{ appId: string; authorizeUrl: string; expiresAt: number }> => {
      const answer = await setUp(teamId)
      assert.ok(answer.ok, JSON.stringify(answer))
      return answer.value
    },
    state: async (team = '') =>
      refusal(await orca.call('GET', slack + (team && `?team=${team}`), undefined, ConnectorBotSlackStateResponse)),
    remove: (team = '') => orca.call('DELETE', slack + (team && `?team=${team}`))
  }
}

/** A server like the one `serve` runs, in this process, with new-bot in Orca and nowhere else. */
async function start(t: TestContext, { pauseMs = 50, ...options }: { name?: string; pauseMs?: number } = {}) {
  const slack = await new FakeSlack().start()
  slack.refreshTokens.set('xoxe-1-secret-member', 'U0MEMBER')
  t.after(() => slack.stop())
  const bots = new Map<string, SlackBot>()
  const address = { url: 'http://127.0.0.1:8787' }
  let file = ''
  const server = await startServer(t, {
    slackBot: (botId) => bots.get(botId),
    connect: (store, path, now, log) => {
      file = `${path}.slack.json`
      return new SlackConnect({
        store,
        tokenFile: new TokenFile(file),
        log,
        now,
        publicUrl: () => address.url,
        apiUrl: slack.url,
        pauseMs,
        startBot: (botId, tokens) => {
          const pace = { tickMs: 5, paceMs: 0, landMs: 50, backoffMs: 20, readMs: 5 }
          const bot = new SlackBot({ store, botId, tokens, log, now, apiUrl: slack.url, ...pace })
          bots.set(botId, bot)
          bot.start()
        },
        stopBot: async (botId) => {
          await bots.get(botId)?.stop()
          bots.delete(botId)
        }
      })
    }
  })
  slack.now = server.now
  t.after(() => Promise.all([...bots.values()].map((bot) => bot.stop())))
  const orca = new FakeOrca(server.origin, server.token, [
    { id: 'bot-1', members: [] },
    { id: 'new-bot', members: ['U0MEMBER'], ...options }
  ])
  await orca.hello()
  /** Follows the address Slack sent someone back to. */
  const land = async (address: string) => {
    const { pathname, search } = new URL(address)
    const answer = await fetch(server.origin + pathname + search)
    return { status: answer.status, page: await answer.text(), headers: answer.headers }
  }
  return {
    slack,
    server,
    orca,
    land,
    address,
    bots,
    window: windowOf(orca, 'new-bot'),
    kept: () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}),
    restart: async () => {
      await Promise.all([...bots.values()].map((bot) => bot.stop()))
      bots.clear()
      await server.crash()
      orca.origin = server.origin
      await orca.hello()
    }
  }
}

async function installed(t: TestContext, options: { pauseMs?: number } = {}) {
  const setup = await start(t, options)
  const { window, slack, land, orca } = setup
  assert.deepEqual(await window.grant(), { teamId: TEAM })
  assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
  return {
    ...setup,
    upload: (body: object) => orca.call('PUT', AVATAR, body),
    icons: () => slack.calls.filter(({ method }) => method === SET_ICON)
  }
}

test('revoking and reissuing a token from the CLI invalidates the running server’s Slack grant and install link', async (t) => {
  const { land, orca, server, slack, window } = await start(t)
  await window.grant()
  const approval = slack.approve((await window.link()).authorizeUrl)
  const cli = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))
  const run = async (command: string) => (await exec(process.execPath, [cli, 'token', command, 'desk', '--db', server.path])).stdout.trim()
  await run('revoke')
  const token = await run('issue')
  assert.equal((await land(approval)).status, 400)
  assert.equal(slack.callsTo('oauth.v2.access').length, 0)
  const another = new FakeOrca(server.origin, token, orca.bots)
  await another.hello()
  const replacement = windowOf(another, 'new-bot')
  assert.deepEqual(await replacement.state(), { state: 'not_created' })
  const result = await replacement.setUp()
  assert.ok(!result.ok)
  assert.equal(result.error, 'grant_expired')
  assert.equal(slack.callsTo('apps.manifest.create').length, 1)
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  assert.deepEqual(await replacement.grant(), { teamId: TEAM })
  assert.ok((await replacement.link()).authorizeUrl)
})

test('suspending and restoring a GitHub owner does not restore Slack setup authorization', async (t) => {
  const { land, orca, server, slack, window } = await start(t)
  const owner = { id: 123, login: 'example-user' }
  const accounts = new GitHubStore(server.store)
  const tokens = new GitHubTokens(`${server.path}.github.json`)
  accounts.assign('desk', owner)
  accounts.signIn(owner, { login: 'example-org', id: 1000 }, { token: 'gho_example' }, tokens, server.now())
  await window.grant()
  const approval = slack.approve((await window.link()).authorizeUrl)
  accounts.suspend(owner)
  assert.equal((await land(approval)).status, 400)
  accounts.signIn(owner, { login: 'example-org', id: 1000 }, { token: 'gho_example_new' }, tokens, server.now())
  await orca.hello()
  assert.equal((await land(approval)).status, 400)
  const answer = await window.setUp()
  assert.ok(!answer.ok)
  assert.equal(answer.error, 'grant_expired')
  assert.equal(slack.callsTo('oauth.v2.access').length, 0)
})

test('revoking a computer token during a Slack approval prevents the pending install', async (t) => {
  const { land, server, slack, window } = await start(t)
  await window.grant()
  const approval = slack.approve((await window.link()).authorizeUrl)
  const gate = Promise.withResolvers<void>()
  slack.meanwhile('oauth.v2.access', () => gate.promise)
  const callback = land(approval)
  await until('Slack received the code', () => slack.callsTo('oauth.v2.access').length === 1)
  server.store.revokeToken('desk')
  gate.resolve()
  assert.equal((await callback).status, 400)
  assert.equal(server.store.bot('new-bot')?.slack, null)
})

function picture(version: string, { width = 512, height = 512, shade = 0, level = 6 } = {}) {
  const chunk = (type: string, data = Buffer.alloc(0)) => {
    const bytes = Buffer.concat([Buffer.from(type), data])
    const header = Buffer.alloc(4)
    const checksum = Buffer.alloc(4)
    header.writeUInt32BE(data.length)
    checksum.writeUInt32BE(crc32(bytes))
    return Buffer.concat([header, bytes, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const row = 1 + width * 4
  const pixels = Buffer.alloc(row * height, shade)
  for (let at = 0; at < pixels.length; at += row) pixels[at] = 0
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level })),
    chunk('IEND')
  ]).toString('base64')
  return { v: 1, kind: 'upload', version, png }
}

test('uploads a large avatar to the installed app and remembers its version across a restart', async (t) => {
  const { slack, server, window, upload, icons, restart } = await installed(t)
  const avatar = picture('first', { level: 0 })
  assert.ok(avatar.png.length > 1024 * 1024)
  const inFlight = Promise.withResolvers<void>()
  slack.meanwhile(SET_ICON, () => inFlight.promise)
  try {
    assert.ok((await upload(avatar)).ok, 'Orca is answered while Slack is still waiting')
    assert.ok((await upload(avatar)).ok)
  } finally {
    inFlight.resolve()
  }
  await until('icon recorded', () => server.logs.some((line) => line.includes('slack-icon-set')))
  assert.equal(icons().length, 1)
  const [call] = icons()
  assert.deepEqual(call?.args, { app_id: APP })
  assert.match(call!.token, /^xoxe\.xoxp-/)
  assert.ok(call?.file?.equals(Buffer.from(avatar.png, 'base64')))
  assert.ok(slack.icons.get(APP)?.equals(call.file!))
  const logs = server.logs.join('\n')
  assert.doesNotMatch(logs, SECRETS)
  assert.ok(!logs.includes(avatar.png.slice(0, 40)))
  for (const file of [server.path, `${server.path}-wal`]) {
    const bytes = readFileSync(file)
    assert.ok(!bytes.includes(call.token))
    assert.ok(!bytes.includes(call.file!.subarray(0, 40)))
    assert.ok(!bytes.includes(avatar.png.slice(0, 40)))
  }

  await restart()
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  assert.deepEqual(await window.grant(), { teamId: TEAM })
  assert.ok((await upload(avatar)).ok)
  assert.ok((await upload(picture('second', { shade: 255 }))).ok)
  await until('next icon recorded', () => server.logs.filter((line) => line.includes('slack-icon-set')).length === 2)
  assert.equal(icons().length, 2)
  assert.ok(icons()[1]!.file?.equals(Buffer.from(picture('second', { shade: 255 }).png, 'base64')))
})

test('takes a mascot by ID and rejects avatar uploads that are no PNG of a size Slack takes', async (t) => {
  const { upload, icons, orca } = await installed(t)
  assert.ok((await upload({ v: 1, kind: 'mascot', id: 'orca' })).ok)
  const avatar = picture('valid')
  const invalid = [
    { ...avatar, png: Buffer.from('not a PNG').toString('base64') },
    { ...avatar, png: `${avatar.png}!` },
    { ...avatar, png: Buffer.from(avatar.png, 'base64').subarray(0, 23).toString('base64') },
    picture('small', { width: 511 }),
    picture('large', { height: 2001 })
  ]
  for (const body of invalid) {
    assert.partialDeepStrictEqual(await upload(body), { ok: false, status: 400, error: 'invalid_request' })
  }
  const large = 'A'.repeat(3 * 1024 * 1024)
  assert.partialDeepStrictEqual(await upload({ ...avatar, png: large }), { ok: false, status: 413, error: 'request_too_large' })
  assert.partialDeepStrictEqual(await orca.call('PUT', '/v1/connector/hello', { padding: large.slice(0, 1024 * 1024) }), {
    ok: false, status: 413, error: 'request_too_large'
  })
  assert.equal(icons().length, 0)
})

test('keeps the newest avatar without a live grant and sends it when that computer renews the workspace', async (t) => {
  const { server, slack, window, upload, icons } = await installed(t)
  server.clock.ahead += 12 * 60 * 60_000
  const newest = picture('newest', { shade: 127 })
  assert.ok((await upload(picture('old'))).ok)
  assert.ok((await upload(newest)).ok)
  assert.ok(server.logs.some((line) => line.includes('no_live_configuration_token')))
  const other = new FakeOrca(server.origin, server.store.issueToken('another'))
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  assert.deepEqual(await windowOf(other, 'new-bot').grant(), { teamId: TEAM })
  slack.refreshTokens.set(REFRESH, 'U0OWNER@T0OTHER')
  assert.deepEqual(await window.grant(), { teamId: 'T0OTHER' })
  assert.equal(icons().length, 0)
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  assert.deepEqual(await window.grant(), { teamId: TEAM })
  await until('latest icon applied', () => Boolean(slack.icons.get(APP)))
  assert.equal(icons().length, 1)
  assert.ok(slack.icons.get(APP)?.equals(Buffer.from(newest.png, 'base64')))
})

test('honors Retry-After and retries with the latest avatar', async (t) => {
  const { slack, server, upload, icons } = await installed(t)
  const newest = picture('newest', { shade: 255 })
  let firstCall = 0
  let retried = 0
  slack.meanwhile(SET_ICON, () => { firstCall = performance.now() })
  slack.failNext(SET_ICON, { status: 429, retryAfter: 1 })
  assert.ok((await upload(picture('old'))).ok)
  await until('Slack rate limit', () => server.logs.some((line) => line.includes('ratelimited')))
  slack.meanwhile(SET_ICON, () => { retried = performance.now() })
  assert.ok((await upload(newest)).ok)
  await until('retried icon applied', () => Boolean(slack.icons.get(APP)))
  assert.equal(icons().length, 2)
  assert.ok(retried - firstCall >= 1_000)
  assert.ok(slack.icons.get(APP)?.equals(Buffer.from(newest.png, 'base64')))
})

for (const [what, failure, code] of [
  ['limited', { status: 429, retryAfter: 1 }, 'ratelimited'],
  ['failing', { error: 'internal_error' }, 'internal_error']
] as const) {
  test(`stops retrying a repeatedly ${what} avatar until the token is renewed`, async (t) => {
    const { slack, server, window, upload, icons } = await installed(t)
    slack.failNext(SET_ICON, ...Array.from({ length: 3 }, () => failure))
    assert.ok((await upload(picture(what))).ok)
    await until('three failures', () => server.logs.filter((line) => line.includes(code)).length === 3)
    await sleep(1_100)
    assert.equal(icons().length, 3)
    assert.equal(slack.icons.size, 0)
    slack.refreshTokens.set(REFRESH, 'U0OWNER')
    assert.deepEqual(await window.grant(), { teamId: TEAM })
    await until('icon applied with the new token', () => slack.icons.has(APP))
    assert.equal(icons().length, 4)
  })
}

test('retries an icon after a passing failure or a lost connection', async (t) => {
  const { slack, server, upload, icons } = await installed(t)
  slack.failNext(SET_ICON, { error: 'service_unavailable' }, { hang: true })
  const avatar = picture('retried')
  assert.ok((await upload(avatar)).ok)
  await until('icon recorded', () => server.logs.some((line) => line.includes('slack-icon-set')))
  assert.equal(icons().length, 3)
  assert.ok(slack.icons.get(APP)?.equals(Buffer.from(avatar.png, 'base64')))
})

test('puts the earlier avatar back when Slack took the next one and its answer was lost', async (t) => {
  const { slack, server, upload } = await installed(t)
  const [first, second] = [picture('first'), picture('second', { shade: 255 })]
  const shows = ({ png }: { png: string }) => Boolean(slack.icons.get(APP)?.equals(Buffer.from(png, 'base64')))
  assert.ok((await upload(first)).ok)
  await until('icon recorded', () => server.logs.some((line) => line.includes('slack-icon-set')))
  slack.failNext(SET_ICON, ...Array.from({ length: 3 }, () => ({ hang: true, after: true })))
  assert.ok((await upload(second)).ok)
  await until('three lost answers', () => server.logs.filter((line) => line.includes('unreachable')).length === 3)
  assert.ok(shows(second))
  assert.ok((await upload(first)).ok)
  await until('first icon again', () => shows(first))
})

test('sets the last avatar on the new app of a bot connected again, also one sent in between', async (t) => {
  const { slack, land, window, upload } = await installed(t)
  const connect = async () => {
    const { appId, authorizeUrl } = await window.link()
    assert.equal((await land(slack.approve(authorizeUrl))).status, 200)
    await until('icon of the new app', () => slack.icons.has(appId))
    return { appId, png: slack.icons.get(appId)!.toString('base64') }
  }
  const [first, second] = [picture('first'), picture('second', { shade: 255 })]
  assert.ok((await upload(first)).ok)
  await until('first icon', () => slack.icons.has(APP))
  assert.ok((await window.remove()).ok)
  const again = await connect()
  assert.notEqual(again.appId, APP)
  assert.equal(again.png, first.png)
  assert.ok((await window.remove()).ok)
  assert.ok((await upload(second)).ok)
  assert.equal((await connect()).png, second.png)
})

test('sets an avatar sent before Connect Slack on the app a bot was given by hand', async (t) => {
  const { slack, server, orca, icons } = await installed(t)
  const avatar = '/v1/connector/bots/bot-1/avatar'
  new SlackStore(server.store).setApp('bot-1', { ...server.store.bot('new-bot')!.slack!, appId: 'A0HAND' })
  slack.made.push({ id: 'A0HAND', clientId: '', secret: '', manifest: {} })
  assert.ok((await orca.call('PUT', avatar, picture('early'))).ok)
  assert.equal(icons().length, 0)
  assert.ok((await windowOf(orca, 'bot-1').setUp()).ok)
  await until('icon applied', () => slack.icons.has('A0HAND'))
  assert.equal(icons().length, 1)
})

for (const gone of ['left Orca', 'moved to another computer']) {
  test(`does not set the kept avatar once its bot ${gone}`, async (t) => {
    const { slack, server, orca, land, window, upload, icons } = await installed(t)
    assert.ok((await upload(picture('kept'))).ok)
    await until('first icon', () => slack.icons.has(APP))
    assert.ok((await window.remove()).ok)
    let host = orca
    if (gone === 'left Orca') {
      const bot = orca.bots.pop()!
      await orca.hello()
      orca.bots.push(bot)
    } else {
      host = new FakeOrca(server.origin, server.store.issueToken('another'), [{ id: 'new-bot', members: [] }])
      server.store.addBot('new-bot', 'another', 'U0OWNER')
      slack.refreshTokens.set(REFRESH, 'U0OWNER')
      assert.deepEqual(await windowOf(host, 'new-bot').grant(), { teamId: TEAM })
    }
    await host.hello()
    const { authorizeUrl } = await windowOf(host, 'new-bot').link()
    assert.equal((await land(slack.approve(authorizeUrl))).status, 200)
    await sleep(200)
    assert.equal(icons().length, 1)
  })
}

test('Slack icon refusals leave the app and configuration grant usable, and are not tried again', async (t) => {
  const { slack, server, orca, window, upload, icons } = await installed(t)
  const refusals = ['not_allowed_token_type', 'invalid_icon_size', 'invalid_auth']
  slack.failNext(SET_ICON, ...refusals.map((error) => ({ error })))
  for (const code of refusals) {
    assert.ok((await upload(picture(code))).ok)
    await until(`logged ${code}`, () => server.logs.some((line) => line.includes(`"code":"${code}"`)))
    assert.equal((await window.state()).state, 'installed')
    assert.ok(server.store.bot('new-bot')?.connected)
  }
  orca.bots.push({ id: 'second-bot', members: [] })
  await orca.hello()
  assert.notEqual((await windowOf(orca, 'second-bot').link()).appId, APP)
  await sleep(200)
  assert.equal(icons().length, 3)
  assert.equal(slack.icons.size, 0)
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  assert.deepEqual(await window.grant(), { teamId: TEAM })
  await until('icon applied with the new token', () => slack.icons.has(APP))
  assert.equal(icons().length, 4)
})

test('a revoked configuration token waits for renewal without disconnecting the bot', async (t) => {
  const { slack, server, window, upload, icons } = await installed(t)
  slack.failNext(SET_ICON, { error: 'token_revoked' })
  assert.ok((await upload(picture('revoked'))).ok)
  await until('grant missing', () => server.logs.some((line) => line.includes('no_live_configuration_token')))
  assert.equal((await window.state()).state, 'installed')
  assert.equal(icons().length, 1)
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  assert.deepEqual(await window.grant(), { teamId: TEAM })
  await until('renewed icon applied', () => Boolean(slack.icons.get(APP)))
  assert.notEqual(icons()[0]!.token, icons()[1]!.token)
})

for (const removed of ['from Orca', 'from Slack']) {
  test(`drops a waiting avatar when the bot is removed ${removed}`, async (t) => {
    const { slack, server, orca, window, upload, icons } = await installed(t)
    slack.failNext(SET_ICON, { status: 429, retryAfter: 1 })
    assert.ok((await upload(picture('removed'))).ok)
    await until('Slack rate limit', () => server.logs.some((line) => line.includes('ratelimited')))
    if (removed === 'from Orca') {
      orca.bots.pop()
      await orca.hello()
    } else {
      assert.ok((await window.remove()).ok)
    }
    await sleep(1_100)
    assert.equal(icons().length, 1)
    assert.equal(slack.icons.size, 0)
  })
}

const EXPORT = 'apps.manifest.export'
const UPDATE = 'apps.manifest.update'
const MINE = 'Owner: Name of U0OWNER.'

/** A connected bot whose app has its description by now, with what a test needs to change it. */
async function described(t: TestContext, options: { pauseMs?: number } = {}) {
  const setup = await installed(t, options)
  const { slack, server, orca, window } = setup
  const app = slack.made[0]!
  const shown = (): string | undefined => app.manifest.display_information.description
  await until('described', () => shown() === MINE && new SlackStore(server.store).descriptions(APP).length === 1)
  const bot = orca.bots.at(-1)!
  return {
    ...setup,
    shown,
    write: (description?: string) => (app.manifest.display_information.description = description),
    /** The bot's purpose in Orca from the next hello on, which this says. */
    purpose: async (botPurpose?: string) => {
      bot.botPurpose = botPurpose!
      await orca.hello()
    },
    renew: async () => {
      slack.refreshTokens.set(REFRESH, 'U0OWNER')
      assert.deepEqual(await window.grant(), { teamId: TEAM })
    },
    /** How often Slack was asked for the owner's name, the manifest and its change. */
    asked: () => ['users.info', EXPORT, UPDATE].map((method) => slack.callsTo(method).length),
    logged: (code: string) => server.logs.filter((line) => line.includes(`"code":"${code}"`)).length
  }
}

test('a description names the owner, then the purpose cut between words', () => {
  const long = appDescription(['Jane Doe'], 'Reviews pull requests, '.repeat(20))
  assert.match(long, /^Owner: Jane Doe\. Reviews pull requests, .*(Reviews|pull|requests)…$/)
  assert.ok(long.length <= 140 && long.length > 125, String(long.length))
  const exact = 'x'.repeat(140 - 'Owner: Jane Doe. '.length)
  for (const [owner, purpose, text] of [
    ['Jane Doe', 'Reviews pull requests.', 'Owner: Jane Doe. Reviews pull requests.'],
    ['Дмитрий Иванов', "Проверяет pull request'ы.", "Владелец: Дмитрий Иванов. Проверяет pull request'ы."],
    ['Jane Doe', 'Проверяет код', 'Владелец: Jane Doe. Проверяет код'],
    ['Дмитрий Иванов', 'Reviews code', 'Owner: Дмитрий Иванов. Reviews code'],
    ['Дмитрий Иванов', undefined, 'Владелец: Дмитрий Иванов.'],
    ['Jane Doe', undefined, 'Owner: Jane Doe.'],
    ['Jane Doe Jr.', ' \n\u200b\u3164', 'Owner: Jane Doe Jr.'],
    ['Jane Doe', exact, `Owner: Jane Doe. ${exact}`],
    ['Jane Doe', `${exact}x`, `Owner: Jane Doe. ${exact.slice(1)}…`],
    ['Jane Doe', `${'😀'.repeat(100)}`, `Owner: Jane Doe. ${'😀'.repeat(61)}…`],
    ['*Jane* <@U1>', '## Asks\r\n- <!channel> **reviews** `src`\n- <#C1|room>, @here\u202e', 'Owner: Jane. Asks reviews src room, here'],
    ['@jane', 'See [docs](https://a.example/b) or <https://a.example|site>, _now_', 'Owner: jane. See docs or site, now'],
    ['Jane', '&lt;!here&gt; R&D &amp; my_file, a@b.example', 'Owner: Jane. R&D & my_file,'],
    ['Jane', 'Reads https://a.example/b?c=d. Then (www.a.example), <https://a.example/x>!', 'Owner: Jane. Reads. Then,!'],
    ['Jane', 'Knows [the docs](https://a.example/a_(b)) and https://a.example/c_(d), too', 'Owner: Jane. Knows the docs and, too'],
    ['Jane', 'Ask a.b+c@d.example or <mailto:a@b.example|us>; not ht\u200btps://a.example', 'Owner: Jane. Ask or us; not'],
    ['\u200b', 'Reviews code', '']
  ] as const) {
    assert.equal(appDescription([owner], purpose), text)
  }
  assert.equal(appDescription(['@', 'jane@a.example', 'Jane Doe', 'jane']), 'Owner: Jane Doe.')
  assert.equal(appDescription([]), '')
  assert.ok(appDescription(['W'.repeat(500)], 'word '.repeat(200)).length <= 140)
})

test('a new app is described once it is installed, and a hello that changes nothing asks Slack nothing', async (t) => {
  const { slack, server, orca, window, land } = await start(t)
  orca.bots.at(-1)!.botPurpose = 'Reviews pull requests.'
  await orca.hello()
  await window.grant()
  assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
  await until('described', () => server.logs.some((line) => line.includes('slack-description-set')))
  const { manifest } = slack.made[0]!
  const text = `${MINE} Reviews pull requests.`
  assert.equal(manifest.display_information.description, text)
  const made = JSON.parse(slack.callsTo('apps.manifest.create')[0]!.args.manifest!)
  assert.deepEqual(manifest, {
    ...made,
    _metadata: { major_version: 2, minor_version: 1 },
    display_information: { ...made.display_information, description: text }
  }, 'nothing else is changed')
  assert.match(slack.callsTo(UPDATE)[0]!.token, /^xoxe\.xoxp-/)
  const before = slack.calls.length
  for (let hello = 0; hello < 3; hello++) {
    await orca.hello()
  }
  await sleep(200)
  assert.deepEqual(slack.calls.slice(before).filter(({ method }) => /^(apps\.manifest|users\.info)/.test(method)), [])
  assert.doesNotMatch(server.logs.join('\n'), /Name of|Reviews pull|xox/)
})

test('a changed purpose, or a new name an hour later, changes the description', async (t) => {
  const { slack, server, orca, shown, purpose, asked } = await described(t)
  const before = asked()
  await purpose('Проверяет код')
  await until('new purpose', () => shown() === 'Владелец: Name of U0OWNER. Проверяет код')
  await purpose()
  await until('no purpose', () => shown() === MINE)
  const [names, ...manifests] = before as [number, number, number]
  assert.deepEqual(asked(), [names, ...manifests.map((count) => count + 2)], 'the name is known')

  slack.users.get('U0OWNER')!.profile.display_name = 'Jane Doe'
  await orca.hello()
  await sleep(100)
  assert.equal(shown(), MINE)
  server.clock.ahead += 60 * 60_000
  await orca.hello()
  await until('new name', () => shown() === 'Owner: Jane Doe.')
  server.clock.ahead += 60 * 60_000
  await orca.hello()
  await sleep(100)
  assert.deepEqual(asked(), [names + 2, ...manifests.map((count) => count + 3)], 'the same name changes nothing')
})

test('apps that are there already are described when a token comes, except where a person wrote something', async (t) => {
  const { server, shown, write, purpose, renew, restart, asked } = await described(t)
  await restart()
  // As an app made by a version without descriptions.
  server.store.run('DELETE FROM slack_app_descriptions')
  write()
  const [logs, before] = [server.logs.length, asked()]
  await purpose('Reviews code')
  await sleep(100)
  assert.deepEqual([shown(), asked()], [undefined, before], 'no token')
  assert.doesNotMatch(server.logs.slice(logs).join('\n'), /descri|waiting|error/)
  await renew()
  await until('described', () => shown() === `${MINE} Reviews code`)

  // Ours, also after a restart.
  await restart()
  await renew()
  await purpose('Writes tests')
  await until('changed', () => shown() === `${MINE} Writes tests`)
  // Nothing to change, so the manifest isn't even read.
  const [, ...manifests] = asked()
  await renew()
  await sleep(100)
  assert.deepEqual(asked().slice(1), manifests)

  write('Ask me about the build')
  await purpose('Fixes the build')
  await until('read', () => asked()[1] === manifests[0]! + 1)
  await renew()
  await until('read again', () => asked()[1] === manifests[0]! + 2)
  await sleep(100)
  assert.deepEqual([shown(), asked()[2]], ['Ask me about the build', manifests[1]])
  assert.equal(server.store.get<{ user_version: number }>('PRAGMA user_version')!.user_version, 2, 'v0.3.0 opens it')
})

test('takes a description Slack gives back escaped for its own', async (t) => {
  const { shown, write, purpose } = await described(t)
  await purpose('R&D')
  await until('described', () => shown() === `${MINE} R&D`)
  await sleep(60)
  write(`${MINE} R&amp;D`)
  await purpose('Tests')
  await until('changed', () => shown() === `${MINE} Tests`)
})

test('a description waits out the limit and failures of Slack; its lost answer is not taken for a person’s words', async (t) => {
  const { slack, shown, purpose, asked, logged } = await described(t)
  const [, , updates] = asked()
  slack.failNext(UPDATE, { status: 429, retryAfter: 1 })
  const began = performance.now()
  await purpose('One')
  await until('one', () => shown() === `${MINE} One`)
  assert.ok(performance.now() - began >= 1_000)
  assert.deepEqual([asked()[2], logged('ratelimited')], [updates! + 2, 1])
  slack.failNext(UPDATE, ...Array.from({ length: 3 }, () => ({ hang: true, after: true })))
  await purpose('Two')
  // Slack took it the first time, and the second look finds it there.
  await until('two', () => logged('unreachable') === 1 && shown() === `${MINE} Two`)
  await sleep(100)
  assert.equal(asked()[2], updates! + 3)
  slack.failures.delete(UPDATE)
  await purpose('Three')
  await until('three', () => shown() === `${MINE} Three`)
  // Three failures in a row are enough for now.
  slack.failNext(EXPORT, ...Array.from({ length: 3 }, () => ({ error: 'internal_error' })))
  await purpose('Four')
  await until('three failures', () => logged('internal_error') === 3)
  await purpose('Four')
  await sleep(100)
  assert.equal(shown(), `${MINE} Three`)
  assert.equal(slack.failures.get(EXPORT)!.length, 0)
})

test('without the owner’s name, or when Slack refuses, the bot is connected and has its picture', async (t) => {
  const { slack, server, orca, window, land } = await start(t)
  Object.assign(slack.users.get('U0OWNER')!, { name: '', profile: {} })
  await window.grant()
  assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
  await sleep(100)
  assert.equal(slack.callsTo('users.info').length, 1, 'read once, by the install')
  assert.deepEqual([(await window.state()).state, slack.callsTo(EXPORT).length], ['installed', 0])

  const bot = orca.bots.at(-1)!
  const refuse = async (method: string, error: string) => {
    server.clock.ahead += 60 * 60_000
    slack.failNext(method, { error })
    bot.botPurpose = `Knows a secret of ${error}`
    await orca.hello()
    await until(error, () => server.logs.some((line) => line.includes(`"code":"${error}"`)))
  }
  await refuse('users.info', 'token_expired')
  slack.users.get('U0OWNER')!.name = 'jane'
  await refuse(EXPORT, 'failed_export')
  await refuse(UPDATE, 'app_edit_disabled')
  assert.equal(slack.made[0]!.manifest.display_information.description, undefined)
  assert.ok((await orca.call('PUT', AVATAR, picture('first'))).ok)
  await until('icon', () => slack.icons.has(APP))
  await refuse(EXPORT, 'token_revoked')
  assert.ok(server.store.bot('new-bot')!.connected)
  const answer = await windowOf(orca, 'new-bot').state()
  assert.equal(answer.state, 'installed')
  assert.doesNotMatch(server.logs.join('\n'), /Knows|jane/)
  // Only Slack's word on the configuration token itself ends it.
  const reads = slack.callsTo('users.info').length
  bot.botPurpose = 'Another'
  await orca.hello()
  await sleep(100)
  assert.equal(slack.callsTo('users.info').length, reads)
})

/** A second bot in Slack, listed before new-bot, with an app somebody made by hand. */
function byHand({ slack, server }: Pick<Awaited<ReturnType<typeof start>>, 'slack' | 'server'>, owner = 'U0MEMBER') {
  server.store.addBot('bot-1', 'desk', owner)
  const app = { teamId: TEAM, teamName: 'Home', appId: 'A0HAND', botUserId: BOT, onlyOwner: true, channels: [] }
  new SlackStore(server.store).setApp('bot-1', app)
  server.store.setConnected(1, 'bot-1', true)
  new TokenFile(`${server.path}.slack.json`).set('bot-1', TOKENS)
  const made = { id: 'A0HAND', clientId: '', secret: '', manifest: { display_information: { name: 'By hand' } } as any }
  slack.made.push(made)
  return () => made.manifest.display_information.description as string | undefined
}

test('an app just made is described before the others that wait', async (t) => {
  const { slack, server, orca, window, land } = await start(t)
  await window.grant()
  const { authorizeUrl } = await window.link()
  byHand({ slack, server }, 'U0OWNER')
  orca.bots.splice(1, 0, { id: 'second-bot', members: [] })
  server.store.addBot('second-bot', 'desk', 'U0OWNER')
  new SlackStore(server.store).setApp('second-bot', { ...server.store.bot('bot-1')!.slack!, appId: 'A0SECOND' })
  server.store.setConnected(1, 'second-bot', true)
  new TokenFile(`${server.path}.slack.json`).set('second-bot', TOKENS)
  slack.made.push({ id: 'A0SECOND', clientId: '', secret: '', manifest: { display_information: {} } })
  const gate = Promise.withResolvers<void>()
  slack.meanwhile(EXPORT, () => gate.promise)
  await orca.hello()
  await until('the first is read', () => slack.callsTo(EXPORT).length === 1)
  assert.equal((await land(slack.approve(authorizeUrl))).status, 200)
  gate.resolve()
  await until('all three', () => slack.callsTo(UPDATE).length === 3)
  assert.deepEqual(slack.callsTo(UPDATE).map(({ args }) => args.app_id), ['A0HAND', APP, 'A0SECOND'])
})

test('a refused text is not taken for the connector’s own, and is tried again an hour later or with a new token', async (t) => {
  const { slack, server, orca, shown, write, purpose, renew, asked, logged } = await described(t)
  const own = () => new SlackStore(server.store).descriptions(APP)
  slack.failNext(UPDATE, { error: 'app_edit_disabled' }, { error: 'app_edit_disabled' })
  await purpose('Reviews code')
  await until('refused', () => logged('app_edit_disabled') === 1)
  assert.deepEqual(own(), [MINE])
  await orca.hello()
  await renew()
  await until('refused again', () => logged('app_edit_disabled') === 2)
  server.clock.ahead += 60 * 60_000
  await orca.hello()
  await until('described', () => shown() === `${MINE} Reviews code`)
  assert.deepEqual(own(), [`${MINE} Reviews code`])

  slack.failNext(UPDATE, { error: 'app_edit_disabled' })
  await purpose('Writes tests')
  await until('refused once more', () => logged('app_edit_disabled') === 3)
  write(`${MINE} Writes tests`)
  const reads = asked()[1]!
  await purpose('Fixes the build')
  await until('read', () => asked()[1] === reads + 1)
  await sleep(100)
  assert.equal(shown(), `${MINE} Writes tests`)
})

for (const [what, change, then] of [
  ['owner', ({ server }) => server.store.addBot('new-bot', 'desk', 'U0MEMBER'), 'Owner: Name of U0MEMBER. New'],
  ['purpose', ({ orca }) => ((orca.bots.at(-1)!.botPurpose = 'Newer'), orca.hello()), `${MINE} Newer`],
  ['connection', ({ server }) => server.store.setConnected(1, 'new-bot', false), undefined]
] as [string, (setup: Awaited<ReturnType<typeof start>>) => unknown, string | undefined][]) {
  test(`writes nothing outdated when the ${what} changes while the manifest is read`, async (t) => {
    const setup = await described(t)
    const { slack, purpose, asked, shown } = setup
    const [, reads, updates] = asked()
    slack.meanwhile(EXPORT, () => change(setup))
    await purpose('New')
    await until('read', () => asked()[1]! > reads!)
    await sleep(200)
    assert.deepEqual([shown(), asked()[2]], [then ?? MINE, updates! + (then ? 1 : 0)])
  })
}

test('an owner’s name is read once an hour, whatever the token, and one bot’s trouble with it holds up no other', async (t) => {
  const { slack, server, orca, purpose, renew, asked, logged, shown } = await described(t)
  assert.equal(asked()[0], 1, 'the install read it')
  await renew()
  await renew()
  await sleep(100)
  assert.equal(asked()[0], 1)

  const other = byHand({ slack, server })
  slack.failNext('users.info', { status: 429, retryAfter: 30 })
  await purpose('Reviews code')
  await until('described', () => shown() === `${MINE} Reviews code`)
  assert.deepEqual([logged('ratelimited'), other(), asked()[0]], [1, undefined, 2])
  server.clock.ahead += 60 * 60_000
  await orca.hello()
  await until('the other too', () => other() === 'Owner: Name of U0MEMBER.')
})

test('a description waits after an update for a new return address as well', async (t) => {
  const { slack, server, orca, address, window } = await start(t, { pauseMs: 400 })
  await window.grant()
  await window.link()
  const shown = byHand({ slack, server }, 'U0OWNER')
  address.url = 'https://moved.example.net'
  let updated = 0
  slack.meanwhile(UPDATE, () => (updated = performance.now()))
  await window.link()
  await orca.hello()
  await until('described', () => shown() !== undefined)
  assert.ok(performance.now() - updated >= 400)
})

test('what the connector wrote is forgotten with the app: unlinked, replaced, deleted with its computer', async (t) => {
  const { slack, server, window, purpose, asked } = await described(t)
  const rows = () => server.store.all<{ app_id: string }>('SELECT app_id FROM slack_app_descriptions').map((row) => row.app_id)
  const store = new SlackStore(server.store)
  byHand({ slack, server })
  store.setDescriptions('A0HAND', ['Owner: X.'])
  assert.deepEqual(rows(), [APP, 'A0HAND'])
  store.setLimits('bot-1', { onlyOwner: false, channels: [] })
  assert.deepEqual(rows(), [APP, 'A0HAND'])
  store.setApp('bot-1', { ...server.store.bot('bot-1')!.slack!, appId: 'A0NEXT' })
  assert.deepEqual(rows(), [APP])
  // Also when it is unlinked while Slack takes the next one.
  const updates = asked()[2]!
  slack.meanwhile(UPDATE, () => window.remove())
  await purpose('Reviews code')
  await until('updated', () => asked()[2] === updates + 1)
  await sleep(100)
  assert.deepEqual(rows(), [])

  // As deleting its computer does.
  store.setDescriptions('A0NEXT', ['Owner: X.'])
  assert.deepEqual(rows(), ['A0NEXT'])
  server.store.run('DELETE FROM bots WHERE id = ?', 'bot-1')
  assert.deepEqual(rows(), [])
})

test('checks computer ownership before an avatar upload and authenticates again after reading it', async (t) => {
  const { server, icons } = await installed(t)
  const avatar = picture('other')
  const other = new FakeOrca(server.origin, server.store.issueToken('another'))
  assert.partialDeepStrictEqual(await other.call('PUT', AVATAR, avatar), { ok: false, status: 404, error: 'unknown_bot' })

  const req = request(server.origin + AVATAR, {
    method: 'PUT', headers: { authorization: `Bearer ${server.token}`, expect: '100-continue' }
  })
  const response = once(req, 'response')
  const reading = once(req, 'continue')
  req.flushHeaders()
  await reading
  server.store.revokeToken('desk')
  req.end(JSON.stringify(avatar))
  const [answer] = await response
  assert.equal(answer.statusCode, 401)
  answer.resume()
  assert.equal(icons().length, 0)
})

test('connects a bot nobody added: the token, the app, the approval, and it answers', async (t) => {
  const { slack, server, orca, land, window, bots, kept } = await start(t)
  assert.deepEqual(await window.state(), { state: 'not_created' })
  assert.deepEqual(await window.grant(), { teamId: TEAM })
  assert.deepEqual(await window.state(), { state: 'not_created' })

  const { appId, authorizeUrl, expiresAt } = await window.link()
  assert.equal(appId, APP)
  assert.ok(Math.abs(expiresAt - Date.now() - 30 * 60_000) < 5_000)
  const link = new URL(authorizeUrl)
  assert.equal(link.origin + link.pathname, 'https://slack.com/oauth/v2/authorize')
  const manifest = slack.made[0]!.manifest
  assert.equal(link.searchParams.get('scope'), manifest.oauth_config.scopes.bot.join(','))
  assert.equal(link.searchParams.get('team'), TEAM)
  assert.equal(link.searchParams.get('redirect_uri'), 'http://localhost:8787/slack/oauth/callback')
  assert.equal(manifest.oauth_config.pkce_enabled, undefined)
  assert.deepEqual(await window.state(), { state: 'created', teamId: TEAM, appId: APP })
  assert.equal(slack.sockets.size, 0)

  const landed = await land(slack.approve(authorizeUrl))
  assert.equal(landed.status, 200)
  assert.match(landed.page, /Reviewer is connected to Slack/)
  assert.doesNotMatch(landed.page, SECRETS)
  assert.equal(landed.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(landed.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await window.state(), {
    state: 'installed',
    teamId: TEAM,
    teamName: 'Home',
    appId: APP,
    botUserId: BOT,
    installerUserId: 'U0OWNER'
  })
  assert.deepEqual(kept(), { 'new-bot': TOKENS }, "the app's secret has done its work")

  // At once, everywhere it was invited, for the owner and the people Orca lists.
  await until('connected', () => slack.sockets.size === 1)
  await until('noted', () => server.store.bot('new-bot')!.readTo !== null)
  const ask = async (user: string) => {
    const asked = await slack.say(user, `<@${BOT}> hello`)
    await until('asked', () => slack.reactionsOn(asked).length > 0 || slack.ephemeral.length > 0)
    return asked
  }
  for (const user of ['U0OWNER', 'U0MEMBER']) {
    const asked = await ask(user)
    const [delivery] = await orca.deliveries()
    assert.equal(delivery?.prompt, 'hello')
    await orca.accept(delivery)
    await orca.answer(delivery, `for ${user}`)
    await until('answered', () => slack.posts(asked.ts).includes(`for ${user}`))
  }
  await ask('U0STRANGER')
  assert.match(slack.ephemeral[0]!.text, /can't ask this bot/)
  await slack.deliver(slack.event({ channel_type: 'im', ...slack.write('U0OWNER', 'in private', { channel: 'D0OWNER' }) }))
  assert.equal((await orca.deliveries())[0]?.prompt, 'in private')
  for (const shared of [{ is_ext_shared: true }, { is_mpim: true }]) {
    slack.channels.set('C0SHARED', shared)
    const asked = await slack.say('U0OWNER', `<@${BOT}> here?`, { channel: 'C0SHARED' })
    await until('refused', () => server.store.get('SELECT 1 FROM slack_inbox WHERE ts = ? AND handled = 1', asked.ts) !== undefined)
    assert.deepEqual(await orca.deliveries(), [])
    bots.get('new-bot')!['places'].clear()
  }

  const everything = [server.logs.join('\n'), readFileSync(server.path, 'latin1'), readFileSync(`${server.path}-wal`, 'latin1')]
  const state = link.searchParams.get('state')!
  for (const text of everything) {
    assert.doesNotMatch(text, SECRETS)
    assert.ok(!text.includes(state))
  }
  assert.equal(statSync(`${server.path}.slack.json`).mode & 0o777, 0o600)
})

test('taken away in Orca, the bot stops at once, its tokens are gone, and it can be connected again', async (t) => {
  const { slack, server, window, land, kept, bots } = await start(t)
  await window.grant()
  await land(slack.approve((await window.link()).authorizeUrl))
  await until('connected', () => slack.sockets.size === 1)
  // Another workspace's app isn't this one.
  assert.ok((await window.remove('T0OTHER')).ok)
  assert.equal((await window.state()).state, 'installed')
  assert.equal((await window.state('T0OTHER')).state, 'not_created')

  assert.ok((await window.remove(TEAM)).ok)
  assert.deepEqual([kept(), bots.size, server.store.bot('new-bot')!.connected], [{}, 0, false])
  await until('disconnected', () => slack.sockets.size === 0)
  assert.deepEqual(await window.state(), { state: 'not_created' })

  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  await window.grant()
  const { appId, authorizeUrl } = await window.link()
  assert.notEqual(appId, APP)
  assert.equal((await land(slack.approve(authorizeUrl))).status, 200)
  assert.equal((await window.state()).installerUserId, 'U0OWNER')
  await until('connected again', () => slack.sockets.size === 1)
})

test('two windows at once: when the first loses the answer of Slack, the second makes no other app', async (t) => {
  const { slack, server, window } = await start(t)
  await window.grant()
  slack.failNext('apps.manifest.create', { after: true, hang: true })
  const gate = Promise.withResolvers<void>()
  slack.meanwhile('apps.manifest.create', () => gate.promise)
  const first = window.setUp()
  await until('asked', () => slack.callsTo('apps.manifest.create').length === 1)
  // Once before a request's body is read and once after, right before it is answered.
  const checks = t.mock.method(server.store, 'credential')
  const second = window.setUp()
  await until('the second request arrived', () => checks.mock.callCount() === 2)
  gate.resolve()
  const errors = (await Promise.all([first, second])).map((answer) => !answer.ok && answer.error)
  assert.deepEqual([errors, slack.made.length], [['slack_unavailable', 'slack_unavailable'], 1])
  assert.equal((await window.state()).state, 'uncertain')
  // Asked again after that, it is.
  await window.link()
  assert.equal(slack.made.length, 2)
})

test('a removal before the install forgets the app and its link', async (t) => {
  const { slack, window, land, kept } = await start(t)
  await window.grant()
  const back = slack.approve((await window.link()).authorizeUrl)
  assert.ok((await window.remove()).ok)
  assert.deepEqual([kept(), await window.state()], [{}, { state: 'not_created' }])
  assert.equal((await land(back)).status, 400)
  assert.deepEqual(slack.callsTo('oauth.v2.access'), [])
  assert.equal((await window.state()).state, 'not_created')
})

test('asked again, it makes no second app: a new link, and the one before stops working', async (t) => {
  const { slack, window, land } = await start(t)
  await window.grant()
  const [one, two] = await Promise.all([window.link(), window.link()])
  const three = await window.link()
  assert.deepEqual([one.appId, two.appId, three.appId, slack.made.length], [APP, APP, APP, 1])
  for (const old of [one, two]) {
    assert.equal((await land(slack.approve(old.authorizeUrl))).status, 400)
  }
  assert.deepEqual(slack.callsTo('oauth.v2.access'), [])
  assert.equal((await land(slack.approve(three.authorizeUrl))).status, 200)
})

test('a configuration token Slack no longer takes, and limits and outages of Slack, by their names', async (t) => {
  const { slack, server, window } = await start(t)
  const setUp = async (teamId?: string) => {
    const answer = await window.setUp(teamId)
    return answer.ok ? answer.value : answer.error
  }
  assert.equal(await window.grant('xoxe.xoxp-1-secret'), 'invalid_request')
  assert.equal(await window.grant(`xoxe-${'1'.repeat(3_000)}`), 'invalid_request')
  assert.deepEqual(slack.calls, [])
  assert.equal(await window.grant('xoxe-1-secret-used'), 'grant_expired')
  assert.equal(await setUp(), 'grant_expired')
  slack.failNext('tooling.tokens.rotate', { status: 429, retryAfter: 30 }, { hang: true }, { error: 'access_denied' })
  assert.equal(await window.grant(), 'rate_limited')
  assert.equal(await window.grant(), 'slack_unavailable')
  assert.equal(await window.grant(), 'slack_refused')

  await window.grant()
  slack.failNext('apps.manifest.create', { status: 429, retryAfter: 60 }, { error: 'restricted_action' }, { error: 'token_revoked' })
  assert.equal(await setUp(), 'rate_limited')
  assert.equal(await setUp(), 'slack_refused')
  assert.deepEqual(await window.state(), { state: 'not_created' }, 'Slack made none')
  assert.equal(await setUp(), 'grant_expired')
  assert.equal(await setUp(), 'grant_expired', 'and that token is not tried again')
  assert.equal(slack.callsTo('apps.manifest.create').length, 3)

  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  await window.grant()
  assert.equal(await setUp('T0OTHER'), 'grant_expired', 'a token is for its own workspace')
  server.clock.ahead = 13 * 60 * 60_000
  assert.equal(await setUp(), 'grant_expired')
  server.clock.ahead = 0
  await window.link()
  assert.equal(await setUp('T0OTHER'), 'wrong_workspace')
  assert.doesNotMatch(server.logs.join('\n'), SECRETS)
})

test('Orca can have the configuration token forgotten', async (t) => {
  const { orca, window } = await start(t)
  await window.grant()
  assert.ok((await orca.call('DELETE', `/v1/connector/slack/grants/${TEAM}`)).ok)
  const answer = await window.setUp()
  assert.ok(!answer.ok && answer.error === 'grant_expired')
})

for (const [how, failure] of [
  ['its answer is lost', { after: true, hang: true }],
  ['it fails with the app half made', { error: 'failed_generating_app_token' }]
] as const) {
  test(`Slack is asked for an app and ${how}: the owner is told to look, and no second one is made in silence`, async (t) => {
    const { slack, window, restart } = await start(t)
    await window.grant()
    slack.failNext('apps.manifest.create', failure)
    const lost = await window.setUp()
    assert.ok(!lost.ok && lost.error === 'slack_unavailable')
    assert.deepEqual(await window.state(), { state: 'uncertain', teamId: TEAM })
    // A plain no to the next try says nothing of the first.
    slack.failNext('apps.manifest.create', { error: 'restricted_action' })
    assert.ok(!(await window.setUp()).ok)
    assert.equal((await window.state()).state, 'uncertain')
    await restart()
    assert.deepEqual(await window.state(), { state: 'uncertain', teamId: TEAM }, 'also when a new token is needed')
    slack.refreshTokens.set(REFRESH, 'U0OWNER')
    await window.grant()
    await window.link()
    assert.equal((await window.state()).state, 'created')
  })
}

test('an app without its Socket Mode token is of no use, and the owner is told what to do', async (t) => {
  const { slack, window } = await start(t)
  await window.grant()
  slack.meanwhile('apps.manifest.create', () => (slack.calls.at(-1)!.args.generate_app_token = 'false'))
  const answer = await window.setUp()
  assert.ok(!answer.ok)
  assert.equal(answer.error, 'slack_refused')
  assert.match(answer.message!, /Delete the app at api\.slack\.com/)
  assert.equal((await window.state()).state, 'uncertain')
})

test('Slack refuses the return address: Orca says so with what to do, and an HTTPS one goes on from there', async (t) => {
  const { slack, window, address, land, restart } = await start(t)
  await window.grant()
  const errors = [{ message: 'Must be a valid HTTPS URL', pointer: '/oauth_config/redirect_urls/0' }]
  slack.failNext('apps.manifest.create', { error: 'invalid_manifest', errors })
  const refused = await window.setUp()
  assert.ok(!refused.ok)
  assert.equal(refused.error, 'slack_refused')
  assert.match(refused.message!, /http:\/\/localhost:8787\/slack\/oauth\/callback.*valid HTTPS URL.*--public-url/)
  assert.deepEqual(await window.state(), { state: 'not_created' })
  slack.failNext('apps.manifest.create', {
    error: 'invalid_manifest',
    errors: [{ message: 'x'.repeat(5_000), pointer: '/oauth_config/redirect_urls/0' }]
  })
  const long = await window.setUp()
  assert.match((!long.ok && long.message) || '', /--public-url/, 'Orca drops words past 500')
  slack.failNext('apps.manifest.create', { error: 'invalid_manifest', errors: [{ message: 'Name is taken', pointer: '/x' }] })
  const other = await window.setUp()
  assert.equal(!other.ok && other.message, '/x: Name is taken')

  // Or it says so only once the owner is there; the app that exists gets the new address.
  await window.link()
  address.url = 'https://connector.example.net'
  await restart()
  assert.equal((await window.state()).state, 'created')
  const asked = await window.setUp()
  assert.ok(!asked.ok && asked.error === 'grant_expired')
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  await window.grant()
  const { appId, authorizeUrl } = await window.link()
  assert.deepEqual([appId, slack.made.length], [APP, 1])
  assert.equal(new URL(authorizeUrl).searchParams.get('redirect_uri'), 'https://connector.example.net/slack/oauth/callback')
  assert.equal((await land(slack.approve(authorizeUrl))).status, 200)
})

test('Orca shows the reasons Slack gives for an invalid manifest and logs only its field paths', async (t) => {
  const { slack, server, window } = await start(t)
  await window.grant()
  const pointer = '/features/bot_user/display_name'
  slack.failNext('apps.manifest.create', {
    error: 'invalid_manifest',
    errors: [null, { message: '  ' }, 'Invalid app name', { pointer, message: 'Name is reserved' }, {
      pointer: '/xoxp-secret-token', message: 'Invalid quoted value xoxp-secret-token'
    }],
    response_metadata: { messages: ['[ERROR] Check the app settings'] }
  })
  const refused = await window.setUp()
  assert.ok(!refused.ok)
  assert.equal(refused.error, 'slack_refused')
  assert.equal(refused.message, `Invalid app name; ${pointer}: Name is reserved; Invalid quoted value xoxp-secret-token; [ERROR] Check the app settings`)
  assert.deepEqual(JSON.parse(server.logs.at(-1)!), {
    event: 'slack-error', method: 'apps.manifest.create', code: 'invalid_manifest', pointers: pointer
  })
})

test('Orca tells the owner how to check a manifest when Slack gives no readable details', async (t) => {
  const { slack, server, window } = await start(t)
  await window.grant()
  slack.failNext('apps.manifest.create', {
    error: 'invalid_manifest', errors: { detail: 'xoxp-secret-token' }, response_metadata: { messages: [null, ' '] }
  })
  const refused = await window.setUp()
  assert.ok(!refused.ok)
  assert.equal(refused.error, 'slack_refused')
  assert.match(refused.message!, /Slack gave no details.*From a manifest/)
  assert.deepEqual(JSON.parse(server.logs.at(-1)!), {
    event: 'slack-error', method: 'apps.manifest.create', code: 'invalid_manifest',
    responseFields: 'ok,error,errors,response_metadata'
  })
})

test('an app deleted in Slack is made again when its address changes', async (t) => {
  const { slack, window, address } = await start(t)
  await window.grant()
  await window.link()
  slack.failNext('apps.manifest.update', { error: 'app_not_found' })
  address.url = 'https://connector.example.net'
  assert.notEqual((await window.link()).appId, APP)
})

test('someone else approves: they get no bot, Orca says so, and the owner still can', async (t) => {
  const { slack, window, land, kept } = await start(t)
  await window.grant()
  const landed = await land(slack.approve((await window.link()).authorizeUrl, 'U0MEMBER'))
  assert.equal(landed.status, 400)
  assert.match(landed.page, /a different Slack account/)
  assert.deepEqual(await window.state(), { state: 'created', teamId: TEAM, appId: APP, oauthFailure: 'other_user' })
  assert.doesNotMatch(JSON.stringify(kept()), /xoxb/)
  const { authorizeUrl } = await window.link()
  assert.deepEqual(await window.state(), { state: 'created', teamId: TEAM, appId: APP })
  assert.equal((await land(slack.approve(authorizeUrl))).status, 200)
})

test('whatever else goes wrong on the way back leaves an app that can still be installed', async (t) => {
  const { slack, server, window, land, kept } = await start(t)
  await window.grant()
  const fails = async (why: RegExp, more: object = {}, method?: string, failure: object = {}) => {
    const address = slack.approve((await window.link()).authorizeUrl, 'U0OWNER', more)
    if (method) {
      slack.failNext(method, failure)
    }
    const { status, page } = await land(address)
    assert.equal(status, 400)
    assert.match(page, why)
    assert.match(page, /Go back to Orca/)
    assert.doesNotMatch(page, SECRETS)
    assert.equal((await land(address)).status, 400, 'a link is tried once')
    assert.deepEqual(await window.state(), { state: 'created', teamId: TEAM, appId: APP })
    assert.deepEqual([server.store.bot('new-bot')!.connected, slack.sockets.size], [false, 0])
    assert.doesNotMatch(JSON.stringify(kept()), /xoxb/)
  }
  await fails(/a different workspace/, { team: { id: 'T0OTHER' } })
  await fails(/a different workspace/, { app_id: 'A0OTHER' })
  await fails(/in one workspace/, { team: null, is_enterprise_install: true })
  await fails(/in one workspace/, { access_token: 'xoxe.xoxb-1-secret' })
  await fails(/did not finish it \(code_expired\)/, {}, 'oauth.v2.access', { error: 'code_expired' })
  await fails(/did not finish it \(unreachable\)/, {}, 'oauth.v2.access', { hang: true })
  await fails(/return address http:\/\/localhost.*--public-url/, {}, 'oauth.v2.access', { error: 'bad_redirect_uri' })
  await fails(/can&#39;t work yet/, {}, 'apps.connections.open', { error: 'invalid_auth' })
  slack.users.get('U0OWNER')!.is_restricted = true
  await fails(/not a full member/)
  slack.users.get('U0OWNER')!.is_restricted = false
  assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
  assert.doesNotMatch(server.logs.join('\n'), SECRETS)
})

test('the return address does nothing and says nothing without the right state', async (t) => {
  const { slack, server, window, land, kept } = await start(t)
  await window.grant()
  const { authorizeUrl } = await window.link()
  const before = JSON.stringify(kept())
  const address = 'http://localhost/slack/oauth/callback'
  const right = slack.approve(authorizeUrl)
  const state = new URL(right).searchParams.get('state')!
  const pages = new Set<string>()
  for (const query of ['?code=1', '?state=&code=1', `?state=${'A'.repeat(43)}&code=1`, `?state=${state}x&code=1`, `?state=${state.toLowerCase()}&code=1`, '?state=new-bot&code=1', '?error=access_denied']) {
    const { status, page } = await land(address + query)
    assert.equal(status, 400)
    pages.add(page)
  }
  assert.equal(pages.size, 1)
  const plain = await fetch(`${server.origin}/slack/oauth/callback`)
  assert.equal(plain.status, 401)
  assert.equal((await fetch(server.origin + new URL(right).pathname + new URL(right).search, { method: 'POST' })).status, 401)
  assert.equal(JSON.stringify(kept()), before)
  assert.deepEqual(slack.callsTo('oauth.v2.access'), [])

  // Turned down in Slack, nothing was used up.
  const no = await land(`${address}?state=${state}&error=access_denied`)
  assert.match(no.page, /did not let Reviewer into Slack/)
  const odd = await land(`${address}?state=${state}&error=${encodeURIComponent('<script>')}`)
  assert.doesNotMatch(odd.page, /script/)

  // Too many wrong ones are turned away, and still don't lock the owner out.
  for (let left = 30; left > 0; left--) {
    await land(`${address}?state=wrong`)
  }
  assert.equal((await land(`${address}?state=wrong`)).status, 429)
  const both = await Promise.all([land(right), land(right)])
  assert.deepEqual(both.map(({ status }) => status).sort(), [200, 429])
  assert.equal(slack.callsTo('oauth.v2.access').length, 1)
  server.clock.ahead += 61_000
  assert.equal((await land(right)).status, 400)
})

test('a link is good for 30 minutes', async (t) => {
  const { slack, server, window, land } = await start(t)
  await window.grant()
  const right = slack.approve((await window.link()).authorizeUrl)
  server.clock.ahead = 30 * 60_000 + 1_000
  assert.equal((await land(right)).status, 400)
  assert.equal((await window.state()).state, 'created')
  assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
})

test("a computer reaches neither another one's bots nor its configuration token", async (t) => {
  const { slack, server, window, land } = await start(t)
  const other = new FakeOrca(server.origin, server.store.issueToken('laptop'), [{ id: 'new-bot', members: ['U0STRANGER'] }])
  await other.hello()
  const theirs = windowOf(other, 'new-bot')
  await window.grant()
  const setUp = async () => {
    const answer = await theirs.setUp()
    return answer.ok ? answer.value : answer.error
  }
  assert.equal(await setUp(), 'grant_expired')
  assert.equal(server.store.bot('new-bot'), null)
  const { authorizeUrl } = await window.link()

  await theirs.grant('xoxe-1-secret-member')
  const closed = async () => {
    assert.deepEqual([await theirs.state(), await setUp()], ['unknown_bot', 'unknown_bot'])
    assert.equal(!(await theirs.remove()).ok, true)
  }
  await closed()
  assert.equal((await land(slack.approve(authorizeUrl))).status, 200)
  await closed()
  assert.deepEqual([(await window.state()).installerUserId, slack.made.length], ['U0OWNER', 1])
  assert.deepEqual(server.store.bot('new-bot')!.members, ['U0MEMBER'])
})

test('a bot given to another computer meanwhile is not installed with what this one began', async (t) => {
  const { slack, server, window, land } = await start(t)
  await window.grant()
  const { authorizeUrl } = await window.link()
  const other = new FakeOrca(server.origin, server.store.issueToken('laptop'), [{ id: 'new-bot', members: [] }])
  server.store.addBot('new-bot', 'laptop', 'U0MEMBER')
  await other.hello()
  assert.equal((await windowOf(other, 'new-bot').state()).state, 'not_created')
  assert.equal((await land(slack.approve(authorizeUrl))).status, 400)
  assert.deepEqual([slack.callsTo('oauth.v2.access'), server.store.bot('new-bot')!.owner], [[], 'U0MEMBER'])
})

test('a bot its computer did not list is not taken in', async (t) => {
  const { slack, orca } = await start(t)
  const window = windowOf(orca, 'made-up')
  await window.grant()
  assert.deepEqual(await window.state(), { state: 'not_created' })
  const answer = await window.setUp()
  assert.ok(!answer.ok && answer.error === 'unknown_bot')
  assert.ok((await window.remove()).ok)
  assert.deepEqual(slack.made, [])
})

test('a connected bot keeps its owner and workspace until it is taken away', async (t) => {
  const { slack, server, window, land } = await start(t)
  await window.grant()
  await land(slack.approve((await window.link()).authorizeUrl))
  await window.grant('xoxe-1-secret-member')
  const elsewhere = await window.setUp('T0OTHER')
  assert.ok(!elsewhere.ok && elsewhere.error === 'wrong_workspace')
  const again = await window.link()
  assert.equal(again.appId, APP)
  assert.ok(!again.authorizeUrl.includes('state='))
  assert.deepEqual([slack.made.length, server.store.bot('new-bot')!.owner], [1, 'U0OWNER'])
})

test('a bot added by hand stays as it was, and once taken away in Orca is connected from there', async (t) => {
  const { slack, server, orca, land, kept, bots } = await start(t)
  const window = windowOf(orca, 'bot-1')
  const app = { teamId: TEAM, teamName: 'Home', appId: 'A0HAND', botUserId: BOT, onlyOwner: true, channels: [CHANNEL] }
  assert.equal((await window.state()).state, 'not_created')
  server.store.addBot('bot-1', 'desk', 'U0OWNER', true)
  assert.deepEqual([(await window.state()).teamId, (await window.state()).updateNeeded], ['T0TEST', true])
  assert.ok((await window.setUp('T0TEST')).ok)
  assert.deepEqual([(await window.state()).teamId, (await window.state()).updateNeeded], ['T0TEST', undefined])
  new SlackStore(server.store).setApp('bot-1', app)
  new TokenFile(`${server.path}.slack.json`).set('bot-1', TOKENS)
  assert.equal((await window.state()).updateNeeded, true)
  assert.match((await window.link()).authorizeUrl, /\/connected$/)
  const { state, updateNeeded, appId } = await window.state()
  assert.deepEqual([state, updateNeeded, appId], ['installed', undefined, 'A0HAND'])
  assert.deepEqual(server.store.bot('bot-1')!.slack, app)

  assert.ok((await window.remove()).ok)
  assert.deepEqual([kept(), await window.state()], [{}, { state: 'not_created' }])
  await window.grant()
  assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
  assert.equal(bots.size, 1)
  assert.deepEqual([(await window.state()).appId, server.store.bot('bot-1')!.slack!.onlyOwner], [APP, false])
  new SlackStore(server.store).removeApp('bot-1')
  assert.equal((await window.state()).state, 'not_created')
})

/** Asks for the app with someone's configuration token. Gives its link, or the words Orca shows. */
async function tryAs(rig: { slack: FakeSlack }, window: ReturnType<typeof windowOf>, whose: string) {
  const token = `xoxe-1-secret-${whose.replace('@', '-')}`
  rig.slack.refreshTokens.set(token, whose)
  const { teamId } = await window.grant(token)
  const answer = await window.setUp(teamId)
  if (answer.ok) {
    return { link: answer.value.authorizeUrl as string }
  }
  assert.equal(answer.error, 'slack_refused')
  // Orca drops longer ones.
  assert.ok(answer.message!.length <= 500)
  return { refused: answer.message! }
}

test('a bot taken out of Slack goes back only with the same person and workspace, unless the command line says so', async (t) => {
  const rig = await start(t)
  const { slack, server, window, land, restart } = rig
  const connect = async (whose: string) => {
    const { link } = await tryAs(rig, window, whose)
    const [user, id = TEAM] = whose.split('@')
    assert.equal((await land(slack.approve(link!, user, { team: { id } }))).status, 200)
  }
  await connect('U0OWNER')
  // Someone else's token does nothing to a connected bot.
  await window.grant('xoxe-1-secret-member')
  assert.match((await window.link()).authorizeUrl, /\/connected$/)
  assert.equal(server.store.bot('new-bot')!.owner, 'U0OWNER')

  await window.remove()
  const made = slack.made.length
  const refused = async () => {
    for (const whose of ['U0MEMBER', 'U0OWNER@T0OTHER', 'U0THIEF@T0OTHER']) {
      const { refused } = await tryAs(rig, window, whose)
      assert.match(refused!, new RegExp(`orca-connector bot add new-bot --computer <computer> --owner ${whose.split('@')[0]}$`))
    }
    assert.deepEqual([slack.made.length, await window.state()], [made, { state: 'not_created' }])
  }
  await refused()
  await restart()
  await refused()
  const again = await window.setUp()
  assert.ok(!again.ok && again.error === 'grant_expired', 'Orca asks for a token, which may be the right one')
  await connect('U0OWNER')

  // Said while it is connected, it still holds once it isn't.
  server.store.addBot('new-bot', 'desk', 'U0MEMBER')
  await window.remove()
  assert.ok((await tryAs(rig, window, 'U0OWNER')).refused)
  assert.deepEqual(await window.state(), { state: 'not_created' }, 'no test workspace in the way')
  await connect('U0MEMBER')
  await window.remove()
  assert.ok((await tryAs(rig, window, 'U0MEMBER@T0OTHER')).refused)
  server.store.addBot('new-bot', 'desk', 'U0MEMBER')
  assert.ok((await tryAs(rig, window, 'U0MEMBER@T0OTHER')).link)
})

test('a new bot is for whoever owns another bot of its computer, however that one came there', async (t) => {
  const rig = await start(t)
  const { slack, server, window, land, restart } = rig
  // bot-1 was added by hand, by a version that kept no owner's workspace.
  const app = { teamId: TEAM, teamName: 'Home', appId: 'A0HAND', botUserId: BOT, onlyOwner: true, channels: [] }
  new SlackStore(server.store).setApp('bot-1', app)
  server.store.run('ALTER TABLE bots DROP COLUMN owner_team')
  server.store.run('ALTER TABLE bots DROP COLUMN no_test')
  await restart()
  for (const whose of ['U0MEMBER', 'U0OWNER@T0OTHER']) {
    assert.ok((await tryAs(rig, window, whose)).refused)
  }
  assert.deepEqual([slack.made.length, server.store.bot('new-bot')!.owner], [0, ''])
  // Allowed by its id, the refused bot is asked for a token at once.
  server.store.addBot('new-bot', 'desk', 'U0MEMBER')
  assert.deepEqual(await window.state(), { state: 'not_created' })
  assert.ok((await tryAs(rig, window, 'U0OWNER')).refused)
  const { link } = await tryAs(rig, window, 'U0MEMBER')
  // Taken back before the approval.
  server.store.addBot('new-bot', 'desk', 'U0OWNER')
  const late = await land(slack.approve(link!, 'U0MEMBER'))
  assert.equal(late.status, 400)
  assert.match(late.page, /belongs to another Slack account/)
  assert.deepEqual([server.store.bot('new-bot')!.slack, rig.bots.size], [null, 0])
  // The app that was made for someone else doesn't stand in the owner's way.
  const own = await tryAs(rig, window, 'U0OWNER')
  assert.equal((await land(slack.approve(own.link!))).status, 200)
})

test('of two people first on a new computer one becomes its owner; other computers are not concerned', async (t) => {
  const rig = await start(t)
  const { slack, server, window, land, restart } = rig
  const computer = async (name: string, ...ids: string[]) => {
    const orca = new FakeOrca(server.origin, server.store.issueToken(name), ids.map((id) => ({ id, members: [] })))
    await orca.hello()
    return { orca, windows: ids.map((id) => windowOf(orca, id)) }
  }
  const { orca, windows: [one, two, three] } = await computer('laptop', 'one', 'two', 'three')
  // Asking alone makes no one its owner.
  const first = await tryAs(rig, one!, 'U0OWNER')
  const second = await tryAs(rig, two!, 'U0MEMBER')
  // Each app has its own check of its tokens, which here is the last one's.
  const landed = []
  slack.meanwhile('users.info', async () => {
    landed.push((await land(slack.approve(second.link!, 'U0MEMBER'))).status)
  })
  landed.push((await land(slack.approve(first.link!))).status)
  assert.deepEqual(landed, [200, 400])
  assert.deepEqual(['one', 'two'].map((id) => server.store.bot(id)!.owner), ['', 'U0MEMBER'])

  await restart()
  orca.origin = server.origin
  await orca.hello()
  assert.ok((await tryAs(rig, three!, 'U0OWNER')).refused)
  assert.ok((await tryAs(rig, one!, 'U0OWNER')).refused)
  assert.ok((await tryAs(rig, three!, 'U0MEMBER')).link)

  // Its owner is no one on the next computer, nor on the first.
  const next = await computer('tower', 'four')
  assert.ok((await tryAs(rig, next.windows[0]!, 'U0STRANGER@T0OTHER')).link)
  assert.ok((await tryAs(rig, window, 'U0MEMBER')).refused)
  assert.ok((await tryAs(rig, window, 'U0OWNER')).link)
})

test('what a start puts right leaves bots added by hand as they are', async (t) => {
  const { slack, server, window, orca, kept } = await start(t)
  const file = new TokenFile(`${server.path}.slack.json`)
  const app = { teamId: TEAM, teamName: 'Home', appId: 'A0HAND', botUserId: BOT, onlyOwner: true, channels: [CHANNEL] }
  new SlackStore(server.store).setApp('bot-1', app)
  await windowOf(orca, 'bot-1').link()
  file.set('bot-1', TOKENS)
  await window.grant()
  await window.link()
  const nothing = async () => {}
  const connect = new SlackConnect({ store: server.store, tokenFile: file, log: () => {}, publicUrl: () => '', startBot: nothing, stopBot: nothing })
  const before = [server.store.bot('bot-1'), kept()]
  connect.settle()
  assert.deepEqual([server.store.bot('bot-1'), kept()], before)
  assert.equal((await window.state()).state, 'created')
  // Its tokens lost, as when the damaged file was deleted: `slack add` finds its limits again.
  file.set('bot-1', undefined)
  connect.settle()
  assert.deepEqual(server.store.bot('bot-1')!.slack, app)
  assert.equal(slack.made.length, 1)
})

test('the manifest is the file, with a name that fits, whatever the bot is called', async (t) => {
  const file = readManifest()
  const manifest = JSON.parse(file.of('Reviewer', 'https://x.example/slack/oauth/callback'))
  assert.deepEqual(manifest, {
    _metadata: { major_version: 2 },
    display_information: { name: 'Reviewer' },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: 'Reviewer', always_online: false }
    },
    oauth_config: {
      redirect_urls: ['https://x.example/slack/oauth/callback'],
      scopes: { bot: file.scopes }
    },
    settings: {
      event_subscriptions: { bot_events: ['app_mention', 'message.groups', 'message.im', 'message.channels'] },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false
    }
  })
  assert.deepEqual(file.scopes.slice(0, 5), ['app_mentions:read', 'chat:write', 'reactions:write', 'users:read', 'groups:history'])
  assert.equal(file.scopes.length, 9)
  assert.throws(() => readManifest('a: |\n  text\n'), /can't read: text/)
  assert.equal(shortName('  Two\n lines\u202e\u0000 ', 35), 'Two lines')
  assert.equal(shortName('\u200b', 35), 'Orca bot')
  assert.equal(shortName('🐋'.repeat(40), 35), '🐋'.repeat(17))

  for (const [name, expected] of [
    ['Équipe Café', 'Equipe Cafe'],
    ['🐋助手', 'Orca bot'],
    ['_.-🦉', 'Orca bot'],
    ['_'.repeat(21) + 'Latin', 'Orca bot'],
    ['助手42', '42'],
    ['щ'.repeat(30), 'shch'.repeat(20)]
  ] as const) {
    assert.equal(JSON.parse(file.of(name, 'https://x.example')).features.bot_user.display_name, expected)
  }

  const name = `</p><script>alert(1)</script>", "x": "${'y'.repeat(60)}`
  const { slack, window, land } = await start(t, { name })
  await window.grant()
  const { authorizeUrl } = await window.link()
  const { display_information: display, features } = slack.made[0]!.manifest
  assert.deepEqual([display.name, features.bot_user.display_name], [name.slice(0, 35), name.slice(0, 80)])
  const { page } = await land(slack.approve(authorizeUrl))
  assert.doesNotMatch(page, /<script/)
  assert.match(page, /&#60;script/)
})

test('Connect Slack keeps the Cyrillic app name and creates the bot user with a Latin name', async (t) => {
  const name = 'Исследователь'
  const { slack, window } = await start(t, { name })
  await window.grant()
  await window.link()
  const { display_information, features } = slack.made[0]!.manifest
  assert.equal(display_information.name, name)
  assert.equal(features.bot_user.display_name, 'Issledovatel')
})

const MAIN = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))

test('slack name works for an unknown bot and survives removing its Slack app in Orca', async (t) => {
  const { address, land, orca, server, slack } = await start(t)
  const botId = 'future-bot'
  const name = 'Исследователь'
  const setName = (displayName: string) => exec(process.execPath, [
    MAIN, 'slack', 'name', botId, displayName, '--db', server.path
  ])
  await setName('Researcher')
  for (const bad of [name, '..._', '!Researcher', 'x'.repeat(81), '_'.repeat(21) + 'x']) {
    await assert.rejects(setName(bad), /Slack name of up to 80 characters/)
  }
  assert.equal(server.store.bot(botId), null)
  assert.equal(slack.calls.length, 0)

  orca.bots.push({ id: botId, name, members: [] })
  await orca.hello()
  const window = windowOf(orca, botId)
  await window.grant()
  await window.link()
  const first = slack.made[0]!
  assert.equal(first.manifest.display_information.name, name)
  assert.equal(first.manifest.features.bot_user.display_name, 'Researcher')

  await setName('Lead Researcher_2')
  address.url = 'https://connector.example.net'
  const updated = await window.link()
  assert.equal(updated.appId, first.id)
  assert.equal(slack.callsTo('apps.manifest.update').length, 1)
  assert.equal(first.manifest.features.bot_user.display_name, 'Researcher')
  assert.equal((await land(slack.approve(updated.authorizeUrl))).status, 200)
  assert.ok((await window.remove(TEAM)).ok)

  const replacement = await window.link()
  assert.notEqual(replacement.appId, first.id)
  assert.equal(slack.made[1]!.manifest.features.bot_user.display_name, 'Lead Researcher_2')
})

// Kills the server right before or after it replaces the token file: `install` with a bot's new tokens,
// `remove` without them.
const FAULT = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  const [step, when] = process.env.TEST_FAULT.split(' ')
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    const has = (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('"bot": "xoxb')
    const hit = step === 'install' ? has(from) : has(to) && !has(from)
    if (hit && when === 'before') process.kill(process.pid, 'SIGKILL')
    rename(from, to)
    if (hit) process.kill(process.pid, 'SIGKILL')
  }
  syncBuiltinESMExports()
`)}`

/** `serve` as a process of its own, with new-bot in Orca and nowhere else. */
async function serving(t: TestContext, ...flags: string[]) {
  const slack = await new FakeSlack().start()
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-connect-'))
  const db = join(dir, 'connector.db')
  let server: ChildProcess | undefined
  let log = ''
  t.after(() => {
    server?.kill('SIGKILL')
    slack.stop()
    rmSync(dir, { recursive: true })
  })
  const env = { ...process.env, ORCA_CONNECTOR_SLACK_API: slack.url, NODE_NO_WARNINGS: '1' }
  const cli = async (...args: string[]): Promise<string> => {
    const child = spawn(process.execPath, [MAIN, ...args, '--db', db], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (data) => (out += data))
    const [code] = await once(child, 'close')
    assert.equal(code, 0)
    return out.trim()
  }
  const orca = new FakeOrca('', await cli('token', 'issue', 'desk'), [{ id: 'new-bot', members: [] }])
  const restart = async (fault = '') => {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGKILL')
      await once(server, 'exit')
    }
    const main = [...(fault ? ['--import', FAULT] : []), MAIN]
    server = spawn(process.execPath, [...main, 'serve', '--port', '0', '--db', db, ...flags], {
      env: { ...env, TEST_FAULT: fault },
      stdio: ['ignore', 'pipe', 'inherit']
    })
    const lines = createInterface({ input: server.stdout! })
    lines.on('line', (line) => (log += `${line}\n`))
    const [listening] = await once(lines, 'line')
    orca.origin = `http://127.0.0.1:${JSON.parse(listening).port}`
    await orca.hello()
  }
  return {
    slack,
    db,
    cli,
    orca,
    restart,
    window: windowOf(orca, 'new-bot'),
    log: () => log,
    kept: () => JSON.parse(readFileSync(`${db}.slack.json`, 'utf8')),
    land: (address: string) => fetch(orca.origin + new URL(address).pathname + new URL(address).search),
    killed: async () => {
      if (server!.signalCode === null) {
        await once(server!, 'exit')
      }
      assert.equal(server!.signalCode, 'SIGKILL')
      await until('disconnected', () => slack.sockets.size === 0)
    },
    /** The owner asks and the bot answers. */
    talk: async () => {
      const asked = await slack.say('U0OWNER', `<@${BOT}> go`)
      const [delivery] = await orca.deliveries()
      assert.equal(delivery?.prompt, 'go')
      await orca.accept(delivery)
      await orca.answer(delivery, 'the answer')
      await until('answered', () => slack.posts(asked.ts).includes('the answer'))
    }
  }
}

for (const when of ['before', 'after']) {
  test(`killed ${when} the tokens of an installed bot are kept, it goes on with the same app`, { timeout: 30_000 }, async (t) => {
    const { slack, window, land, restart, killed, talk, kept } = await serving(t, '--public-url', 'http://localhost:8787')
    await restart(`install ${when}`)
    await window.grant()
    await assert.rejects(land(slack.approve((await window.link()).authorizeUrl)))
    await killed()
    await restart()
    // Its token is lost if it wasn't kept: then the owner approves once more, with no new configuration token.
    assert.equal((await window.state()).state, when === 'before' ? 'created' : 'installed')
    if (when === 'before') {
      assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
    }
    assert.deepEqual([slack.made.length, (await window.state()).appId, kept()], [1, APP, { 'new-bot': TOKENS }])
    await until('connected', () => slack.sockets.size === 1)
    await talk()
  })

  test(`killed ${when} the tokens of a removed bot are erased, it is removed all the same`, { timeout: 30_000 }, async (t) => {
    const { slack, window, land, restart, killed, kept, log } = await serving(t, '--public-url', 'http://localhost:8787')
    await restart(`remove ${when}`)
    await window.grant()
    assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
    await until('connected', () => log().includes('"slack-connected"'))
    assert.ok(!(await window.remove()).ok)
    await killed()
    await restart()
    assert.deepEqual([await window.state(), kept()], [{ state: 'not_created' }, {}])
  })
}

test('with `serve` killed after every step, and nothing but Orca to connect with', { timeout: 60_000 }, async (t) => {
  const { slack, db, cli, orca, window, restart, land, log, talk } = await serving(t)
  const setUp = async () => {
    const answer = await window.setUp()
    return answer.ok ? answer.value : answer.error
  }
  await restart()
  await window.grant()
  await restart()
  assert.equal(await setUp(), 'grant_expired')
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  await window.grant()

  // While Slack makes the app.
  let restarted: Promise<void> | undefined
  slack.meanwhile('apps.manifest.create', async () => {
    assert.deepEqual(await window.state(), { state: 'not_created' })
    await (restarted = restart())
  })
  assert.ok(!(await window.setUp()).ok)
  await restarted
  assert.deepEqual(await window.state(), { state: 'uncertain', teamId: TEAM })
  slack.made.length = 0
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  await window.grant()
  const { authorizeUrl } = await window.link()
  assert.equal(new URL(authorizeUrl).searchParams.get('redirect_uri'), `http://localhost:${new URL(orca.origin).port}/slack/oauth/callback`)

  // While the code is exchanged: the link is used up, and the app still there.
  await restart()
  const back = slack.approve(authorizeUrl)
  slack.meanwhile('oauth.v2.access', () => (restarted = restart()))
  await assert.rejects(land(back))
  await restarted
  assert.equal((await land(back)).status, 400)
  assert.equal((await window.state()).state, 'created')

  // Another port is another address, which takes the token once more.
  assert.equal(await setUp(), 'grant_expired')
  slack.refreshTokens.set(REFRESH, 'U0OWNER')
  await window.grant()
  const landed = await land(slack.approve((await window.link()).authorizeUrl))
  assert.deepEqual([landed.status, slack.made.length], [200, 1])
  // Its word for it, not only the socket: the next start is told from this one by it.
  await until('connected', () => log().includes('"slack-connected"') && slack.sockets.size === 1)

  await restart()
  await until('connected again', () => slack.sockets.size === 1 && log().split('"slack-connected"').length > 2)
  assert.equal((await window.state()).state, 'installed')
  await talk()
  // Narrowed from the command line, at once.
  assert.deepEqual(JSON.parse(await cli('slack', 'limit', 'new-bot', '--only-owner', '--channel', 'dm')), { onlyOwner: true, channels: ['dm'] })

  assert.ok((await window.remove()).ok)
  await until('disconnected', () => slack.sockets.size === 0)
  await restart()
  assert.deepEqual([await window.state(), JSON.parse(readFileSync(`${db}.slack.json`, 'utf8'))], [{ state: 'not_created' }, {}])
  assert.doesNotMatch(log(), SECRETS)
  for (const file of [db, `${db}-wal`]) {
    assert.doesNotMatch(readFileSync(file, 'latin1'), SECRETS)
  }
})

test('Connect Slack on a second computer with the same token says why it cannot', async (t) => {
  const { slack, server, window, land } = await start(t)
  await window.grant()
  assert.equal((await land(slack.approve((await window.link()).authorizeUrl))).status, 200)
  const second = new FakeOrca(server.origin, server.token, [{ id: 'their-bot', members: [] }])
  second.hostName = 'laptop'
  const theirs = windowOf(second, 'their-bot')
  const hello = await second.sayHello()
  await theirs.grant()
  const answer = await theirs.setUp()
  assert.ok(!hello.ok && !answer.ok)
  assert.equal(answer.error, 'token_in_use')
  assert.equal(answer.message, hello.message)
  assert.equal(slack.made.length, 1)
  // In the place of the first it is not told the old refusal, even by a hello without its bots.
  server.store.revokeToken('desk')
  const next = new FakeOrca(server.origin, server.store.issueToken('desk'), second.bots)
  Object.assign(next, { hostName: 'laptop', leavesBotsOut: true })
  await next.hello()
  const after = await windowOf(next, 'their-bot').setUp()
  assert.ok(!after.ok && after.error === 'unknown_bot')
  // With a token of its own it goes on.
  const own = new FakeOrca(server.origin, server.store.issueToken('laptop'), second.bots)
  await own.hello()
  await windowOf(own, 'their-bot').grant('xoxe-1-secret-member')
  assert.ok((await windowOf(own, 'their-bot').setUp()).ok)
})
